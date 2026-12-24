/** Completion footer helpers: "✻ Cooked for 59s · model-id · mode · done 13:23". */

/** Human-readable elapsed duration: 0s, 59s, 1m 5s, 2h 3m. */
export function formatCookedDuration(elapsedMs: number): string {
  const safe = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const totalSeconds = Math.round(safe / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/** Local 24-hour clock time as HH:MM. */
export function formatDoneTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** Extract the bare model id from a "<provider>/<model-id>" selector. */
export function modelIdFromSelector(selector: string | undefined): string {
  if (selector === undefined || selector.trim().length === 0) {
    return "(unknown model)";
  }
  const trimmed = selector.trim();
  const slash = trimmed.indexOf("/");
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

/** Build the transcript completion footer line. */
export function cookedFooter(
  modelId: string,
  mode: string,
  elapsedMs: number,
  finishedAt: Date,
): string {
  return `✻ Cooked for ${formatCookedDuration(elapsedMs)} · ${modelId} · ${mode} · done ${formatDoneTime(finishedAt)}`;
}
