import path from "node:path";

import {
  StdioTransport,
  StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import type {
  AuthProvider,
  McpFetch,
  McpTransport,
} from "@earendil-works/pi-mcp";

import { isHttpConfig } from "../config/schema.ts";
import { expandHome, resolveConfigValues } from "../config/values.ts";
import type { ServerTarget } from "./connection.ts";

/**
 * Streamable HTTP for `url` servers, with resolved headers, the connection's auth provider and fetch.
 * Stdio for `command` servers, in pi's environment plus the resolved `env`, with `~` expanded and a
 * relative `cwd` resolved against `cwd`, or the process's directory without one; `onStderr` gets
 * what the server writes to stderr.
 */
export const createTransport = (
  entry: ServerTarget,
  {
    cwd,
    auth,
    fetch,
    onStderr,
  }: {
    readonly cwd: string | undefined;
    readonly auth: AuthProvider | undefined;
    readonly fetch: McpFetch | undefined;
    readonly onStderr: (text: string) => void;
  }
): McpTransport => {
  const { config, name } = entry;

  if (isHttpConfig(config)) {
    return new StreamableHttpTransport({
      url: config.url,
      headers: resolveConfigValues(
        config.headers,
        (key) => `MCP server "${name}" header "${key}"`
      ),
      ...(auth === undefined ? {} : { authProvider: auth }),
      ...(fetch === undefined ? {} : { fetch }),
    });
  }

  return new StdioTransport({
    command: expandHome(config.command),
    args: (config.args ?? []).map(expandHome),
    cwd: path.resolve(cwd ?? "", expandHome(config.cwd ?? ".")),
    env: resolveConfigValues(
      config.env,
      (key) => `MCP server "${name}" env "${key}"`
    ),
    stderr: "pipe",
    onStderr,
  });
};
