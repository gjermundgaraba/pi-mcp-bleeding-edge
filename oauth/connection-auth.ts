import {
  extractWWWAuthenticateParams,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
} from "@modelcontextprotocol/client";
import type {
  AuthProvider,
  FetchLike,
  OAuthClientInformationMixed,
} from "@modelcontextprotocol/client";

import { SignInRequiredError } from "./errors.ts";
import type { OAuthChallenge } from "./errors.ts";
import { RefreshLockBusyError, storedTokens } from "./store.ts";
import type { StoredServerAuth, StoredTokens } from "./store.ts";

const EXPIRY_SKEW_MS = 30_000;

/** Token endpoint errors that a later refresh with the same grant may get past (RFC 6749 §5.2 and §4.1.2.1). */
const TRY_LATER = new Set<string>([
  OAuthErrorCode.ServerError,
  OAuthErrorCode.TemporarilyUnavailable,
]);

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

const isExpired = (tokens: StoredTokens): boolean =>
  tokens.expiresAt !== undefined &&
  Date.now() > tokens.expiresAt - EXPIRY_SKEW_MS;

/** The challenge of a 401 or 403 response. */
export const challengeOf = (response: Response): OAuthChallenge => {
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);

  return { resourceMetadataUrl: resourceMetadataUrl?.href, scope };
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
  readonly fetch?: FetchLike | undefined;
}): OAuthConnectionAuth => {
  const { credentials } = options;
  let challenge: OAuthChallenge | undefined;
  let refreshing: Promise<void> | undefined;
  let lastToken: string | undefined;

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

    const client = options.configuredClient?.() ?? current?.client;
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
        ...(options.fetch === undefined ? {} : { fetchFn: options.fetch }),
        ...(discovery.authorizationServerMetadata === undefined
          ? {}
          : { metadata: discovery.authorizationServerMetadata }),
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

      lastToken = refreshed?.access_token;

      return lastToken;
    },
    async onUnauthorized({ response }: { readonly response: Response }) {
      challenge = challengeOf(response);
      await refresh(lastToken);

      const current = await storedTokensNow();

      if (current?.access_token === lastToken) {
        throw new SignInRequiredError(challenge);
      }
    },
    async settled() {
      await refreshing?.catch(() => undefined);
    },
  };
};
