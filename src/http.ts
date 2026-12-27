import { readBody } from "./body.ts";
import type { Result } from "./results.ts";

export function publicAddress(endpoint: string, now = Date.now) {
  let expires = 0;
  let pending: Promise<string | null>;
  async function lookup() {
    try {
      const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(15000),
      });
      return response.ok ? (await response.text()).trim() : null;
    } catch {
      return null;
    }
  }
  return () => {
    if (now() >= expires) {
      expires = now() + 300000;
      pending = lookup();
    }
    return pending;
  };
}

export async function capture(
  request: Result["request"],
  ip: string | null,
  timeout = 15000,
): Promise<Result> {
  const timestamp = Date.now();
  const start = performance.now();
  const result: Result = {
    request,
    ip,
    timestamp,
    duration: 0,
    error: null,
    response: null,
  };
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetch(request.target, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal,
      redirect: "follow",
    });
    const body = await readBody(response);
    result.response = {
      url: response.url,
      status: response.status,
      headers: response.headers,
      body,
    };
  } catch (error) {
    result.error = signal.aborted
      ? "Timeout"
      : ((error as NodeJS.ErrnoException).code ?? "Network error");
  }
  result.duration = Math.round(performance.now() - start);
  return result;
}
