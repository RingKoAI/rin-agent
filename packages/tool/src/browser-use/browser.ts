import type { ToolDefinition, ToolResult } from "../registry.ts";

const ALLOWED_BROWSER_PROTOCOLS = new Set(["http:", "https:"]);

export function validateBrowserUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (!ALLOWED_BROWSER_PROTOCOLS.has(parsed.protocol)) {
    throw new RangeError(
      `Unsupported browser URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  return parsed.toString();
}

export interface BrowserAdapter {
  navigate(url: string, signal?: AbortSignal): Promise<string>;
  snapshot(signal?: AbortSignal): Promise<string>;
  click(selector: string, signal?: AbortSignal): Promise<string>;
}

export function createBrowserTools(adapter?: BrowserAdapter): ToolDefinition[] {
  const requireAdapter = (): BrowserAdapter => {
    if (!adapter) {
      throw new Error("No browser adapter is configured for browser-use tools.");
    }
    return adapter;
  };
  return [
    {
      name: "browser_navigate",
      description: "Navigate the controlled browser to an http/https URL.",
      riskLevel: "execute",
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      async execute(input, ctx): Promise<ToolResult> {
        const url = validateBrowserUrl(String(input.url ?? ""));
        const output = await requireAdapter().navigate(url, ctx.signal);
        return { ok: true, output };
      },
    },
    {
      name: "browser_snapshot",
      description: "Capture a text snapshot of the current browser page.",
      riskLevel: "read",
      inputSchema: { type: "object", properties: {} },
      async execute(_input, ctx): Promise<ToolResult> {
        const output = await requireAdapter().snapshot(ctx.signal);
        return { ok: true, output };
      },
    },
  ];
}
