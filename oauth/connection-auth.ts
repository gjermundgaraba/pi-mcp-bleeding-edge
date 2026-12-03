import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import {
  OAuthError,
  parseWwwAuthenticate,
  refreshAuthorization,
} from "@earendil-works/pi-mcp/oauth";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
} from "@earendil-works/pi-mcp/oauth";

import { SignInRequiredError } from "./errors.ts";
import type { OAuthChallenge } from "./errors.ts";
import { RefreshLockBusyError, storedTokens } from "./store.ts";
import type { StoredServerAuth, StoredTokens } from "./store.ts";

const EXPIRY_SKEW_MS = 30_000;

/** Token endpoint errors that a later refresh with the same grant may get past (RFC 6749 §5.2 and §4.1.2.1). */
const TRY_LATER = new Set(["server_error", "temporarily_unavailable"]);

/**
 * Credentials of a connection to a server that signs in with OAuth. Connections never start a
 * browser flow: they send the stored access token, refresh it when it expired or the server rejects
 * it, and otherwise fail with {@link SignInRequiredError}.
 */
export interface OAuthConnectionAuth extends AuthProvider {
  /** The last challenge the server sent, for the next sign-in. */
  readonly challenge: OAuthChallenge | undefined;
  /** Remember the challenge of a rejection the transport reported, or forget it after a sign-in. */
  readonly setChallenge: (challenge: OAuthChallenge | undefined) => void;
  /** Resolves once no refresh is in flight, so rotated refresh tokens are saved before exit. */
  readonly settled: () => Promise<void>;
}

/**
 * A stored client as pi-mcp's token requests take it: the SDK's stored shape allows `undefined` in
 * optional fields, and a registered client's authentication method decides how it authenticates.
 */
const tokenClient = (
  client: NonNullable<StoredServerAuth["client"]>
): OAuthClientInformationMixed => {
  const { client_id: clientId, client_secret: secret } = client;

  const base = {
    client_id: clientId,
    ...(secret === undefined ? {} : { client_secret: secret }),
  };

  return "redirect_uris" in client &&
    client.token_endpoint_auth_method !== undefined
    ? {
        ...base,
        redirect_uris: client.redirect_uris,
        token_endpoint_auth_method: client.token_endpoint_auth_method,
      }
    : base;
};

/** The authorization server metadata a refresh uses: where to send it and how to authenticate. */
const tokenMetadata = ({
  issuer,
  authorization_endpoint: authorizationEndpoint,
  token_endpoint: tokenEndpoint,
  response_types_supported: responseTypes,
  token_endpoint_auth_methods_supported: authMethods,
}: NonNullable<
  NonNullable<StoredServerAuth["discovery"]>["authorizationServerMetadata"]
>): AuthorizationServerMetadata => ({
  issuer,
  authorization_endpoint: authorizationEndpoint,
  token_endpoint: tokenEndpoint,
  response_types_supported: responseTypes,
  ...(authMethods === undefined
    ? {}
    : { token_endpoint_auth_methods_supported: authMethods }),
});

const isExpired = (tokens: StoredTokens): boolean =>
  tokens.expiresAt !== undefined &&
  Date.now() > tokens.expiresAt - EXPIRY_SKEW_MS;

/** The challenge of a 401 or 403 response, and whether it asks for more scope. */
const challengeOf = (
  response: Response
): { challenge: OAuthChallenge; insufficientScope: boolean } => {
  const { resourceMetadataUrl, scope, error } = parseWwwAuthenticate(
    response.headers.get("www-authenticate")
  );

  return {
    challenge: { resourceMetadataUrl: resourceMetadataUrl?.href, scope },
    insufficientScope: error === "insufficient_scope",
  };
};

/** Where a connection reads and saves its server's OAuth state, such as {@link ServerCredentials}. */
export interface ConnectionCredentials {
  readonly read: () =>
    | StoredServerAuth
    | undefined
    | Promise<StoredServerAuth | undefined>;
  readonly update: (
    change: (current: StoredServerAuth) => StoredServerAuth | undefined
  ) => Promise<void>;
  /** Run `fn` while no other holder of the same state refreshes its tokens; without it, refreshes take no lock. */
  readonly withRefreshLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export const createOAuthConnectionAuth = (options: {
  readonly credentials: ConnectionCredentials;
  /** A configured client, with its secret resolved; undefined for registered and document clients. */
  readonly configuredClient?: () => OAuthClientInformationMixed | undefined;
  /** Makes the refresh requests; the global `fetch` without it. */
  readonly fetch?: McpFetch | undefined;
}): OAuthConnectionAuth => {
  const { credentials } = options;
  let challenge: OAuthChallenge | undefined;
  let refreshing: Promise<void> | undefined;

  const storedTokensNow = async (): Promise<StoredTokens | undefined> => {
    const current = await credentials.read();

    return current?.tokens;
  };

  const refreshOnce = async (
    failedToken: string | undefined
  ): Promise<void> => {
    const current = await credentials.read();
    const tokens = current?.tokens;

    if (tokens !== undefined && tokens.access_token !== failedToken) {
      return;
    }

    const stored = current?.client;

    const client =
      options.configuredClient?.() ??
      (stored === undefined ? undefined : tokenClient(stored));

    const discovery = current?.discovery;

    const refreshToken = tokens?.refresh_token ?? "";

    if (
      tokens === undefined ||
      refreshToken === "" ||
      client === undefined ||
      discovery === undefined
    ) {
      throw new SignInRequiredError(challenge);
    }

    let refreshed;

    try {
      refreshed = await refreshAuthorization(discovery.authorizationServerUrl, {
        clientInformation: client,
        refreshToken,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(discovery.authorizationServerMetadata === undefined
          ? {}
          : { metadata: tokenMetadata(discovery.authorizationServerMetadata) }),
        ...(discovery.resourceMetadata === undefined
          ? {}
          : { resource: discovery.resourceMetadata.resource }),
      });
    } catch (error) {
      if (error instanceof OAuthError && !TRY_LATER.has(error.code)) {
        throw new SignInRequiredError(challenge, { cause: error });
      }

      throw error;
    }

    await credentials.update((state) => ({
      ...state,
      tokens: storedTokens(refreshed, tokens),
    }));
  };

  const refresh = async (failedToken: string | undefined): Promise<void> => {
    const run = async (): Promise<void> => {
      await refreshOnce(failedToken);
    };

    refreshing ??= (credentials.withRefreshLock?.(run) ?? run())
      .catch((error: unknown) => {
        if (!(error instanceof RefreshLockBusyError)) {
          throw error;
        }
      })
      .finally(() => {
        refreshing = undefined;
      });

    await refreshing;
  };

  return {
    get challenge() {
      return challenge;
    },
    setChallenge(next) {
      challenge = next;
    },
    async token() {
      const tokens = await storedTokensNow();

      if (
        tokens !== undefined &&
        isExpired(tokens) &&
        (tokens.refresh_token ?? "") !== ""
      ) {
        await refresh(tokens.access_token).catch(() => undefined);
      }

      const refreshed = await storedTokensNow();

      return refreshed?.access_token;
    },
    async onUnauthorized({ response, token }) {
      const rejected = challengeOf(response);

      ({ challenge } = rejected);

      // A refresh keeps the grant's scope, so only a new sign-in gets more.
      if (rejected.insufficientScope) {
        throw new SignInRequiredError(challenge);
      }

      await refresh(token);

      const current = await storedTokensNow();

      if (current?.access_token === token) {
        throw new SignInRequiredError(challenge);
      }
    },
    async settled() {
      await refreshing?.catch(() => undefined);
    },
  };
};
