import { describe, expect, it } from "bun:test";
import stringWidth from "string-width";
import {
  MARKDOWN_LIMITS,
  TRANSCRIPT_LIMITS,
  appendAssistantDelta,
  appendReasoningDelta,
  applyToolCall,
  applyToolResult,
  cleanTerminalText,
  contextMeter,
  cookedFooter,
  createTranscriptRenderer,
  edit,
  editorLines,
  editorViewport,
  eventsToItems,
  filterItems,
  finishPendingTools,
  finishRun,
  formatCookedDuration,
  formatDoneTime,
  formatMeterCount,
  graphemes,
  helpText,
  hintLine,
  INPUT_LIMIT,
  markdownToAnsi,
  matchShortcut,
  modelIdFromSelector,
  modelItems,
  nextModel,
  nextId,
  outputMeter,
  parseTuiInput,
  transcriptGroups,
  transcriptLines,
  transcriptViewport,
  usageMeter,
  type ReplItem,
} from "../index.ts";

const tool = (id: number, name: string, overrides: Partial<ReplItem> = {}): ReplItem => ({
  id,
  kind: "tool",
  toolName: name,
  arguments: { path: `file-${id}.ts` },
  text: "result",
  ...overrides,
});
const textOf = (lines: ReturnType<typeof transcriptLines>): string =>
  cleanTerminalText(lines.map((line) => line.text).join("\n"));

describe("markdown renderer", () => {
  it("emphasizes headings and inline spans", () => {
    const out = markdownToAnsi("# Title\n\nplain **bold** and *italic* and `code`");
    expect(out).toContain("\u001b[1m\u001b[4mTitle\u001b[24m\u001b[22m");
    expect(out).toContain("\u001b[1mbold\u001b[22m");
    expect(out).toContain("\u001b[3mitalic\u001b[23m");
    expect(out).toContain("\u001b[36mcode\u001b[39m");
    expect(out).toContain("plain ");
  });

  it("renders code fences with a gutter and preserves inner lines", () => {
    const out = markdownToAnsi("```ts\nconst a = 1;\nconst b = 2;\n```");
    expect(out).toBe(
      "\u001b[2m│ \u001b[22m\u001b[36mconst a = 1;\u001b[39m\n\u001b[2m│ \u001b[22m\u001b[36mconst b = 2;\u001b[39m",
    );
  });

  it("renders lists and blockquotes", () => {
    const out = markdownToAnsi("- one\n- two\n\n> quoted");
    expect(out).toContain("\u001b[36m• \u001b[39mone");
    expect(out).toContain("\u001b[36m• \u001b[39mtwo");
    expect(out).toContain("\u001b[2m│ \u001b[22m\u001b[2mquoted\u001b[22m");
  });

  it("leaves plain text unchanged", () => {
    expect(markdownToAnsi("just a sentence")).toBe("just a sentence");
  });

  it("removes untrusted terminal commands while retaining generated emphasis", () => {
    const output = markdownToAnsi("\x1b[2J# Safe\n\n\x1b]52;c;payload\x07**bold**\x07");
    expect(output).not.toContain("\x1b[2J");
    expect(output).not.toContain("payload");
    expect(output).not.toContain("\x07");
    expect(output).toContain("\x1b[1mbold\u001b[22m");
  });

  it("renders nested links, task lists and table contents", () => {
    const output = markdownToAnsi(
      "[**label**](https://example.com)\n\n- [x] finished\n- [ ] pending\n\n| A | B |\n|---|---|\n| one | two |",
    );
    expect(output).toContain("\u001b[1mlabel");
    expect(output).toContain("https://example.com");
    expect(output).toContain("[x] ");
    expect(output).toContain("[ ] ");
    expect(output).toContain("one | two");
  });

  it("wraps styled CJK output by terminal cells and preserves failed status", () => {
    const rows = transcriptLines(
      [{ id: 1, kind: "assistant", text: "**中文中文中文中文**", failed: true }],
      6,
      false,
      false,
    );
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((row) => stringWidth(row.text) <= 6 && row.failed === true)).toBe(true);
    expect(rows.map((row) => row.text).join("\n")).toContain("\x1b[1m");
  });

  it("bounds excessive input and handles deep block nesting", () => {
    expect(markdownToAnsi("x".repeat(MARKDOWN_LIMITS.characters + 1))).toContain(
      "[Markdown display truncated]",
    );
    expect(markdownToAnsi("> ".repeat(100) + "deep")).toContain("deep");
  });
});

