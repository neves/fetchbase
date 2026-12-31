import type { Result } from "./results.ts";

const connectivityErrors = new Set([
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
]);

type Gate = { due: number; spacing: number; probe?: Result["request"] };
function retryAfter(headers: Headers, now: number) {
  const value = headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds)
    ? now + seconds * 1000
    : Date.parse(value) || 0;
}
function quota(headers: Headers, now: number) {
  const value = (field: string) =>
    headers.get("ratelimit-" + field) ?? headers.get("x-ratelimit-" + field);
  const remaining = Number(value("remaining"));
  const reset = Number(value("reset"));
  const wait = reset * 1000 - (reset >= 1e9 ? now : 0);
  if (wait > 0 && Number.isFinite(wait) && remaining >= 0)
    return Math.ceil(wait / Math.max(1, remaining));
  return 0;
}
export function recovery() {
  const gates = new Map<string, Gate>();
  function available(url: string) {
    if (!gates.size) return 0;
    return gates.get(new URL(url).origin)?.due ?? 0;
  }
  function start(request: Result["request"], now: number) {
    const gate = gates.get(request.target.origin);
    if (!gate) return;
    if (gate.spacing) gate.due = now + gate.spacing;
    else {
      gate.probe = request;
      gate.due = Infinity;
    }
  }
  function finish({ request, response, error }: Result, now: number) {
    const origin = request.target.origin;
    const gate = gates.get(origin);
    const probe = gate?.probe === request;
    const after = response ? retryAfter(response.headers, now) : 0;
    const spacing = response ? quota(response.headers, now) : 0;
    if (
      (!response &&
        connectivityErrors.has(error!) &&
        (!gate || gate.spacing)) ||
      response?.status === 429 ||
      response?.status === 503 ||
      (probe && (!response || response.status >= 500))
    ) {
      const due = Math.max(now + 60000, after, now + spacing);
      gates.set(origin, { due, spacing: 0 });
      if (response) return due;
    } else if (!gate || probe || gate.spacing) {
      if (spacing) gates.set(origin, { due: now + spacing, spacing });
      else gates.delete(origin);
    }
    if (!response) {
      const safe = [
        "GET",
        "HEAD",
        "DELETE",
        "PUT",
        "OPTIONS",
        "TRACE",
      ].includes(request.method);
      if (!safe && !["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(error!))
        return "uncertain";
      return now + 60000;
    }
    return response.status >= 500 ? Math.max(now + 60000, after) : "done";
  }
  return { finish, start, available };
}
