import type { ToolContext, ToolDefinition, ToolResult } from "../registry.ts";

export const AUTOPILOT_UNAVAILABLE_ASK_MESSAGE =
  "The user is not available to respond and will review your work later. Work autonomously and make good decisions.";

export interface AskQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface AskQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly detail?: string;
  readonly multiSelect?: boolean;
  readonly options?: readonly AskQuestionOption[];
}

export interface AskUserRequest {
  readonly questions: readonly AskQuestionItem[];
}

export interface AskAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface AskUserResponse {
  readonly answers: readonly AskAnswerItem[];
  readonly cancelled?: boolean;
}

export type AskUserHandler = (request: AskUserRequest) => Promise<AskUserResponse | null>;

export interface AskUserInput {
  readonly questions: readonly {
    readonly id?: string;
    readonly question: string;
    readonly header?: string;
    readonly detail?: string;
    readonly multiSelect?: boolean;
    readonly options?: readonly AskQuestionOption[];
  }[];
}

function normalizeQuestions(raw: unknown): AskQuestionItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const normalized: AskQuestionItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "object" || entry === null) {
      return undefined;
    }
    const record = entry as Record<string, unknown>;
    const question = typeof record["question"] === "string" ? record["question"].trim() : "";
    if (question.length === 0) {
      return undefined;
    }
    const rawId = typeof record["id"] === "string" ? record["id"].trim() : "";
    const id = rawId.length > 0 ? rawId : `q${i + 1}`;
    const header = typeof record["header"] === "string" && record["header"].trim().length > 0
      ? record["header"].trim()
      : undefined;
    const detail = typeof record["detail"] === "string" && record["detail"].trim().length > 0
      ? record["detail"].trim()
      : undefined;
    const multiSelect = typeof record["multiSelect"] === "boolean" ? record["multiSelect"] : undefined;

    let options: AskQuestionOption[] | undefined;
    if (Array.isArray(record["options"])) {
      const parsedOptions: AskQuestionOption[] = [];
      for (const opt of record["options"]) {
        if (typeof opt !== "object" || opt === null) continue;
        const optRec = opt as Record<string, unknown>;
        const label = typeof optRec["label"] === "string" ? optRec["label"].trim() : "";
        if (label.length === 0) continue;
        const description =
          typeof optRec["description"] === "string" && optRec["description"].trim().length > 0
            ? optRec["description"].trim()
            : undefined;
        parsedOptions.push({
          label,
          ...(description !== undefined ? { description } : {}),
        });
      }
      if (parsedOptions.length > 0) {
        options = parsedOptions;
      }
    }

    normalized.push({
      id,
      question,
      ...(header !== undefined ? { header } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      ...(options !== undefined ? { options } : {}),
    });
  }
  return normalized;
}

function formatAnswers(questions: readonly AskQuestionItem[], response: AskUserResponse): string {
  const byId = new Map(response.answers.map((ans) => [ans.id, ans]));
  const lines = questions.map((q) => {
    const ans = byId.get(q.id);
    if (!ans) {
      return `${q.id} (${q.question}): (no answer)`;
    }
    const parts: string[] = [];
    if (ans.selected.length > 0) {
      parts.push(ans.selected.join(", "));
    }
    if (ans.custom !== undefined && ans.custom.trim().length > 0) {
      parts.push(ans.custom.trim());
    }
    return `${q.id} (${q.question}): ${parts.length > 0 ? parts.join(" | ") : "(empty)"}`;
  });
  return lines.join("\n");
}

export const askUserTool: ToolDefinition<AskUserInput> = {
  name: "ask_user",
  description:
    "Ask the user one or more structured clarifying questions with optional choices. In autopilot or non-interactive mode, returns an automatic notice instructing the agent to proceed pragmatically.",
  riskLevel: "read",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["questions"],
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: ["question"],
          properties: {
            id: { type: "string" },
            question: { type: "string" },
            header: { type: "string" },
            detail: { type: "string" },
            multiSelect: { type: "boolean" },
            options: {
              type: "array",
              items: {
                type: "object",
                required: ["label"],
                properties: {
                  label: { type: "string" },
                  description: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  },
  async execute(input: AskUserInput, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal?.aborted) {
      return { ok: false, output: "", error: "Question was cancelled before execution." };
    }
    if (typeof input !== "object" || input === null) {
      return { ok: false, output: "", error: "Invalid ask_user input: expected an object." };
    }
    const questions = normalizeQuestions(input.questions);
    if (questions === undefined) {
      return {
        ok: false,
        output: "",
        error: "Invalid ask_user input: expected a non-empty questions array with non-empty question strings.",
      };
    }

    if (ctx.mode === "autopilot" || ctx.askUser === undefined) {
      return {
        ok: true,
        output: AUTOPILOT_UNAVAILABLE_ASK_MESSAGE,
        data: {
          unavailable: true,
          reason: ctx.mode === "autopilot" ? "autopilot" : "non-interactive",
        },
      };
    }

    const response = await ctx.askUser({ questions });
    if (response === null || response.cancelled === true) {
      return { ok: false, output: "", error: "User cancelled the question." };
    }
    return {
      ok: true,
      output: formatAnswers(questions, response),
      data: response,
    };
  },
};
