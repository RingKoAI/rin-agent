import { readJsonSafe, writeJsonAtomic } from "./atomic.ts";
import { authFilePath } from "./paths.ts";

export const OAUTH_DOMAINS = [
  "openai-oauth",
  "anthropic-oauth",
  "gemini-oauth",
  "github-copilot",
  "xai-oauth",
] as const;

export type OAuthDomainName = (typeof OAUTH_DOMAINS)[number];

export interface OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  login?: string;
  avatarUrl?: string;
}

export interface OAuthAccount {
  id: string;
  uuid?: string;
  credential: OAuthCredential;
  authenticatedAt: number;
}

export interface OAuthDomain {
  defaultAccountId?: string;
  accounts: OAuthAccount[];
}

export interface KeyCredentialEntry {
  type: "key";
  providerName: string;
  providerType?: string;
  key: string;
  keys?: string[];
}

export interface AuthStoreData {
  oauth: Record<string, OAuthDomain>;
  apikeys: Record<string, KeyCredentialEntry>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const WHITESPACE_PATTERN = /\s/;
const ROUND_ROBIN_CURSORS = new Map<string, number>();

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertSafeKey(key: string, label: string): string {
  if (typeof key !== "string") {
    throw new RangeError(`Invalid ${label}: expected a string.`);
  }
  const trimmed = key.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || hasControlChar(trimmed)) {
    throw new RangeError(`Invalid ${label}.`);
  }
  if (FORBIDDEN_KEYS.has(trimmed)) {
    throw new RangeError(`Forbidden ${label} "${trimmed}".`);
  }
  return trimmed;
}

function validateSingleApiKey(candidate: string): string {
  if (candidate.includes("\r") || candidate.includes("\n") || candidate.includes("\0")) {
    throw new RangeError("API key must not contain CR, LF, or NUL characters.");
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    throw new RangeError("API key must not be empty.");
  }
  if (hasControlChar(trimmed) || WHITESPACE_PATTERN.test(trimmed)) {
    throw new RangeError("API key must not contain control characters or whitespace.");
  }
  return trimmed;
}

function parseApiKeyPool(rawKey: string): string[] {
  if (typeof rawKey !== "string") {
    throw new RangeError("API key must be a string.");
  }
  if (rawKey.includes("\r") || rawKey.includes("\0")) {
    throw new RangeError("API key must not contain CR or NUL characters.");
  }

  const parts = rawKey.split(/[,\n]+/);
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (part.trim().length === 0) {
      continue;
    }
    const validated = validateSingleApiKey(part);
    if (!seen.has(validated)) {
      seen.add(validated);
      keys.push(validated);
    }
  }
  if (keys.length === 0) {
    throw new RangeError("At least one valid API key is required.");
  }
  return keys;
}

function validateOAuthCredential(raw: unknown): OAuthCredential {
  if (!isPlainObject(raw)) {
    throw new Error("Auth store is corrupt: invalid OAuth credential object.");
  }
  if (raw.type !== "oauth") {
    throw new Error("Auth store is corrupt: OAuth credential type must be \"oauth\".");
  }
  if (typeof raw.access !== "string" || raw.access.length === 0 || hasControlChar(raw.access)) {
    throw new Error("Auth store is corrupt: invalid OAuth access token.");
  }
  if (typeof raw.refresh !== "string" || raw.refresh.length === 0 || hasControlChar(raw.refresh)) {
    throw new Error("Auth store is corrupt: invalid OAuth refresh token.");
  }
  if (typeof raw.expires !== "number" || !Number.isFinite(raw.expires)) {
    throw new Error("Auth store is corrupt: invalid OAuth expiration timestamp.");
  }

  const credential: OAuthCredential = {
    type: "oauth",
    access: raw.access,
    refresh: raw.refresh,
    expires: raw.expires,
  };
  if (raw.accountId !== undefined) {
    if (typeof raw.accountId !== "string") {
      throw new Error("Auth store is corrupt: invalid OAuth accountId.");
    }
    credential.accountId = raw.accountId;
  }
  if (raw.login !== undefined) {
    if (typeof raw.login !== "string") {
      throw new Error("Auth store is corrupt: invalid OAuth login.");
    }
    credential.login = raw.login;
  }
  if (raw.avatarUrl !== undefined) {
    if (typeof raw.avatarUrl !== "string") {
      throw new Error("Auth store is corrupt: invalid OAuth avatarUrl.");
    }
    credential.avatarUrl = raw.avatarUrl;
  }
  return credential;
}

