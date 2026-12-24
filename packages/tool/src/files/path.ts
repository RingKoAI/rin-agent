import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function normalizeForPlatform(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function canonicalizeOrNearestParent(target: string): string {
  let current = resolve(target);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      current = parent;
    }
  }
}

/**
 * Resolve a candidate file path against the workspace root and enforce
 * component-aware containment (blocks NUL bytes, traversal, and symlink escape).
 */
export function resolveWorkspacePath(workspace: string, candidate: string): string {
  if (candidate.length === 0 || candidate.includes("\0")) {
    throw new RangeError("File path must be a non-empty string without NUL bytes.");
  }
  const base = canonicalizeOrNearestParent(workspace);
  const combined = isAbsolute(candidate) ? resolve(candidate) : resolve(base, candidate);
  const resolved = canonicalizeOrNearestParent(combined);
  const rel = relative(normalizeForPlatform(base), normalizeForPlatform(resolved));
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new RangeError(`Path "${candidate}" escapes the workspace root.`);
  }
  return resolved;
}
