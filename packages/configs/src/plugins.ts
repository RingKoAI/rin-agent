export const PLUGIN_MANIFEST_FILE = "plugin.json";
export const PLUGIN_ALT_MANIFEST_DIR = ".rin-plugin";
export const MAX_PLUGIN_MANIFEST_BYTES = 256 * 1024;
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const NPM_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface PluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly entry?: string;
  readonly skillsDir?: string;
  readonly commandsDir?: string;
  readonly enabledByDefault?: boolean;
}

export interface PluginConfigEntry {
  readonly id: string;
  readonly enabled?: boolean;
  readonly path?: string;
  readonly package?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_PATTERN.test(id);
}

export function isValidNpmPackageName(name: string): boolean {
  return name.length > 0 && name.length <= 214 && NPM_PACKAGE_NAME_PATTERN.test(name);
}

export function validatePluginRelativePath(raw: string, label: string): string {
  if (raw.includes("\0")) {
    throw new RangeError(`${label} must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`${label} must not be empty.`);
  }
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("~")) {
    throw new RangeError(`${label} must be a relative path inside the plugin directory.`);
  }
  const segments = normalized.split("/").filter((part) => part.length > 0 && part !== ".");
  if (segments.length === 0 || segments.some((part) => part === "..")) {
    throw new RangeError(`${label} must not traverse outside the plugin directory.`);
  }
  return segments.join("/");
}

export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!isPlainObject(raw)) {
    throw new Error("Plugin manifest must be a JSON object.");
  }
  if (typeof raw.id !== "string" || !isValidPluginId(raw.id.trim())) {
    throw new RangeError(
      `Invalid plugin id "${String(raw.id ?? "")}". Expected lowercase alphanumeric id matching ${PLUGIN_ID_PATTERN.source}.`,
    );
  }
  const id = raw.id.trim();
  const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;
  if (typeof raw.version !== "string" || raw.version.trim().length === 0) {
    throw new RangeError(`Plugin "${id}" manifest must specify a non-empty "version".`);
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new TypeError(`Plugin "${id}" manifest "description" must be a string.`);
  }
  if (raw.entry !== undefined && typeof raw.entry !== "string") {
    throw new TypeError(`Plugin "${id}" manifest "entry" must be a string.`);
  }
  if (raw.skillsDir !== undefined && typeof raw.skillsDir !== "string") {
    throw new TypeError(`Plugin "${id}" manifest "skillsDir" must be a string.`);
  }
  if (raw.commandsDir !== undefined && typeof raw.commandsDir !== "string") {
    throw new TypeError(`Plugin "${id}" manifest "commandsDir" must be a string.`);
  }
  if (raw.enabledByDefault !== undefined && typeof raw.enabledByDefault !== "boolean") {
    throw new TypeError(`Plugin "${id}" manifest "enabledByDefault" must be a boolean.`);
  }

  return {
    id,
    name,
    version: raw.version.trim(),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.entry !== undefined ? { entry: validatePluginRelativePath(raw.entry, `Plugin "${id}" entry`) } : {}),
    ...(raw.skillsDir !== undefined
      ? { skillsDir: validatePluginRelativePath(raw.skillsDir, `Plugin "${id}" skillsDir`) }
      : {}),
    ...(raw.commandsDir !== undefined
      ? { commandsDir: validatePluginRelativePath(raw.commandsDir, `Plugin "${id}" commandsDir`) }
      : {}),
    ...(raw.enabledByDefault !== undefined ? { enabledByDefault: raw.enabledByDefault } : {}),
  };
}

function sanitizeSettings(raw: unknown, id: string): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new TypeError(`Plugin "${id}" config "settings" must be a JSON object.`);
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new RangeError(`Plugin "${id}" settings contains forbidden key "${key}".`);
    }
    clean[key] = raw[key];
  }
  return clean;
}

export function validatePluginConfigs(raw: unknown): PluginConfigEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error('Config file is corrupt: "plugins" must be an array.');
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!isPlainObject(item) || typeof item.id !== "string") {
      throw new Error('Config file is corrupt: each entry in "plugins" must be an object with a string "id".');
    }
    const id = item.id.trim();
    if (!isValidPluginId(id)) {
      throw new RangeError(`Invalid configured plugin id "${item.id}".`);
    }
    const lower = id.toLowerCase();
    if (seen.has(lower)) {
      throw new RangeError(`Duplicate plugin configuration for "${id}".`);
    }
    seen.add(lower);
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
      throw new TypeError(`Plugin "${id}" config "enabled" must be a boolean.`);
    }
    if (item.path !== undefined) {
      if (typeof item.path !== "string" || item.path.trim().length === 0 || item.path.includes("\0")) {
        throw new RangeError(`Plugin "${id}" config "path" must be a non-empty path without NUL bytes.`);
      }
    }
    if (item.package !== undefined) {
      if (typeof item.package !== "string" || !isValidNpmPackageName(item.package.trim())) {
        throw new RangeError(`Plugin "${id}" config "package" must be a valid npm package name.`);
      }
    }
    if (item.path !== undefined && item.package !== undefined) {
      throw new RangeError(`Plugin "${id}" config cannot specify both "path" and "package".`);
    }
    return {
      id,
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
      ...(item.path !== undefined ? { path: item.path.trim() } : {}),
      ...(item.package !== undefined ? { package: item.package.trim() } : {}),
      ...(item.settings !== undefined ? { settings: sanitizeSettings(item.settings, id) } : {}),
    };
  });
}
