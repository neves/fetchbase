import { requestBody } from "./requests.ts";
import type { Settings } from "./config.ts";

export type Input = { key: string; url: string; template?: string };

export function expandUrl(template: string, key: string) {
  return template.replaceAll("{}", encodeURIComponent(key));
}

export async function* linesFromFile(path: string): AsyncGenerator<string> {
  const file = Bun.file(path);
  if (!(await file.exists()))
    throw new Error(`Could not read input file: ${path}`);
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        yield pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
      }
    }
    pending += decoder.decode();
    if (pending) yield pending.replace(/\r$/, "");
  } finally {
    reader.releaseLock();
  }
}

export function isTemplate(
  settings: Pick<Settings, "headers"> & Partial<Pick<Settings, "data">>,
  url: string | undefined,
) {
  return (
    url &&
    (url.includes("{}") ||
      requestBody(settings.data, "", settings.headers["content-type"]) !==
        settings.data ||
      Object.values(settings.headers).some((value) => value.includes("{}")))
  );
}
export async function* inputsFor(
  settings: Pick<Settings, "headers"> & Partial<Pick<Settings, "url" | "data">>,
  args: string[],
  stdin: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<Input> {
  const first = args[0]?.trim();
  const explicitURL = first && /^https?:\/\//i.test(first);
  const url = explicitURL ? first : settings.url;
  const template = isTemplate(settings, url);
  const values = explicitURL && template ? args.slice(1) : args;
  const source = values.length ? values : url && !template ? [url] : stdin;
  for await (const value of source) {
    const key = value.trim();
    if (!key) continue;
    yield template
      ? { key, url: expandUrl(url!, key), template: url }
      : { key, url: key };
  }
}
