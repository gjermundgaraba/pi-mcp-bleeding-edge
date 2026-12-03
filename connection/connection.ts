import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import {
  JSON_RPC_ERROR_CODES,
  McpClient,
  McpError,
  McpInitializeRejectedError,
  McpTimeoutError,
  STATELESS_PROTOCOL_VERSION,
} from "@earendil-works/pi-mcp";
import type {
  AuthProvider,
  CallToolResult,
  Implementation,
  ListResourcesResult,
  ListResourceTemplatesResult,
  McpFetch,
  McpProtocolMode,
  McpRequestOptions,
  ProgressNotification,
  ReadResourceResult,
  Tool,
} from "@earendil-works/pi-mcp";
import { adaptOAuthProvider } from "@earendil-works/pi-mcp/oauth";
import type { OAuthClientProvider } from "@earendil-works/pi-mcp/oauth";

import type { ServerEntry } from "../config/load.ts";
import { isHttpConfig } from "../config/schema.ts";
import type { ServerLog } from "../log.ts";
import type { OAuthConnectionAuth } from "../oauth/connection-auth.ts";
import type { OAuthChallenge } from "../oauth/errors.ts";
import {
  errorMessage,
  isSessionExpired,
  isTransientError,
  signInChallenge,
} from "./errors.ts";
import {
  getSkill,
  listSkills,
  readSkillFile,
  SkillVerificationError,
} from "./skills.ts";
import type { Skill, SkillFile } from "./skills.ts";
import { createTransport } from "./transport.ts";

/** The 2026-07-28 revision, the first of the stateless era. */
export const MODERN_PROTOCOL_VERSION = STATELESS_PROTOCOL_VERSION;

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2000;
const CONNECT_RETRY_DELAYS_MS = [250, 1000];

/**
 * Delays before reopening the tool change subscription of a 2026-07-28 server after it ended, by
 * the number of ends in a row. A subscription open longer than the last delay resets the count;
 * after the last delay, the connection counts as dropped.
 */
const RELISTEN_DELAYS_MS = [1000, 5000, 30_000];

/** Bounds connecting to a stdio server started again after it rejected `initialize`. */
const RESTART_CONNECT_TIMEOUT_MS = 10_000;

/** Arguments of a tool call. */
export type ToolArguments = Record<string, unknown>;

/** The stateless 2026-07-28 era, or the 2025 era of `initialize` and sessions. */
export type ProtocolEra = "modern" | "legacy";

/**
 * - `disconnected`: the connection dropped, for example the stdio server exited; the next call reconnects.
 * - `needs-auth`: the server rejected the stored credentials and the user has to sign in.
 */
export type ConnectionState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "needs-auth"
  | "failed"
  | "closed";

/** The server a connection reaches: its name and `mcp.json` entry. */
export type ServerTarget = Pick<ServerEntry, "name" | "config">;

/** How a connection authenticates, when it does. */
export interface ConnectionAuth {
  /** Sends credentials; an `OAuthClientProvider` runs pi-mcp's OAuth flow when the server rejects them. */
  readonly provider: AuthProvider | OAuthClientProvider;
  /** Set for servers that sign in with OAuth through this extension. */
  readonly oauth?: OAuthConnectionAuth | undefined;
  /** Tells the user how to sign in, such as "Run /mcp to sign in." */
  readonly signInHint: string;
}

/** Options of a request to a server. */
export interface CallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((progress: ProgressNotification) => void) | undefined;
}

export interface ConnectionOptions {
  readonly entry: ServerTarget;
  /** How the client introduces itself to the server. */
  readonly clientInfo: Implementation;
  /** Offered to the server as its root, and where stdio servers start. Without it the client offers no roots. */
  readonly cwd?: string | undefined;
  readonly auth: ConnectionAuth | undefined;
  /** Makes the HTTP requests of `url` servers; the global `fetch` without it. */
  readonly fetch?: McpFetch | undefined;
  readonly log: ServerLog | undefined;
  /** Called when the server's tools were listed, at connect and after it announced a change. */
  readonly onTools?: ((connection: ServerConnection) => void) | undefined;
  /** Called when the server's skills were listed, after each tool listing, or an entry was refreshed by `readSkill`. */
  readonly onSkills?: ((connection: ServerConnection) => void) | undefined;
  /** Called when `state`, `error`, `tools`, or `skills` change. */
  readonly onChange?: ((connection: ServerConnection) => void) | undefined;
}

