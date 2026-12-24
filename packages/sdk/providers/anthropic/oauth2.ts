/** Anthropic OAuth2 PKCE + loopback callback server flow. */

import {
  DEFAULT_OAUTH_CALLBACK_PATH,
  DEFAULT_OAUTH_TIMEOUT_MS,
  exchangeOAuthFormToken,
  generateOAuthState,
  generatePkcePair,
  startLoopbackCallbackServer,
  type OAuthTokenResponse,
} from "../oauth2-core.ts";

export const ANTHROPIC_OAUTH_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
export const ANTHROPIC_OAUTH_TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
export const ANTHROPIC_OAUTH_DEFAULT_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const ANTHROPIC_OAUTH_DEFAULT_SCOPES = "org:create_api_key user:profile user:inference";

export interface AnthropicAuthorizeUrlParams {
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly clientId?: string;
  readonly scopes?: string;
  readonly authorizeUrl?: string;
}

export interface AnthropicExchangeCodeParams {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly state?: string;
  readonly clientId?: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AnthropicRefreshTokenParams {
  readonly refreshToken: string;
  readonly clientId?: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AnthropicOAuthLoginOptions {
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

export function buildAnthropicAuthorizeUrl(params: AnthropicAuthorizeUrlParams): string {
  const url = new URL(params.authorizeUrl ?? ANTHROPIC_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("code", "true");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId ?? ANTHROPIC_OAUTH_DEFAULT_CLIENT_ID);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes ?? ANTHROPIC_OAUTH_DEFAULT_SCOPES);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  return url.toString();
}

export function exchangeAnthropicCode(
  params: AnthropicExchangeCodeParams,
): Promise<OAuthTokenResponse> {
  const formParams: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: params.clientId ?? ANTHROPIC_OAUTH_DEFAULT_CLIENT_ID,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  };
  if (params.state !== undefined && params.state.length > 0) {
    formParams["state"] = params.state;
  }
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? ANTHROPIC_OAUTH_TOKEN_URL,
    params: formParams,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

export function refreshAnthropicToken(
  params: AnthropicRefreshTokenParams,
): Promise<OAuthTokenResponse> {
  if (params.refreshToken.length === 0) {
    return Promise.reject(new RangeError("Anthropic refresh token must not be empty."));
  }
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? ANTHROPIC_OAUTH_TOKEN_URL,
    params: {
      grant_type: "refresh_token",
      client_id: params.clientId ?? ANTHROPIC_OAUTH_DEFAULT_CLIENT_ID,
      refresh_token: params.refreshToken,
    },
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

/** Complete Anthropic OAuth2 PKCE login using a loopback callback server and token exchange. */
export async function loginAnthropicOAuth(
  options: AnthropicOAuthLoginOptions,
): Promise<OAuthTokenResponse> {
  const pkce = generatePkcePair();
  const state = generateOAuthState();
  const server = await startLoopbackCallbackServer({
    expectedState: state,
    callbackPath: options.callbackPath ?? DEFAULT_OAUTH_CALLBACK_PATH,
    port: options.port,
    timeoutMs: options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS,
    signal: options.signal,
  });

  try {
    const authorizeUrl = buildAnthropicAuthorizeUrl({
      redirectUri: server.redirectUri,
      state,
      codeChallenge: pkce.challenge,
      clientId: options.clientId,
      scopes: options.scopes,
      authorizeUrl: options.authorizeUrl,
    });
    await options.openBrowser(authorizeUrl);
    const code = await server.waitForCode;
    return await exchangeAnthropicCode({
      code,
      redirectUri: server.redirectUri,
      codeVerifier: pkce.verifier,
      state,
      clientId: options.clientId,
      tokenUrl: options.tokenUrl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } finally {
    await server.close();
  }
}