function validateOAuthAccount(raw: unknown): OAuthAccount {
  if (!isPlainObject(raw)) {
    throw new Error("Auth store is corrupt: invalid OAuth account object.");
  }
  if (typeof raw.id !== "string") {
    throw new Error("Auth store is corrupt: invalid OAuth account id.");
  }
  const id = assertSafeKey(raw.id, "OAuth account id");
  if (typeof raw.authenticatedAt !== "number" || !Number.isFinite(raw.authenticatedAt)) {
    throw new Error("Auth store is corrupt: invalid OAuth authenticatedAt timestamp.");
  }

  const account: OAuthAccount = {
    id,
    credential: validateOAuthCredential(raw.credential),
    authenticatedAt: raw.authenticatedAt,
  };
  if (raw.uuid !== undefined) {
    if (typeof raw.uuid !== "string") {
      throw new Error("Auth store is corrupt: invalid OAuth uuid.");
    }
    account.uuid = raw.uuid;
  }
  return account;
}

function parseAuthStore(raw: unknown): AuthStoreData {
  if (!isPlainObject(raw)) {
    throw new Error("Auth store is corrupt: root value must be a JSON object.");
  }

  const oauth: Record<string, OAuthDomain> = {};
  if (raw.oauth !== undefined) {
    if (!isPlainObject(raw.oauth)) {
      throw new Error("Auth store is corrupt: \"oauth\" must be an object.");
    }
    for (const key of Object.keys(raw.oauth)) {
      const domainName = assertSafeKey(key, "OAuth domain");
      const rawDomain = raw.oauth[key];
      if (!isPlainObject(rawDomain) || !Array.isArray(rawDomain.accounts)) {
        throw new Error(`Auth store is corrupt: invalid OAuth domain "${domainName}".`);
      }
      const accounts = rawDomain.accounts.map((item) => validateOAuthAccount(item));
      const domain: OAuthDomain = { accounts };
      if (rawDomain.defaultAccountId !== undefined) {
        if (typeof rawDomain.defaultAccountId !== "string") {
          throw new Error(`Auth store is corrupt: invalid defaultAccountId for "${domainName}".`);
        }
        domain.defaultAccountId = assertSafeKey(rawDomain.defaultAccountId, "defaultAccountId");
      }
      oauth[domainName] = domain;
    }
  }

  const apikeys: Record<string, KeyCredentialEntry> = {};
  if (raw.apikeys !== undefined) {
    if (!isPlainObject(raw.apikeys)) {
      throw new Error("Auth store is corrupt: \"apikeys\" must be an object.");
    }
    for (const key of Object.keys(raw.apikeys)) {
      const providerId = assertSafeKey(key, "provider id");
      const rawEntry = raw.apikeys[key];
      if (!isPlainObject(rawEntry) || rawEntry.type !== "key") {
        throw new Error(`Auth store is corrupt: invalid API key entry for "${providerId}".`);
      }
      if (typeof rawEntry.providerName !== "string" || rawEntry.providerName.trim().length === 0) {
        throw new Error(`Auth store is corrupt: invalid providerName for "${providerId}".`);
      }
      if (typeof rawEntry.key !== "string") {
        throw new Error(`Auth store is corrupt: invalid key field for "${providerId}".`);
      }
      const primaryKey = validateSingleApiKey(rawEntry.key);
      let validatedKeys: string[] | undefined;
      if (rawEntry.keys !== undefined) {
        if (!Array.isArray(rawEntry.keys) || rawEntry.keys.some((k) => typeof k !== "string")) {
          throw new Error(`Auth store is corrupt: invalid keys pool for "${providerId}".`);
        }
        validatedKeys = rawEntry.keys.map((k) => validateSingleApiKey(k));
      }
      const entry: KeyCredentialEntry = {
        type: "key",
        providerName: rawEntry.providerName,
        key: primaryKey,
        ...(validatedKeys !== undefined ? { keys: validatedKeys } : {}),
      };
      if (rawEntry.providerType !== undefined) {
        if (typeof rawEntry.providerType !== "string") {
          throw new Error(`Auth store is corrupt: invalid providerType for "${providerId}".`);
        }
        entry.providerType = rawEntry.providerType;
      }
      apikeys[providerId] = entry;
    }
  }

  return { oauth, apikeys };
}

