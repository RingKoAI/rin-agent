import type { ToolDefinition, ToolResult } from "../registry.ts";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export const TODO_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export const MAX_TODO_ITEMS = 200;

export interface TodoItem {
  readonly id: string;
  readonly title: string;
  readonly status: TodoStatus;
}

export interface TodoWriteInput {
  readonly items: readonly TodoItem[];
}

export class TodoStore {
  private items: TodoItem[] = [];

  list(): readonly TodoItem[] {
    return [...this.items];
  }

  replace(next: readonly TodoItem[]): readonly TodoItem[] {
    if (next.length > MAX_TODO_ITEMS) {
      throw new RangeError(`Todo list exceeds maximum of ${MAX_TODO_ITEMS} items.`);
    }
    const seen = new Set<string>();
    const validated: TodoItem[] = [];
    for (const item of next) {
      const id = item.id.trim();
      const title = item.title.trim();
      if (!id || !title) {
        throw new RangeError("Todo item id and title must be non-empty.");
      }
      if (seen.has(id)) {
        throw new RangeError(`Duplicate todo item id "${id}".`);
      }
      if (!(TODO_STATUSES as readonly string[]).includes(item.status)) {
        throw new RangeError(`Invalid todo status "${item.status}".`);
      }
      seen.add(id);
      validated.push({ id, title, status: item.status });
    }
    this.items = validated;
    return this.list();
  }
}

function formatTodoList(items: readonly TodoItem[]): string {
  if (items.length === 0) return "No todo items.";
  return items.map((item) => `- [${item.status}] (${item.id}) ${item.title}`).join("\n");
}

/**
 * Create `todo_read` and `todo_write` tools backed by a TodoStore.
 */
export function createTodoTools(
  store: TodoStore,
  onChange?: (items: readonly TodoItem[]) => void,
): readonly [ToolDefinition<Record<string, never>>, ToolDefinition<TodoWriteInput>] {
  const todoReadTool: ToolDefinition<Record<string, never>> = {
    name: "todo_read",
    description: "Read the current session todo checklist.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    async execute(): Promise<ToolResult> {
      const items = store.list();
      return { ok: true, output: formatTodoList(items), data: { items } };
    },
  };

  const todoWriteTool: ToolDefinition<TodoWriteInput> = {
    name: "todo_write",
    description: "Replace the session todo checklist with updated items and statuses.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        items: {
          type: "array",
          maxItems: MAX_TODO_ITEMS,
          items: {
            type: "object",
            required: ["id", "title", "status"],
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: { type: "string", enum: [...TODO_STATUSES] },
            },
          },
        },
      },
    },
    async execute(input: TodoWriteInput): Promise<ToolResult> {
      if (typeof input !== "object" || input === null || !Array.isArray(input.items)) {
        return { ok: false, output: "", error: "Invalid todo_write input: expected an items array." };
      }
      const updated = store.replace(input.items);
      onChange?.(updated);
      return { ok: true, output: formatTodoList(updated), data: { items: updated } };
    },
  };

  return [todoReadTool, todoWriteTool];
}
