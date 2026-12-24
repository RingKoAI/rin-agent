/** Google Gemini OAuth2 PKCE + loopback callback server flow. */

import {
  DEFAULT_OAUTH_CALLBACK_PATH,
  DEFAULT_OAUTH_TIMEOUT_MS,
  exchangeOAuthFormToken,
  generateOAuthState,
  generatePkcePair,
  startLoopbackCallbackServer,
  type OAuthTokenResponse,
} from "../oauth2-core.ts";

export const GEMINI_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GEMINI_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GEMINI_OAUTH_DEFAULT_SCOPES = "https://www.googleapis.com/auth/cloud-platform openid email profile";

export interface GeminiAuthorizeUrlParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly scopes?: string;
  readonly authorizeUrl?: string;
}

export interface GeminiExchangeCodeParams {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GeminiRefreshTokenParams {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly refreshToken: string;
  readonly tokenUrl?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GeminiOAuthLoginOptions {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly openBrowser: (authorizeUrl: string) => void | Promise<void>;
  readonly scopes?: string;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly callbackPath?: string;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function buildGeminiAuthorizeUrl(params: GeminiAuthorizeUrlParams): string {
  if (params.clientId.length === 0) {
    throw new RangeError("Gemini OAuth clientId must not be empty.");
  }
  const url = new URL(params.authorizeUrl ?? GEMINI_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes ?? GEMINI_OAUTH_DEFAULT_SCOPES);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  return url.toString();
}

export function exchangeGeminiCode(params: GeminiExchangeCodeParams): Promise<OAuthTokenResponse> {
  if (params.clientId.length === 0) {
    return Promise.reject(new RangeError("Gemini OAuth clientId must not be empty."));
  }
  const formParams: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: params.clientId,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  };
  if (params.clientSecret !== undefined && params.clientSecret.length > 0) {
    formParams["client_secret"] = params.clientSecret;
  }
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? GEMINI_OAUTH_TOKEN_URL,
    params: formParams,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

export function refreshGeminiToken(params: GeminiRefreshTokenParams): Promise<OAuthTokenResponse> {
  if (params.clientId.length === 0) {
    return Promise.reject(new RangeError("Gemini OAuth clientId must not be empty."));
  }
  if (params.refreshToken.length === 0) {
    return Promise.reject(new RangeError("Gemini refresh token must not be empty."));
  }
  const formParams: Record<string, string> = {
    grant_type: "refresh_token",
    client_id: params.clientId,
    refresh_token: params.refreshToken,
  };
  if (params.clientSecret !== undefined && params.clientSecret.length > 0) {
    formParams["client_secret"] = params.clientSecret;
  }
  return exchangeOAuthFormToken({
    tokenUrl: params.tokenUrl ?? GEMINI_OAUTH_TOKEN_URL,
    params: formParams,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
  });
}

/** Complete Google Gemini OAuth2 PKCE login using a loopback callback server and token exchange. */
export async function loginGeminiOAuth(
  options: GeminiOAuthLoginOptions,
): Promise<OAuthTokenResponse> {
  if (options.clientId.length === 0) {
    throw new RangeError("Gemini OAuth clientId must not be empty.");
  }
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
    const authorizeUrl = buildGeminiAuthorizeUrl({
      clientId: options.clientId,
      redirectUri: server.redirectUri,
      state,
      codeChallenge: pkce.challenge,
      scopes: options.scopes,
      authorizeUrl: options.authorizeUrl,
    });
    await options.openBrowser(authorizeUrl);
    const code = await server.waitForCode;
    return await exchangeGeminiCode({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      code,
      redirectUri: server.redirectUri,
      codeVerifier: pkce.verifier,
      tokenUrl: options.tokenUrl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } finally {
    await server.close();
  }
}
