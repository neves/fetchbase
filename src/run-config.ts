import { persistentSettings, type Settings } from "./config.ts";
import { sensitive } from "./requests.ts";

// Keep a guard against mixing requests, without storing their configuration.
export function requestIdentity({
  input,
  url,
  method,
  data,
  headers,
  overwrite,
}: Settings) {
  for (const [name, value] of Object.entries(headers)) {
    if (
      sensitive.has(name) &&
      !/^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(value)
    )
      throw Error("Use an environment variable reference for " + name);
  }
  const target = URL.parse(url ?? "");
  if (target?.username || target?.password) throw Error("Invalid HTTP URL");
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        url,
        method,
        data,
        Object.entries(headers).sort(),
        overwrite,
        ...(input ? [input] : []),
      ]),
    )
    .digest("hex");
}

export async function resumeSettings(output: string, identity: string) {
  const settings = await persistentSettings(output);
  if (requestIdentity(settings) !== identity)
    throw Error(
      "Request settings changed. Restore the collection TOML or use a new collection",
    );
  return settings;
}