describe("compact transcript projection", () => {
  it("groups every tool in a user turn while preserving prose and original expanded order", () => {
    const items: ReplItem[] = [
      { id: 0, kind: "user", text: "fix it" },
      tool(1, "file_read"),
      { id: 4, kind: "assistant", text: "Next I will edit.", hasToolCalls: true },
      tool(2, "file_write"),
      tool(3, "shell_exec"),
      { id: 5, kind: "assistant", text: "Final answer" },
    ];
    expect(transcriptGroups(items)[0]!.tools.map((item) => item.id)).toEqual([1, 2, 3]);
    const compact = textOf(transcriptLines(items, 80, false, false));
    expect(compact).toContain("Turn tools · 3 calls · read 1 · write 1 · commands 1");
    expect(compact).toContain("Next I will edit.");
    expect(compact).toContain("Final answer");
    expect(compact).not.toContain("result");
    const expanded = textOf(transcriptLines(items, 80, false, true));
    for (const id of [1, 2, 3]) expect(expanded).toContain(`file-${id}.ts`);
    expect(expanded.match(/Output:/g)).toHaveLength(3);
    expect(items.filter((item) => item.kind === "tool").every((item) => item.text === "result")).toBe(
      true,
    );
    expect(expanded.indexOf("file-1.ts")).toBeLessThan(expanded.indexOf("Next I will edit."));
    expect(expanded.indexOf("Next I will edit.")).toBeLessThan(expanded.indexOf("file-2.ts"));
  });

  it("keeps failed and unknown turns open and never merges across a new user input", () => {
    const items: ReplItem[] = [
      tool(1, "file_read"),
      tool(2, "file_grep", { failed: true, text: "denied" }),
      tool(3, "file_read", { incomplete: true }),
      tool(4, "file_write"),
      tool(5, "shell_exec"),
      { id: 6, kind: "assistant", text: "answer" },
      tool(7, "file_read"),
    ];
    expect(transcriptGroups(items)[0]!.foldable).toBe(false);
    expect(transcriptGroups([...items, { id: 8, kind: "user", text: "next" }, tool(9, "file_write")])).toHaveLength(2);
    const text = textOf(transcriptLines(items, 80, false, false));
    expect(text).toContain("Failed");
    expect(text).toContain("denied");
    expect(text).toContain("Outcome unknown");
  });

  it("keeps a live turn open between tools and its next model step", () => {
    const items = [tool(1, "file_read"), tool(2, "file_grep", { running: true, text: "" })];
    expect(textOf(transcriptLines(items, 80, false, false))).toContain("Running");
    expect(
      transcriptGroups(
        items.map((item) => ({ ...item, running: false })),
        { busy: true },
      )[0]!.running,
    ).toBe(true);
  });

  it("keeps cancelled turns open after a final answer and preserves the turn anchor on expansion", () => {
    const items: ReplItem[] = [
      { id: 1, kind: "user", text: "work", runStatus: "cancelled" },
      tool(2, "file_write"),
      { id: 3, kind: "assistant", text: "answer" },
    ];
    expect(transcriptGroups(items)[0]!.foldable).toBe(false);
    expect(textOf(transcriptLines(items, 80, false, false))).toContain("file-2.ts");
    items[0] = { ...items[0]!, runStatus: "completed" };
    const compact = transcriptLines(items, 80, false, false);
    const expanded = transcriptLines(items, 80, false, true);
    const anchor = compact.find((line) => line.text.includes("Turn tools"))!;
    expect(
      expanded.filter((line) => line.itemId === anchor.itemId && line.position === anchor.position),
    ).toHaveLength(1);
    expect(compact.some((line) => line.text.includes("file-2.ts"))).toBe(false);
  });

  it("bounds expanded output without losing the stored result and sanitizes control sequences", () => {
    const item = tool(1, "custom", {
      text: "x".repeat(TRANSCRIPT_LIMITS.toolPreview + 100) + "\x1b]52;c;payload\x07",
    });
    const text = textOf(transcriptLines([item], 80, false, true));
    expect(text).toContain("Display preview truncated");
    expect(text).not.toContain("\x1b");
    expect(item.text.length).toBeGreaterThan(TRANSCRIPT_LIMITS.toolPreview);
  });

  it("summarizes local shell results and failed tool output", () => {
    const shell = tool(1, "shell", {
      arguments: { command: "git status" },
      text: JSON.stringify({
        exitCode: 0,
        stdout: "clean",
        stderr: "",
        timedOut: false,
        cancelled: false,
        truncated: false,
      }),
    });
    const compact = textOf(transcriptLines([shell], 80, false, false));
    expect(compact).toContain("shell (git status)");
    expect(compact).toContain("Exit 0");
    const expanded = textOf(transcriptLines([shell], 80, false, true));
    expect(expanded).toContain("clean");
  });

  it("fits CJK, styled Markdown, and user prefixes in narrow physical rows", () => {
    const items: ReplItem[] = [
      { id: 1, kind: "user", text: "中文 👩‍💻 ".repeat(8) },
      { id: 2, kind: "assistant", text: "**中文** ".repeat(12) },
      tool(3, "file_read"),
    ];
    for (const width of [12, 40, 80]) {
      for (const line of transcriptLines(items, width, false, true)) {
        expect(stringWidth(line.text)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("reuses completed block layouts across snapshots and invalidates on content and width changes", () => {
    const render = createTranscriptRenderer();
    const first: ReplItem = { id: 1, kind: "assistant", text: "stable answer" };
    const initial = render([first], 80, false, false)[0];
    const snapshot = render(
      [{ ...first }, { id: 2, kind: "assistant", text: "stream" }],
      80,
      false,
      false,
    );
    expect(snapshot[0]).toBe(initial);
    expect(render([{ ...first, text: "changed" }], 80, false, false)[0]).not.toBe(initial);
    expect(render([first], 40, false, false)[0]).not.toBe(initial);
  });
});

describe("anchored transcript history", () => {
  const message = (count: number): ReplItem => ({
    id: 1,
    kind: "assistant",
    text: Array.from({ length: count }, (_, index) => `line-${index}`).join("\n"),
  });

  it("pins the same historical rows during stream growth and returns to the latest on demand", () => {
    const before = transcriptViewport(
      transcriptLines([message(30)], 80, false, false),
      6,
      80,
      10,
      "main",
    );
    const after = transcriptViewport(
      transcriptLines([message(40)], 80, false, false),
      6,
      80,
      before.offset,
      "main",
      before,
    );
    expect(after.page.map((line) => line.text)).toEqual(before.page.map((line) => line.text));
    expect(after.pending).toBe(true);
    expect(after.offset).toBe(before.offset + 10);
    const latest = transcriptViewport(
      transcriptLines([message(40)], 80, false, false),
      6,
      80,
      0,
      "main",
      after,
    );
    expect(latest.offset).toBe(0);
    expect(latest.pending).toBe(false);
    expect(latest.page.at(-1)?.text).toContain("line-39");
  });

  it("preserves a message anchor on resize and keeps task views separate", () => {
    const items: ReplItem[] = Array.from({ length: 8 }, (_, id) => ({
      id,
      kind: "assistant",
      text: `message-${id} ${"word ".repeat(30)}`,
    }));
    const before = transcriptViewport(transcriptLines(items, 80, false, false), 8, 80, 6, "main");
    const resized = transcriptViewport(
      transcriptLines(items, 40, false, false),
      8,
      40,
      before.offset,
      "main",
      before,
    );
    expect(resized.anchor?.itemId).toBe(before.anchor?.itemId);
    expect(resized.pending).toBe(false);
    const task = transcriptViewport(
      transcriptLines([{ id: 1, kind: "assistant", text: "child" }], 40, false, false),
      8,
      40,
      0,
      "child",
      resized,
    );
    expect(textOf([...task.page])).toContain("child");
    expect(task.offset).toBe(0);
  });

  it("keeps tool output anchors distinct from heading and input sections", () => {
    const items = [
      tool(1, "shell_exec", {
        text: Array.from({ length: 30 }, (_, index) => `output-${index}`).join("\n"),
      }),
    ];
    const before = transcriptViewport(transcriptLines(items, 80, false, true), 6, 80, 10, "main");
    const after = transcriptViewport(
      transcriptLines(items, 80, false, true),
      6,
      80,
      before.offset,
      "main",
      before,
    );
    expect(after.page.map((line) => line.text)).toEqual(before.page.map((line) => line.text));
    expect(textOf([...after.page])).toContain("output-");
  });

  it("keeps the top row stable when status chrome changes height and the page includes separators", () => {
    const items: ReplItem[] = [
      { id: 1, kind: "assistant", text: "first\nsecond\nthird\nfourth" },
      { id: 2, kind: "user", text: "next" },
      { ...message(30), id: 3 },
    ];
    const lines = transcriptLines(items, 80, false, false);
    const before = transcriptViewport(lines, 5, 80, lines.length - 5, "main");
    const after = transcriptViewport(lines, 6, 80, before.offset, "main", before);
    expect(after.page[0]!.text).toBe(before.page[0]!.text);
    expect(after.page.length).toBe(before.page.length + 1);
  });

  it("retains the history anchor while a tall modal temporarily covers the transcript", () => {
    const lines = transcriptLines([message(40)], 80, false, false);
    const before = transcriptViewport(lines, 6, 80, 10, "main");
    const hidden = transcriptViewport(lines, 0, 80, before.offset, "main", before);
    const restored = transcriptViewport(lines, 6, 80, hidden.offset, "main", hidden);
    expect(restored.page.map((line) => line.text)).toEqual(before.page.map((line) => line.text));
  });
});

describe("transcript state reducers", () => {
  it("restores conversation rows without exposing system instructions", () => {
    const restored = eventsToItems([
      { seq: 1, timestamp: 1, type: "system", content: "secret prompt" },
      { seq: 2, timestamp: 2, type: "user", content: "hello" },
      { seq: 3, timestamp: 3, type: "assistant", content: "answer" },
    ] as never);
    expect(restored.items.map((item) => item.kind)).toEqual(["user", "assistant"]);
    expect(restored.items.map((item) => item.text)).toEqual(["hello", "answer"]);
    expect(restored.history).toEqual(["hello"]);
  });

  it("restores tool calls, pairs results, and marks missing results as outcome unknown", () => {
    const restored = eventsToItems([
      { seq: 1, timestamp: 1, type: "user", content: "read" },
      {
        seq: 2,
        timestamp: 2,
        type: "tool_call",
        toolCallId: "call-1",
        toolName: "file_read",
        arguments: JSON.stringify({ path: "a.txt" }),
      },
      {
        seq: 3,
        timestamp: 3,
        type: "tool_result",
        toolCallId: "call-1",
        toolName: "file_read",
        content: "file body",
      },
      {
        seq: 4,
        timestamp: 4,
        type: "tool_call",
        toolCallId: "call-2",
        toolName: "file_grep",
        arguments: JSON.stringify({ pattern: "x" }),
      },
      { seq: 5, timestamp: 5, type: "assistant", content: "done" },
    ] as never);
    const tools = restored.items.filter((item) => item.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]!.text).toBe("file body");
    expect(tools[0]!.failed).toBeFalsy();
    expect(tools[1]!.incomplete).toBe(true);
    expect(tools[1]!.text).toBe("No recorded result.");
    expect(restored.items.map((item) => item.kind)).toEqual([
      "user",
      "tool",
      "tool",
      "assistant",
    ]);
  });

  it("streams deltas, pairs concurrent tool results in place, and finalizes a run", () => {
    let runStart = nextId();
    let items: ReplItem[] = [{ ...({} as ReplItem), id: nextId(), kind: "user", text: "go", runStart, runStatus: "running" }];
    items = appendReasoningDelta(items, "think ", runStart);
    items = appendReasoningDelta(items, "more", runStart);
    items = appendAssistantDelta(items, "Hello ", runStart);
    items = appendAssistantDelta(items, "world", runStart);
    items = applyToolCall(items, { id: "a", name: "file_read", arguments: '{"path":"a.ts"}' }, runStart);
    items = applyToolCall(items, { id: "b", name: "shell_exec", arguments: '{"command":["echo",1]}' }, runStart);
    items = applyToolResult(items, { toolCallId: "b", name: "shell_exec", ok: true, output: "1" }, runStart);
    items = applyToolResult(items, { toolCallId: "a", name: "file_read", ok: true, output: "body" }, runStart);
    const tools = items.filter((item) => item.kind === "tool");
    expect(tools.map((item) => item.toolCallId)).toEqual(["a", "b"]);
    expect(tools.every((item) => item.running === false)).toBe(true);
    expect(tools[0]!.text).toBe("body");
    expect(items.find((item) => item.kind === "thinking")!.text).toBe("think more");
    expect(items.find((item) => item.kind === "assistant")!.text).toBe("Hello world");
    const finished = finishRun(items, runStart, "completed", {
      content: "Final answer",
      reasoning: "think more",
    });
    expect(finished.find((item) => item.kind === "assistant" && !item.hasToolCalls)!.text).toBe("Final answer");
    expect(finished.every((item) => item.runStatus === "completed")).toBe(true);
    expect(finished.some((item) => item.streaming === true)).toBe(false);
  });

  it("marks an unmatched tool result and pending calls at the end of a run", () => {
    let items: ReplItem[] = [];
    const runStart = nextId();
    items = applyToolCall(items, { id: "pending", name: "shell_exec", arguments: {} }, runStart);
    items = applyToolResult(items, { toolCallId: "other", name: "file_read", ok: false, error: "boom" }, runStart);
    const finished = finishRun(items, runStart, "cancelled");
    const tools = finished.filter((item) => item.kind === "tool");
    expect(tools.find((item) => item.toolCallId === "pending")!.incomplete).toBe(true);
    expect(tools.find((item) => item.toolCallId === "other")!.unmatched).toBe(true);
    expect(tools.find((item) => item.toolCallId === "other")!.failed).toBe(true);
    expect(finishPendingTools(finished).every((item) => item.running !== true)).toBe(true);
  });
});

describe("command parsing and help", () => {
  it("routes leading bang commands without changing interior exclamation marks", () => {
    expect(parseTuiInput("!git log --grep=!fix")).toEqual({ kind: "shell", value: "git log --grep=!fix" });
    expect(parseTuiInput("hello ! world")).toEqual({ kind: "prompt", value: "hello ! world" });
    expect(parseTuiInput("!")).toEqual({ kind: "shell", value: "" });
  });

  it("treats plain text as a prompt and parses slash commands", () => {
    expect(parseTuiInput("fix the tests")).toEqual({ kind: "prompt", value: "fix the tests" });
    expect(parseTuiInput("/")).toEqual({ kind: "prompt", value: "/" });
    expect(parseTuiInput("/model")).toEqual({ kind: "command", name: "model", arg: "" });
    expect(parseTuiInput("/connect deepseek")).toEqual({
      kind: "command",
      name: "connect",
      arg: "deepseek",
    });
    expect(parseTuiInput("/unknown thing")).toEqual({ kind: "unknown", name: "unknown" });
  });

  it("lists grouped help from the same registry used for completion", () => {
    const help = helpText();
    expect(help).toContain("Session:");
    expect(help).toContain("/resume");
    expect(help).toContain("!<command>");
    expect(helpText("resume")).toContain("/resume");
    expect(helpText("nope")).toContain("Unknown command");
  });
});

describe("editor and interaction utilities", () => {
  it("edits grapheme clusters without splitting emoji or accented text", () => {
    const state = edit({ text: "", cursor: 0 }, { type: "insert", text: "A👩‍💻é中" });
    expect(state.cursor).toBe(4);
    expect(edit(state, { type: "backspace" }).text).toBe("A👩‍💻é");
    expect(edit({ ...state, cursor: 1 }, { type: "delete" }).text).toBe("Aé中");
    expect(graphemes("👩‍💻")).toHaveLength(1);
  });

  it("bounds pasted input and rejects terminal control sequences", () => {
    expect(cleanTerminalText("\x1b]52;c;c2VjcmV0\x07ok\x1b[2J\r\nnext")).toBe("ok\nnext");
    const state = edit({ text: "", cursor: 0 }, { type: "insert", text: "a".repeat(INPUT_LIMIT - 1) + "😀" });
    expect(state.text.length).toBe(INPUT_LIMIT - 1);
    expect(edit(state, { type: "insert", text: "b" }).text.length).toBe(INPUT_LIMIT);
  });

  it("applies line editing to the current line only", () => {
    const state = { text: "first\nsecond last", cursor: 12 };
    expect(edit(state, { type: "home" }).cursor).toBe(6);
    expect(edit(state, { type: "end" }).cursor).toBe(17);
    expect(edit(state, { type: "killStart" }).text).toBe("first\n last");
    expect(edit({ text: "one two", cursor: 7 }, { type: "killWord" }).text).toBe("one ");
    expect(edit({ text: "a\nb", cursor: 0 }, { type: "home" }).cursor).toBe(0);
    expect(edit({ text: "abc\nx\nlast", cursor: 8 }, { type: "up" }).cursor).toBe(5);
    expect(edit({ text: "abc\nx\nlast", cursor: 1 }, { type: "down" }).cursor).toBe(5);
  });

  it("keeps a long pasted draft within the viewport and places a CJK cursor by cell width", () => {
    const text = "中".repeat(300);
    const lines = editorLines({ text, cursor: 300 }, 20, 5);
    expect(lines).toHaveLength(5);
    expect(lines.at(-1)?.cursor).toBe(" ");
    expect(lines[0]!.before).toHaveLength(10);
    expect(editorLines({ text: "a\nb", cursor: 1 }, 20, 5)[0]!.cursor).toBe(" ");
  });

  it("reports hidden editor rows without discarding the complete draft", () => {
    const text = Array.from({ length: 20 }, (_, index) => `draft-${index}`).join("\n");
    const view = editorViewport({ text, cursor: text.length }, 40, 3);
    expect(view.lines).toHaveLength(3);
    expect(view.above).toBeGreaterThan(0);
    expect(view.below).toBe(0);
    const top = editorViewport({ text, cursor: 0 }, 40, 3);
    expect(top.above).toBe(0);
    expect(top.below).toBeGreaterThan(0);
  });

  it("groups models without confusing duplicate names or slash-containing ids", () => {
    const items = modelItems(
      [
        { name: "Z gateway", type: "openai", models: [{ name: "Same", id: "org/model" }] },
        { name: "Anthropic", type: "anthropic", models: [{ name: "Same", id: "claude" }] },
      ],
      "Z gateway/org/model",
    );
    expect(items.map((item) => item.group)).toEqual(["Anthropic", "Z gateway"]);
    expect(filterItems(items, "gateway org/model")[0]?.current).toBe(true);
    expect(filterItems(items, "unknown")).toHaveLength(0);
    expect(nextModel(items, items[1]!.value, 1)).toBe(items[0]!.value);
    expect(nextModel([], "", -1)).toBeUndefined();
  });

  it("resolves Pi-aligned shortcuts with portable reverse cycling and no plain-letter collisions", () => {
    const keys = { ctrl: false, meta: false, shift: false, tab: false, pageUp: false, pageDown: false };
    expect(matchShortcut("p", { ...keys, ctrl: true })).toBe("nextModel");
    expect(matchShortcut("p", { ...keys, meta: true })).toBe("previousModel");
    expect(matchShortcut("", { ...keys, tab: true, shift: true })).toBe("mode");
    expect(matchShortcut("o", { ...keys, ctrl: true })).toBe("tools");
    expect(matchShortcut("t", { ...keys, ctrl: true })).toBe("thinking");
    expect(matchShortcut("l", keys)).toBeUndefined();
    expect(matchShortcut("", { ...keys, pageUp: true })).toBe("pageUp");
  });

  it("fits whole shortcut hints and rejects terminal-control injection", () => {
    expect(hintLine(["Enter send", "Alt+Enter newline", "Esc close"], 22)).toBe("Enter send · Esc close");
    expect(hintLine(["\x1b[2JEnter send"], 12)).toBe("Enter send");
    expect(hintLine(["Enter send"], 2)).toBe("");
  });

  it("formats the cooked completion footer with duration, model id and clock time", () => {
    expect(formatCookedDuration(0)).toBe("0s");
    expect(formatCookedDuration(59_000)).toBe("59s");
    expect(formatCookedDuration(65_000)).toBe("1m 5s");
    expect(formatCookedDuration(120_000)).toBe("2m");
    expect(formatCookedDuration(3_900_000)).toBe("1h 5m");
    expect(formatDoneTime(new Date(2026, 0, 1, 13, 23))).toBe("13:23");
    expect(formatDoneTime(new Date(2026, 0, 1, 0, 5))).toBe("00:05");
    expect(modelIdFromSelector("llamacpp/qwen4-35b-a3b")).toBe("qwen4-35b-a3b");
    expect(modelIdFromSelector(undefined)).toBe("(unknown model)");
    expect(
      cookedFooter("qwen4-35b-a3b", "agent", 59_000, new Date(2026, 0, 1, 13, 23)),
    ).toBe("✻ Cooked for 59s · qwen4-35b-a3b · agent · done 13:23");
  });

  it("formats footer usage meters without inventing values", () => {
    expect(formatMeterCount(999)).toBe("999");
    expect(formatMeterCount(1_234)).toBe("1.2K");
    expect(formatMeterCount(123_456)).toBe("123K");
    expect(formatMeterCount(1_000_000)).toBe("1M");
    expect(contextMeter({ used: 123_456, limit: 1_000_000 })).toBe("~123K/1M 12.3%");
    expect(contextMeter({ used: 500, limit: 1_000_000 })).toBe("~500/1M <0.1%");
    expect(contextMeter({ used: 100, limit: 0 })).toBeUndefined();
    expect(outputMeter(12.4)).toBe("↑ 12 t/s");
    expect(usageMeter({ used: 123_456, limit: 1_000_000 }, 12.4)).toBe("~123K/1M 12.3% ↑ 12 t/s");
    expect(usageMeter(null, null)).toBeUndefined();
  });
});

