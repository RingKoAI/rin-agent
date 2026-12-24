import type { LoadedPlugin } from "./types.ts";

export class PluginRegistry {
  private readonly plugins = new Map<string, LoadedPlugin>();

  register(plugin: LoadedPlugin): this {
    this.plugins.set(plugin.id.toLowerCase(), plugin);
    return this;
  }

  get(id: string): LoadedPlugin | undefined {
    return this.plugins.get(id.trim().toLowerCase());
  }

  list(): LoadedPlugin[] {
    return [...this.plugins.values()];
  }

  active(): LoadedPlugin[] {
    return this.list().filter((entry) => entry.status === "active");
  }

  errors(): Array<{ readonly id: string; readonly error: string }> {
    return this.list()
      .filter((entry): entry is LoadedPlugin & { readonly error: string } =>
        entry.status === "error" && typeof entry.error === "string",
      )
      .map((entry) => ({ id: entry.id, error: entry.error }));
  }

  clear(): void {
    this.plugins.clear();
  }
}