const ignore = (): undefined => undefined;

const hasChallengeDetails = (challenge: OAuthChallenge): boolean =>
  (challenge.scope ?? "") !== "" ||
  (challenge.resourceMetadataUrl ?? "") !== "";

const authProvider = (
  provider: AuthProvider | OAuthClientProvider
): AuthProvider =>
  "token" in provider ? provider : adaptOAuthProvider(provider);

const isMethodNotFound = (error: unknown): boolean =>
  error instanceof McpError &&
  error.code === JSON_RPC_ERROR_CODES.methodNotFound;

/**
 * One configured server, on pi-mcp's `McpClient`. Every connection starts with `initialize`, and
 * speaks 2026-07-28 to servers that reject it or when the config pins `protocol: "modern"`. A dropped
 * connection reconnects on the next call; on the 2026-07-28 era a dropped subscription stream is
 * opened again.
 *
 * Its reconnects follow pi's `McpServerConnection` (packages/coding-agent/src/extensions/mcp/runtime.ts,
 * MIT, Earendil Works).
 */
export class ServerConnection {
  readonly entry: ServerTarget;
  state: ConnectionState = "connecting";
  error: string | undefined;
  tools: Tool[] = [];
  /**
   * The server's skills (the MCP Skills extension, SEP-2640), listed with the tools; none when the
   * server does not declare the extension. Invalid entries are left out.
   */
  skills: Skill[] = [];
  /** Whether the server offers resources. They are listed on demand, since listing can take long. */
  hasResources = false;
  /** The server's instructions, describing its tools as a group. */
  instructions: string | undefined;
  protocolVersion: string | undefined;
  private client: McpClient | undefined;
  private opening: Promise<McpClient> | undefined;
  private reconnecting: Promise<void> | undefined;
  /** The number of requests each client has in flight. */
  private readonly inFlight = new Map<McpClient, number>();
  /** Retired clients whose transports are closing. */
  private readonly closing = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly auth: AuthProvider | undefined;
  private stderrTail = "";
  private skillListings = 0;
  private readonly options: ConnectionOptions;

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.entry = options.entry;
    this.auth =
      options.auth === undefined
        ? undefined
        : authProvider(options.auth.provider);
  }

  get name(): string {
    return this.entry.name;
  }

  get timeoutMs(): number {
    return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  }

  get era(): ProtocolEra | undefined {
    if (this.protocolVersion === undefined) {
      return undefined;
    }

    return this.protocolVersion === MODERN_PROTOCOL_VERSION
      ? "modern"
      : "legacy";
  }

  /** The server URL when the server signs in with OAuth. */
  get oauthUrl(): string | undefined {
    return this.options.auth?.oauth !== undefined &&
      isHttpConfig(this.entry.config)
      ? this.entry.config.url
      : undefined;
  }

  get challenge(): OAuthChallenge | undefined {
    return this.options.auth?.oauth?.challenge;
  }

  private get closed(): boolean {
    return this.shutdown.signal.aborted;
  }

  /** Start connecting in the background; the state shows how it went. */
  start(): void {
    this.getClient().catch(ignore);
  }

  /** Resolves once no connect or reconnect is in progress, however it ended. */
  async settled(): Promise<void> {
    for (
      let work = this.reconnecting ?? this.opening;
      work !== undefined;
      work = this.reconnecting ?? this.opening
    ) {
      await work.catch(ignore);
    }
  }

  async getClient(): Promise<McpClient> {
    if (this.closed) {
      throw new Error(`MCP server "${this.name}" is shut down`);
    }

    if (this.client !== undefined) {
      return this.client;
    }

    this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    });

    return await this.opening;
  }

  /** Connect again, for example after a sign-in. Concurrent calls share one reconnect. */
  async reconnect(): Promise<void> {
    this.reconnecting ??= (async () => {
      await this.opening?.catch(ignore);

      if (this.client !== undefined) {
        this.retire(this.client);
      }

      await this.getClient();
    })().finally(() => {
      this.reconnecting = undefined;
    });

    await this.reconnecting;
  }

  /** Disconnect after the stored credentials were removed. */
  async signOut(): Promise<void> {
    await this.settled();

    if (this.client !== undefined) {
      this.retire(this.client);
    }

    if (!this.closed) {
      this.markNeedsAuth(undefined);
    }
  }

  /** Forget the challenge a sign-in answered. */
  clearChallenge(): void {
    this.options.auth?.oauth?.setChallenge(undefined);
  }

  /** Resolves once no transport of this server is open, and refreshed tokens are saved. */
  async close(): Promise<void> {
    this.shutdown.abort();
    this.state = "closed";
    this.changed();

    const clients = new Set(this.inFlight.keys());

    if (this.client !== undefined) {
      clients.add(this.client);
    }

    this.client = undefined;

    for (const client of clients) {
      this.closeClient(client);
    }

    await Promise.all([...this.closing, this.settled()]);
    await this.options.auth?.oauth?.settled();
  }

  async callTool(
    name: string,
    args: ToolArguments,
    options: CallOptions
  ): Promise<CallToolResult> {
    return await this.withClient(
      async (client) =>
        await client.callTool(name, args, this.requestOptions(options))
    );
  }

  async readResource(
    uri: string,
    options: CallOptions
  ): Promise<ReadResourceResult> {
    return await this.withClient(
      async (client) =>
        await client.readResource(uri, this.requestOptions(options)),
      true
    );
  }

  /** One page of the server's resources. */
  async listResources(
    cursor: string | undefined,
    options: CallOptions
  ): Promise<ListResourcesResult> {
    return await this.withClient(async (client) => {
      if (client.serverCapabilities?.resources === undefined) {
        return { resources: [] };
      }

      return await client.listResourcesPage(
        cursor,
        this.requestOptions(options)
      );
    }, true);
  }

  /** One page of the server's resource templates; servers without `resources/templates/list` have none. */
  async listResourceTemplates(
    cursor: string | undefined,
    options: CallOptions
  ): Promise<ListResourceTemplatesResult> {
    return await this.withClient(async (client) => {
      if (client.serverCapabilities?.resources === undefined) {
        return { resourceTemplates: [] };
      }

      try {
        return await client.listResourceTemplatesPage(
          cursor,
          this.requestOptions(options)
        );
      } catch (error) {
        if (isMethodNotFound(error)) {
          return { resourceTemplates: [] };
        }

        throw error;
      }
    }, true);
  }

  /**
   * Read the skill's `SKILL.md`, or the file at `ref` (a path under the skill's root or a URI the
   * entry lists), checked against `entry`. When the check fails, the entry is fetched again with
   * `skills/get` and the file read once more; a second failure throws `SkillVerificationError`.
   */
  async readSkill(
    entry: Skill,
    ref?: string,
    options: CallOptions = {}
  ): Promise<SkillFile> {
    return await this.withClient(async (client) => {
      const request = this.requestOptions(options);

      try {
        return await readSkillFile(client, entry, ref, request);
      } catch (error) {
        if (!(error instanceof SkillVerificationError)) {
          throw error;
        }
      }

      const skill = await getSkill(client, entry.uri, request);

      this.skillRefreshed(client, skill);

      return await readSkillFile(client, skill, ref, request);
    }, true);
  }

  private requestOptions(options: CallOptions): McpRequestOptions {
    return {
      timeoutMs: this.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onProgress === undefined
        ? {}
        : { onProgress: options.onProgress }),
    };
  }

  /**
   * Run a request, connecting when needed. Read-only requests are retried once after a transient
   * HTTP error; tool calls are not, since they may have run.
   */
  private async withClient<T>(
    run: (client: McpClient) => Promise<T>,
    readOnly = false
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const client = await this.getClient();

      this.inFlight.set(client, (this.inFlight.get(client) ?? 0) + 1);

      try {
        return await run(client);
      } catch (error) {
        if (attempt === 1 && readOnly && isTransientError(error)) {
          await sleep(CONNECT_RETRY_DELAYS_MS[0]);
          continue;
        }

        if (attempt === 1 && isSessionExpired(error)) {
          // A 2025-era server that forgot the session (restart, deploy) did not run the request, so
          // retry once on a new session. Its other requests in flight get the same 404 and retry
          // the same way.
          this.retire(client);
          continue;
        }

        const challenge = this.signInChallenge(error);

        if (challenge === undefined) {
          throw error;
        }

        this.retire(client);
        this.markNeedsAuth(challenge);

        throw new Error(this.signInRequiredMessage(), { cause: error });
      } finally {
        this.settle(client);
      }
    }
  }

  /** One request on `client` settled; a retired client closes after its last. */
  private settle(client: McpClient): void {
    const left = (this.inFlight.get(client) ?? 0) - 1;

    if (left > 0) {
      this.inFlight.set(client, left);

      return;
    }

    this.inFlight.delete(client);

    if (this.client !== client) {
      this.closeClient(client);
    }
  }

  private signInChallenge(error: unknown): OAuthChallenge | undefined {
    return this.options.auth === undefined ? undefined : signInChallenge(error);
  }

  private signInRequiredMessage(): string {
    const hint = this.options.auth?.signInHint;
    const message = `MCP server "${this.name}" requires sign-in.`;

    return hint === undefined ? message : `${message} ${hint}`;
  }

  private markNeedsAuth(challenge: OAuthChallenge | undefined): void {
    if (challenge !== undefined && hasChallengeDetails(challenge)) {
      this.options.auth?.oauth?.setChallenge(challenge);
    }

    this.state = "needs-auth";
    this.error = undefined;
    this.changed();
  }

  private changed(): void {
    this.options.onChange?.(this);
  }

  /**
   * Stop handing `client` to new requests. It closes once its requests in flight settle, so a
   * challenge or a reconnect does not fail calls whose tools may already have run.
   */
  private retire(client: McpClient): void {
    if (this.client === client) {
      this.client = undefined;
    }

    if (!this.inFlight.has(client)) {
      this.closeClient(client);
    }
  }

  private closeClient(client: McpClient): void {
    const closing = client.close().catch(ignore);

    this.closing.add(closing);
    void closing.finally(() => {
      this.closing.delete(closing);
    });
  }

  private async open(): Promise<McpClient> {
    this.state = "connecting";
    this.changed();

    const http = isHttpConfig(this.entry.config);
    const preference = this.entry.config.protocol ?? "auto";
    const retries = http ? CONNECT_RETRY_DELAYS_MS : [];

    let protocol: McpProtocolMode =
      preference === "modern" ? MODERN_PROTOCOL_VERSION : "auto";

    // Set once a stdio server was started again with 2026-07-28; reported if that fails too.
    let rejected: McpInitializeRejectedError | undefined;

    for (let attempt = 0; ;) {
      try {
        return await this.connectOnce(
          protocol,
          rejected === undefined ? undefined : RESTART_CONNECT_TIMEOUT_MS
        );
      } catch (error) {
        // A stdio server that only speaks 2026-07-28 may exit after rejecting `initialize`, or refuse
        // `server/discover` on that process; start it once more with that revision. Not after a
        // timeout: such a server ignores requests it does not know.
        if (
          preference === "auto" &&
          !http &&
          rejected === undefined &&
          error instanceof McpInitializeRejectedError &&
          !(error.discoverError instanceof McpTimeoutError) &&
          !this.closed
        ) {
          rejected = error;
          protocol = MODERN_PROTOCOL_VERSION;
          continue;
        }

        const reported = rejected ?? error;
        const delay = retries[attempt];

        attempt += 1;

        if (this.closed || delay === undefined || !isTransientError(error)) {
          throw this.connectFailed(reported);
        }

        await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(
          ignore
        );

        if (this.closed) {
          throw this.connectFailed(reported);
        }
      }
    }
  }

  private createClient(
    protocol: McpProtocolMode,
    connectTimeoutMs: number | undefined
  ): McpClient {
    const { cwd, log, clientInfo } = this.options;

    const client = new McpClient({
      ...clientInfo,
      protocol,
      requestTimeoutMs: this.timeoutMs,
      ...(connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: Math.min(connectTimeoutMs, this.timeoutMs) }),
      ...(cwd === undefined
        ? {}
        : {
            roots: [{ uri: pathToFileURL(cwd).href, name: path.basename(cwd) }],
          }),
      // Servers on 2026-07-28 send log messages only for requests that ask for them.
      ...(log === undefined ? {} : { logLevel: "info" as const }),
    });

    if (log !== undefined) {
      client.onNotification("notifications/message", (params) => {
        log.write(this.name, params);
      });
    }

    client.onNotification("notifications/tools/list_changed", () => {
      void this.refreshTools(client);
    });

    return client;
  }

  private async listTools(client: McpClient): Promise<Tool[]> {
    // Servers without the tools capability (prompts or resources only) do not answer tools/list.
    if (client.serverCapabilities?.tools === undefined) {
      return [];
    }

    return await client.listTools({
      timeoutMs: this.timeoutMs,
      signal: this.shutdown.signal,
    });
  }

  private connected(client: McpClient, tools: Tool[]): void {
    const instructions = client.instructions?.trim() ?? "";

    this.client = client;
    this.tools = tools;
    this.hasResources = client.serverCapabilities?.resources !== undefined;
    this.instructions = instructions === "" ? undefined : instructions;
    this.protocolVersion = client.protocolVersion;
    this.state = "connected";
    this.error = undefined;
    this.options.onTools?.(this);
    this.changed();
  }

  private async connectOnce(
    protocol: McpProtocolMode,
    connectTimeoutMs: number | undefined
  ): Promise<McpClient> {
    const client = this.createClient(protocol, connectTimeoutMs);
    let closing: Promise<void> | undefined;

    const closeClient = (): void => {
      closing ??= client.close().catch(ignore);
    };

    this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
    this.stderrTail = "";

    try {
      const transport = createTransport(this.entry, {
        cwd: this.options.cwd,
        auth: this.auth,
        fetch: this.options.fetch,
        onStderr: (text) => {
          this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_CHARS);
          this.options.log?.writeStderr(this.name, text);
        },
      });

      await client.connect(transport);

      if (
        this.entry.config.protocol === "legacy" &&
        client.protocolVersion === MODERN_PROTOCOL_VERSION
      ) {
        throw new Error(
          `The server speaks only ${MODERN_PROTOCOL_VERSION}, and the config asks for the 2025 protocol`
        );
      }

      client.onClose(() => {
        this.disconnected(client, "Connection closed");
      });

      const tools = await this.listTools(client);

      if (this.closed) {
        throw new Error("shut down while connecting");
      }

      if (client.connectionState !== "connected") {
        throw new Error("connection closed during setup");
      }

      this.connected(client, tools);
      await this.listSkills(client);

      if (
        this.era === "modern" &&
        client.serverCapabilities?.tools?.listChanged === true
      ) {
        void this.watchToolChanges(client);
      }

      return client;
    } catch (error) {
      closeClient();
      await closing;

      throw error;
    } finally {
      this.shutdown.signal.removeEventListener("abort", closeClient);
    }
  }

  private withStderr(message: string): string {
    const tail = this.stderrTail.trim();

    return tail === "" ? message : `${message}\n${tail}`;
  }

  private connectFailed(error: unknown): Error {
    const challenge = this.signInChallenge(error);

    if (challenge !== undefined && !this.closed) {
      this.markNeedsAuth(challenge);

      return new Error(this.signInRequiredMessage(), { cause: error });
    }

    this.state = this.closed ? "closed" : "failed";
    this.error = this.withStderr(errorMessage(error));
    this.changed();

    return new Error(
      `MCP server "${this.name}" failed to connect: ${this.error}`,
      { cause: error }
    );
  }

  /** The client stopped serving: the next call reconnects; until then the state shows why. */
  private disconnected(client: McpClient, reason: string): void {
    if (this.client !== client || this.closed) {
      return;
    }

    this.client = undefined;
    this.state = "disconnected";
    this.error = this.withStderr(reason);
    this.changed();
  }

  private async refreshTools(client: McpClient): Promise<void> {
    if (this.client !== client || this.closed) {
      return;
    }

    try {
      const tools = await this.listTools(client);

      if (this.client !== client || this.closed) {
        return;
      }

      this.tools = tools;
      this.options.onTools?.(this);
      void this.listSkills(client);
    } catch (error) {
      this.error = `Failed to refresh tools: ${errorMessage(error)}`;
    }

    this.changed();
  }

  /**
   * List the skills on `client`. A failure leaves the last listing in place and does not fail the
   * connection, since its tools still work; a listing that a newer one overtook is dropped.
   */
  private async listSkills(client: McpClient): Promise<void> {
    this.skillListings += 1;

    const listing = this.skillListings;
    let listed: Skill[] | undefined;
    let failure = "";

    try {
      listed = await listSkills(client, {
        timeoutMs: this.timeoutMs,
        signal: this.shutdown.signal,
      });
    } catch (error) {
      failure = errorMessage(error);
    }

    if (
      listing !== this.skillListings ||
      this.client !== client ||
      this.closed
    ) {
      return;
    }

    if (listed === undefined) {
      this.error = `Failed to list skills: ${failure}`;
    } else {
      this.skills = listed;
      this.options.onSkills?.(this);
    }

    this.changed();
  }

  /** Put an entry `readSkill` fetched again in place of the listed one. */
  private skillRefreshed(client: McpClient, skill: Skill): void {
    const index = this.skills.findIndex((listed) => listed.uri === skill.uri);

    if (index === -1 || this.client !== client || this.closed) {
      return;
    }

    this.skills = this.skills.with(index, skill);
    this.options.onSkills?.(this);
    this.changed();
  }

  /**
   * Servers on 2026-07-28 send tool list changes only on a `subscriptions/listen` stream. Keep one
   * open while `client` is the connection, reopen it when it ends, and list the tools after
   * reopening, since changes in between were missed. When it keeps ending, the connection counts as
   * dropped, so the next call reconnects.
   */
  private async watchToolChanges(client: McpClient): Promise<void> {
    const current = (): boolean =>
      this.client === client &&
      !this.closed &&
      client.connectionState === "connected";

    const lastDelay = RELISTEN_DELAYS_MS.at(-1) ?? 0;
    let ends = 0;
    let failure = "subscription ended";

    for (let opened = 0; current(); opened += 1) {
      const openedAt = Date.now();

      try {
        const subscription = await client.listen(
          { toolsListChanged: true },
          { signal: this.shutdown.signal }
        );

        if (subscription.notifications.toolsListChanged !== true) {
          subscription.close();

          return;
        }

        if (opened > 0) {
          void this.refreshTools(client);
        }

        await subscription.closed;
      } catch (error) {
        failure = errorMessage(error);
      }

      ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;

      const delay = RELISTEN_DELAYS_MS[ends - 1];

      if (!current()) {
        return;
      }

      if (delay === undefined) {
        this.disconnected(client, `Change notifications stopped: ${failure}`);
        this.closeClient(client);

        return;
      }

      await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(
        ignore
      );
    }
  }
}
