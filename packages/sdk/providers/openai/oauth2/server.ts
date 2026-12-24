/** OpenAI OAuth2 PKCE + loopback callback server flow. */

import {
  DEFAULT_OAUTH_TIMEOUT_MS,
  exchangeOAuthFormToken,
  generateOAuthState,
  generatePkcePair,
  startLoopbackCallbackServer,
  type LoopbackCallbackServer,
  type OAuthTokenResponse,
} from "../../oauth2-core.ts";

export const OPENAI_OAUTH_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OPENAI_OAUTH_DEFAULT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_OAUTH_DEFAULT_SCOPES = "openid profile email offline_access";
export const OPENAI_OAUTH_CALLBACK_PATH = "/auth/callback";

export interface OpenAiAuthorizeUrlParams {
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly clientId?: string;
  readonly scopes?: string;
  readonly authorizeUrl?: string;
}

export interface OpenAiExchangeCodeParams {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly clientId?: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface OpenAiRefreshTokenParams {
  readonly refreshToken: string;
  readonly clientId?: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface OpenAiOAuthServerOptions {
  readonly expectedState: string;
  readonly callbackPath?: string;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface OpenAiOAuthLoginOptions {
  readonly openBrowser: (authorizeUrl: string) => void | Promise<void>;
  readonly clientId?: string;
  readonly scopes?: string;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly callbackPath?: string;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function buildOpenAiAuthorizeUrl(params: OpenAiAuthorizeUrlParams): string {
  const url = new URL(params.authorizeUrl ?? OPENAI_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId ?? OPENAI_OAUTH_DEFAULT_CLIENT_ID);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes ?? OPENAI_OAUTH_DEFAULT_SCOPES);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  return url.toString();
}

export function exchangeOpenAiCode(params: OpenAiExchangeCodeParams): Promise<OAuthTokenResponse> {
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? OPENAI_OAUTH_TOKEN_URL,
    params: {
      grant_type: "authorization_code",
      client_id: params.clientId ?? OPENAI_OAUTH_DEFAULT_CLIENT_ID,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    },
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

export function refreshOpenAiToken(params: OpenAiRefreshTokenParams): Promise<OAuthTokenResponse> {
  if (params.refreshToken.length === 0) {
    return Promise.reject(new RangeError("OpenAI refresh token must not be empty."));
  }
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? OPENAI_OAUTH_TOKEN_URL,
    params: {
      grant_type: "refresh_token",
      client_id: params.clientId ?? OPENAI_OAUTH_DEFAULT_CLIENT_ID,
      refresh_token: params.refreshToken,
    },
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

export function startOpenAiOAuthServer(
  options: OpenAiOAuthServerOptions,
): Promise<LoopbackCallbackServer> {
  return startLoopbackCallbackServer({
    expectedState: options.expectedState,
    callbackPath: options.callbackPath ?? OPENAI_OAUTH_CALLBACK_PATH,
    port: options.port,
    timeoutMs: options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS,
    signal: options.signal,
  });
}

/** Complete OpenAI OAuth2 PKCE login using a loopback callback server and token exchange. */
export async function loginOpenAiOAuth(
  options: OpenAiOAuthLoginOptions,
): Promise<OAuthTokenResponse> {
  const pkce = generatePkcePair();
  const state = generateOAuthState();
  const server = await startOpenAiOAuthServer({
    expectedState: state,
    callbackPath: options.callbackPath,
    port: options.port,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });

  try {
    const authorizeUrl = buildOpenAiAuthorizeUrl({
      redirectUri: server.redirectUri,
      state,
      codeChallenge: pkce.challenge,
      clientId: options.clientId,
      scopes: options.scopes,
      authorizeUrl: options.authorizeUrl,
    });
    await options.openBrowser(authorizeUrl);
    const code = await server.waitForCode;
    return await exchangeOpenAiCode({
      code,
      redirectUri: server.redirectUri,
      codeVerifier: pkce.verifier,
      clientId: options.clientId,
      tokenUrl: options.tokenUrl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } finally {
    await server.close();
  }
}