function cursorKey(env: NodeJS.ProcessEnv, providerId: string): string {
  return `${authFilePath(env)}\0${providerId}`;
}

export function verifyAuthStoreIntegrity(env: NodeJS.ProcessEnv = process.env): void {
  const filePath = authFilePath(env);
  let raw: unknown;
  try {
    raw = readJsonSafe(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Auth store integrity check failed for "${filePath}": ${message}`);
  }
  if (raw === undefined) {
    return;
  }
  parseAuthStore(raw);
}

export function loadAuth(env: NodeJS.ProcessEnv = process.env): AuthStoreData {
  const filePath = authFilePath(env);
  const raw = readJsonSafe(filePath);
  if (raw === undefined) {
    return { oauth: {}, apikeys: {} };
  }
  return parseAuthStore(raw);
}

function saveAuth(data: AuthStoreData, env: NodeJS.ProcessEnv): void {
  writeJsonAtomic(authFilePath(env), data);
}

export function setApiKey(
  providerId: string,
  rawKey: string,
  env: NodeJS.ProcessEnv = process.env,
  meta?: { providerName?: string; providerType?: string },
): void {
  const safeId = assertSafeKey(providerId, "provider id");
  const keys = parseApiKeyPool(rawKey);
  const data = loadAuth(env);

  const entry: KeyCredentialEntry = {
    type: "key",
    providerName: meta?.providerName ?? safeId,
    key: keys[0]!,
    keys,
    ...(meta?.providerType !== undefined ? { providerType: meta.providerType } : {}),
  };

  data.apikeys[safeId] = entry;
  saveAuth(data, env);
  ROUND_ROBIN_CURSORS.delete(cursorKey(env, safeId));
}

export function getApiKeys(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const safeId = assertSafeKey(providerId, "provider id");
  const data = loadAuth(env);
  if (!Object.hasOwn(data.apikeys, safeId)) {
    return [];
  }
  const entry = data.apikeys[safeId];
  if (!entry) {
    return [];
  }
  const source = entry.keys && entry.keys.length > 0 ? entry.keys : [entry.key];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const key of source) {
    const validated = validateSingleApiKey(key);
    if (!seen.has(validated)) {
      seen.add(validated);
      result.push(validated);
    }
  }
  return result;
}

export function getApiKey(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const safeId = assertSafeKey(providerId, "provider id");
  const keys = getApiKeys(safeId, env);
  if (keys.length === 0) {
    return undefined;
  }
  const cKey = cursorKey(env, safeId);
  const current = ROUND_ROBIN_CURSORS.get(cKey) ?? 0;
  const selected = keys[current % keys.length];
  ROUND_ROBIN_CURSORS.set(cKey, (current + 1) % keys.length);
  return selected;
}

export function removeApiKey(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const safeId = assertSafeKey(providerId, "provider id");
  const data = loadAuth(env);
  if (!Object.hasOwn(data.apikeys, safeId)) {
    return false;
  }
  delete data.apikeys[safeId];
  saveAuth(data, env);
  ROUND_ROBIN_CURSORS.delete(cursorKey(env, safeId));
  return true;
}

export function getOAuthDomain(
  domain: string,
  env: NodeJS.ProcessEnv = process.env,
): OAuthDomain {
  const safeDomain = assertSafeKey(domain, "OAuth domain");
  const data = loadAuth(env);
  if (!Object.hasOwn(data.oauth, safeDomain)) {
    return { accounts: [] };
  }
  const entry = data.oauth[safeDomain];
  if (!entry) {
    return { accounts: [] };
  }
  return {
    ...(entry.defaultAccountId !== undefined ? { defaultAccountId: entry.defaultAccountId } : {}),
    accounts: entry.accounts.map((account) => ({
      ...account,
      credential: { ...account.credential },
    })),
  };
}

export function getOAuthAccount(
  domain: string,
  accountId?: string,
  env: NodeJS.ProcessEnv = process.env,
): OAuthAccount | undefined {
  const entry = getOAuthDomain(domain, env);
  if (entry.accounts.length === 0) {
    return undefined;
  }
  if (accountId !== undefined) {
    const safeAccountId = assertSafeKey(accountId, "OAuth account id");
    return entry.accounts.find((account) => account.id === safeAccountId);
  }
  if (entry.defaultAccountId !== undefined) {
    const preferred = entry.accounts.find((account) => account.id === entry.defaultAccountId);
    if (preferred) {
      return preferred;
    }
  }
  return entry.accounts[0];
}

export function setOAuthAccount(
  domain: string,
  account: OAuthAccount,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const safeDomain = assertSafeKey(domain, "OAuth domain");
  const validatedAccount = validateOAuthAccount(account);
  const data = loadAuth(env);

  const existing: OAuthDomain = Object.hasOwn(data.oauth, safeDomain) && data.oauth[safeDomain]
    ? data.oauth[safeDomain]!
    : { accounts: [] };

  const index = existing.accounts.findIndex((item) => item.id === validatedAccount.id);
  if (index >= 0) {
    existing.accounts[index] = validatedAccount;
  } else {
    existing.accounts.push(validatedAccount);
  }
  if (existing.defaultAccountId === undefined) {
    existing.defaultAccountId = validatedAccount.id;
  }

  data.oauth[safeDomain] = existing;
  saveAuth(data, env);
}

export function setDefaultOAuthAccount(
  domain: string,
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const safeDomain = assertSafeKey(domain, "OAuth domain");
  const safeAccountId = assertSafeKey(accountId, "OAuth account id");
  const data = loadAuth(env);
  if (!Object.hasOwn(data.oauth, safeDomain) || !data.oauth[safeDomain]) {
    return false;
  }
  const entry = data.oauth[safeDomain]!;
  if (!entry.accounts.some((account) => account.id === safeAccountId)) {
    return false;
  }
  entry.defaultAccountId = safeAccountId;
  saveAuth(data, env);
  return true;
}

export function updateOAuthCredential(
  domain: string,
  accountId: string,
  credential: OAuthCredential,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const safeDomain = assertSafeKey(domain, "OAuth domain");
  const safeAccountId = assertSafeKey(accountId, "OAuth account id");
  const validatedCredential = validateOAuthCredential(credential);
  const data = loadAuth(env);
  if (!Object.hasOwn(data.oauth, safeDomain) || !data.oauth[safeDomain]) {
    return false;
  }
  const entry = data.oauth[safeDomain]!;
  const account = entry.accounts.find((item) => item.id === safeAccountId);
  if (!account) {
    return false;
  }
  account.credential = validatedCredential;
  saveAuth(data, env);
  return true;
}

export function removeOAuthAccount(
  domain: string,
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const safeDomain = assertSafeKey(domain, "OAuth domain");
  const safeAccountId = assertSafeKey(accountId, "OAuth account id");
  const data = loadAuth(env);
  if (!Object.hasOwn(data.oauth, safeDomain) || !data.oauth[safeDomain]) {
    return false;
  }
  const entry = data.oauth[safeDomain]!;
  const nextAccounts = entry.accounts.filter((item) => item.id !== safeAccountId);
  if (nextAccounts.length === entry.accounts.length) {
    return false;
  }
  if (nextAccounts.length === 0) {
    delete data.oauth[safeDomain];
  } else {
    entry.accounts = nextAccounts;
    if (entry.defaultAccountId === safeAccountId) {
      entry.defaultAccountId = nextAccounts[0]!.id;
    }
  }
  saveAuth(data, env);
  return true;
}
