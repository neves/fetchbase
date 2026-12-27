import { requestBody } from "./requests.ts";
import type { Settings } from "./config.ts";

export type Input = { key: string; url: string };

export async function* inputsFor(
  settings: Pick<Settings, "headers"> & Partial<Pick<Settings, "url" | "data">>,
  args: string[],
  stdin: AsyncIterable<string> | Iterable<string>,
): AsyncGenerator<Input> {
  const first = args[0]?.trim();
  const explicitURL = first && /^https?:\/\//i.test(first);
  const url = explicitURL ? first : settings.url;
  const template =
    url &&
    (url.includes("{}") ||
      requestBody(settings.data, "", settings.headers["content-type"]) !==
        settings.data ||
      Object.values(settings.headers).some((value) => value.includes("{}")));
  const values = explicitURL && template ? args.slice(1) : args;
  const source = values.length ? values : url && !template ? [url] : stdin;
  for await (const value of source) {
    const key = value.trim();
    if (!key) continue;
    yield {
      key,
      url: template ? url.replaceAll("{}", encodeURIComponent(key)) : key,
    };
  }
}
