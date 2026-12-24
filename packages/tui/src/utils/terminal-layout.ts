/**
 * Terminal sizing helpers protecting against ConPTY right-edge wrapping.
 */
export function terminalColumns(
  columns: number,
  windows: boolean = process.platform === "win32",
): number {
  const safe = Number.isFinite(columns) ? Math.floor(columns) : 80;
  return Math.max(1, safe - (windows ? 1 : 0));
}

export interface TerminalLayoutMetrics {
  readonly height: number;
  readonly compact: boolean;
  readonly todoRows: number;
  readonly jobRows: number;
  readonly inputRows: number;
}

/**
 * Reserve transcript space before allocating optional pinned panels.
 */
export function terminalLayout(rows: number, modal: boolean): TerminalLayoutMetrics {
  const safeRows = Number.isFinite(rows) ? Math.floor(rows) : 24;
  const height = Math.max(6, safeRows - 1);
  const compact = height < 20;
  return {
    height,
    compact,
    todoRows: modal || height < 16 ? 0 : Math.min(5, Math.floor(height / 5)),
    jobRows: modal || height < 16 ? 0 : 2,
    inputRows: Math.max(1, Math.min(5, Math.floor(height / 5))),
  };
}
