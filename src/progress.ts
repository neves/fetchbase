type Status =
  "importing" | "running" | "waiting" | "interrupted" | "paused" | "completed";

function human(seconds: number) {
  return (
    Math.floor(seconds / 3600) +
    "h " +
    Math.floor((seconds / 60) % 60) +
    "m " +
    (seconds % 60) +
    "s"
  );
}
function clock(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const time = [hours % 24, Math.floor((seconds / 60) % 60), seconds % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  const days = Math.floor(hours / 24);
  return days ? `${String(days).padStart(2, "0")}d${time}` : time;
}

export class Progress {
  imported = 0;
  total = 0;
  completed = 0;
  skipped = 0;
  active = 0;
  retrying = 0;
  uncertain = 0;
  importing = true;
  fileTotal: number | null = null;
  file?: { offset: number; size: number };
  due: number | null = null;
  private attempts = 0;
  private sum = 0;
  private min = Infinity;
  private max = 0;
  constructor(private started = Date.now()) {}
  measure(ms: number) {
    this.attempts++;
    this.sum += ms;
    this.min = Math.min(ms, this.min);
    this.max = Math.max(ms, this.max);
  }
  snapshot(now = Date.now(), status?: Status) {
    const elapsed = Math.floor((now - this.started) / 1000);
    const total = this.importing ? this.fileTotal : this.total;
    const done = this.completed - this.skipped;
    const remaining = (total ?? this.total) - this.completed;
    const eta =
      total === null || !done ? null : Math.ceil((remaining * elapsed) / done);
    const countdown =
      this.due === null
        ? null
        : Math.max(0, Math.ceil((this.due - now) / 1000));
    return {
      timestamp: new Date(now).toISOString(),
      status: status ?? (countdown === null ? "running" : "waiting"),
      ...(status === "importing" ? { imported: this.imported } : {}),
      total,
      completed: this.completed,
      skipped: this.skipped,
      pending: remaining - this.retrying - this.active - this.uncertain,
      retrying: this.retrying,
      active: this.active,
      uncertain: this.uncertain,
      percentage:
        total === null
          ? this.file
            ? (100 * this.file.offset) / this.file.size
            : null
          : total
            ? (100 * this.completed) / total
            : 100,
      rps: elapsed ? this.attempts / elapsed : 0,
      min_duration_ms: this.attempts ? this.min : null,
      avg_duration_ms: this.attempts
        ? Math.round(this.sum / this.attempts)
        : null,
      max_duration_ms: this.attempts ? this.max : null,
      elapsed_seconds: elapsed,
      elapsed_human: human(elapsed),
      eta_seconds: eta,
      eta_human: eta === null ? null : human(eta),
      retry_in_seconds: countdown,
    };
  }
}

export const heading =
  "DATE/TIME            ELAPSED        PROGRESS    REQ/S     AVG   RETRY          ETA  COMPLETED/TOTAL  SQLITE";
export function line(
  p: ReturnType<Progress["snapshot"]>,
  databaseSize: number,
) {
  if (p.status === "importing")
    return `Importing: ${p.imported} inputs in ${p.elapsed_human}`;
  const eta = p.eta_seconds === null ? "-" : clock(p.eta_seconds);
  const percent = p.percentage === null ? "-" : p.percentage.toFixed(2) + "%";
  const suffix =
    p.status === "waiting" ? "  retry in " + p.retry_in_seconds + "s" : "";
  return [
    p.timestamp.slice(0, 19).replace("T", " "),
    clock(p.elapsed_seconds).padStart(11),
    percent.padStart(13),
    p.rps.toFixed(1).padStart(8),
    ((p.avg_duration_ms ?? 0) + "ms").padStart(7),
    String(p.retrying).padStart(7),
    eta.padStart(11),
    " " + p.completed + "/" + (p.total ?? "?") + suffix,
    formatBytes(databaseSize).padStart(10),
  ].join(" ");
}

export function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
