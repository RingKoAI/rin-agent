export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export const TODO_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export const MAX_TODO_ITEMS = 200;

export interface TodoItem {
  readonly id: string;
  readonly title: string;
  readonly status: TodoStatus;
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
