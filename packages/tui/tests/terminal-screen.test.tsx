import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { Terminal } from "@xterm/headless";
import { Box, Text, render } from "ink";
import { useState } from "react";
import { PromptInput, TUI_COMMANDS } from "../index.ts";

test("reports the input cursor inside the nested bottom composer, not at the terminal top", async () => {
  const screen = new Terminal({ cols: 80, rows: 24, convertEol: true, allowProposedApi: true });
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => input, ref: () => input, unref: () => input });
  Object.assign(output, { columns: 80, rows: 24, isTTY: true });
  output.on("data", (chunk: Buffer | string) => screen.write(chunk.toString()));
  const flush = (): Promise<void> => new Promise((done) => screen.write("", () => done()));

  function Harness() {
    const [editor, setEditor] = useState({ text: "", cursor: 0 });
    return (
      <Box flexDirection="column" width={80} height={24}>
        <Box flexGrow={1} flexShrink={1} minHeight={0}>
          <Text>CHAT</Text>
        </Box>
        <Box flexDirection="column" flexShrink={0}>
          <PromptInput
            running={false}
            editor={editor}
            onEdit={setEditor}
            history={[]}
            commands={TUI_COMMANDS}
            onSubmit={() => {}}
            onShortcut={() => {}}
            onInterrupt={() => {}}
            title="凛 Agent 重写与 TUI"
            tokens={698001}
          />
          <Text>status</Text>
        </Box>
      </Box>
    );
  }

  const app = render(<Harness />, {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  try {
    await Bun.sleep(120);
    await flush();
    input.write("ab");
    await Bun.sleep(120);
    await flush();
    const rows = Array.from(
      { length: screen.rows },
      (_, y) => screen.buffer.active.getLine(y)?.translateToString(true) ?? "",
    );
    const joined = rows.join("\n");
    expect(joined).toContain("698001 tokens");
    expect(joined).toContain("凛 Agent 重写与 TUI");
    expect(joined).toContain("❯");
    expect(joined).toContain("ab");
    expect(screen.buffer.active.cursorY).toBeGreaterThanOrEqual(18);
    expect(screen.buffer.active.cursorY).toBeLessThan(24);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    screen.dispose();
    input.destroy();
    output.destroy();
  }
});
