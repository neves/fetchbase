import type { Settings } from "./config.ts";
import type { Input } from "./inputs.ts";

const platforms = [
  "X11; Linux x86_64",
  "Windows NT 10.0; Win64; x64",
  "Macintosh; Intel Mac OS X 10_15_7",
];
const agents = Array.from({ length: 16 }, (_, i) =>
  platforms.map(
    (platform) =>
      `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${125 + i}.0.0.0 Safari/537.36`,
  ),
).flat();
let next = 0;

export const sensitive = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);
const jsonString = /"(?:\\.|[^"\\])*"/g;

export function requestBody(
  data: string | undefined,
  key: string,
  contentType?: string,
) {
  if (data === undefined) return;
  if (
    /^application\/json\b/i.test(contentType ?? "") ||
    (/^\s*[{[]/.test(data) && data.trim() !== "{}")
  ) {
    const escaped = JSON.stringify(key).slice(1, -1);
    return data.replace(jsonString, (part) =>
      part.replaceAll("{}", () => escaped),
    );
  }
  return data.replaceAll("{}", () => key);
}

export function missingCredential(headers: Settings["headers"]) {
  for (const template of Object.values(headers)) {
    for (const [, name] of template.matchAll(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
    )) {
      if (!Bun.env[name!]) return name;
    }
  }
}

export function renderRequest(
  { key, url }: Input,
  {
    method,
    headers: templates,
    data,
  }: Pick<Settings, "method" | "headers" | "data">,
  env?: Record<string, string | undefined>,
) {
  const target = URL.parse(url);
  if (
    !target ||
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password
  )
    throw new Error("Invalid HTTP URL");
  const headers: Record<string, string> = {
    "user-agent": agents[next++ % agents.length]!,
    "accept-encoding": "gzip, deflate, br",
    accept: "*/*",
  };
  const safeHeaders = { ...headers };
  for (const [name, template] of Object.entries(templates)) {
    let hide = sensitive.has(name);
    const value = template.replace(
      /\{\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_, ref: string | undefined) => {
        if (!ref) return key;
        hide = true;
        if (!env) return "[redacted]";
        const secret = env[ref];
        if (!secret) throw new Error(`Missing environment variable: ${ref}`);
        return secret;
      },
    );
    if (/[\r\n\0]/.test(value)) throw new Error("Invalid header");
    headers[name] = value;
    safeHeaders[name] = hide ? "[redacted]" : value;
  }
  const body = requestBody(data, key, headers["content-type"]);
  return { key, method, target, headers, safeHeaders, body };
}

export function preview({
  method,
  target,
  safeHeaders,
  body,
}: ReturnType<typeof renderRequest>) {
  const lines = [
    `${method} ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    ...Object.entries(safeHeaders).map(([name, value]) => `${name}: ${value}`),
    "",
    body ?? "",
  ];
  return lines.join("\n");
}
