/**
 * Safe external HTTPS browser launcher using argument arrays (never shell interpolation).
 */
import { spawn } from "node:child_process";

export interface OpenExternalUrlResult {
  readonly opened: boolean;
  readonly error?: string;
}

function hasUnsafeCharacters(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validate that a URL uses HTTPS without whitespace or control characters,
 * and open it in the default OS browser without invoking a shell.
 */
export function openExternalUrl(rawUrl: string): OpenExternalUrlResult {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || hasUnsafeCharacters(rawUrl)) {
    return { opened: false, error: "Refused to open URL containing invalid characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { opened: false, error: "Invalid authorization URL." };
  }

  if (parsed.protocol !== "https:") {
    return { opened: false, error: "Only https:// URLs may be opened automatically." };
  }

  try {
    const cmd =
      process.platform === "win32"
        ? "rundll32.exe"
        : process.platform === "darwin"
          ? "open"
          : "xdg-open";
    const args =
      process.platform === "win32"
        ? ["url.dll,FileProtocolHandler", parsed.href]
        : [parsed.href];
    const child = spawn(cmd, args, {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.on("error", () => {
      // Browser launch is best-effort; user can still copy the URL from AuthDialog.
    });
    child.unref();
    return { opened: true };
  } catch (error) {
    return {
      opened: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
