/**
 * Clipboard copy helper using OSC52 (SSH/tmux friendly) with a native fallback.
 */
import { spawn } from "node:child_process";

function writeOsc52(text: string): void {
  if (!process.stdout.isTTY) {
    return;
  }
  const sequence = `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
  const passthrough = `\x1bPtmux;\x1b${sequence}\x1b\\`;
  const payload = process.env.TMUX
    ? `${sequence}${passthrough}`
    : process.env.STY
      ? passthrough
      : sequence;
  process.stdout.write(payload);
}

function nativeCopy(text: string): void {
  const pipe = (command: string, args: readonly string[]): void => {
    try {
      const child = spawn(command, args, {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
      child.on("error", () => {
        // OSC52 already emitted; native copy is best-effort.
      });
      child.stdin?.end(text);
    } catch {
      // Ignore missing clipboard binaries.
    }
  };

  if (process.platform === "win32") {
    pipe("clip", []);
  } else if (process.platform === "darwin") {
    pipe("pbcopy", []);
  } else if (process.env.WAYLAND_DISPLAY) {
    pipe("wl-copy", []);
  } else {
    pipe("xclip", ["-selection", "clipboard"]);
  }
}

/**
 * Copy text to the system clipboard via OSC52 and native clipboard utility.
 */
export function copyToClipboard(text: string): void {
  writeOsc52(text);
  nativeCopy(text);
}
