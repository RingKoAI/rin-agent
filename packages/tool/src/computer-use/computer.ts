import type { ToolDefinition, ToolResult } from "../registry.ts";

export interface ComputerAdapter {
  screenshot(signal?: AbortSignal): Promise<string>;
  click(x: number, y: number, signal?: AbortSignal): Promise<string>;
  typeText(text: string, signal?: AbortSignal): Promise<string>;
}

function assertCoordinate(value: unknown, axis: "x" | "y"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Coordinate "${axis}" must be a non-negative finite number.`);
  }
  return Math.round(value);
}

export function createComputerTools(adapter?: ComputerAdapter): ToolDefinition[] {
  const requireAdapter = (): ComputerAdapter => {
    if (!adapter) {
      throw new Error("No computer adapter is configured for computer-use tools.");
    }
    return adapter;
  };
  return [
    {
      name: "computer_screenshot",
      description: "Capture a screenshot through the configured computer adapter.",
      riskLevel: "read",
      inputSchema: { type: "object", properties: {} },
      async execute(_input, ctx): Promise<ToolResult> {
        const output = await requireAdapter().screenshot(ctx.signal);
        return { ok: true, output };
      },
    },
    {
      name: "computer_click",
      description: "Click at non-negative screen coordinates.",
      riskLevel: "execute",
      inputSchema: {
        type: "object",
        properties: { x: { type: "number" }, y: { type: "number" } },
        required: ["x", "y"],
      },
      async execute(input, ctx): Promise<ToolResult> {
        const x = assertCoordinate(input.x, "x");
        const y = assertCoordinate(input.y, "y");
        const output = await requireAdapter().click(x, y, ctx.signal);
        return { ok: true, output };
      },
    },
  ];
}
