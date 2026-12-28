import { parseArgs } from "util";

const options = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  config: { type: "string", short: "c" },
  input: { type: "string", short: "i" },
  output: { type: "string", short: "o" },
  parallel: { type: "string", short: "p" },
  rps: { type: "string", short: "r" },
  delay: { type: "string", short: "D" },
  overwrite: { type: "boolean", short: "f" },
  method: { type: "string", short: "X" },
  data: { type: "string", short: "d" },
  header: { type: "string", short: "H", multiple: true },
  "monitor-url": { type: "string" },
  "monitor-method": { type: "string" },
  "monitor-interval": { type: "string" },
  "dry-run": { type: "string" },
  persist: { type: "boolean" },
  at: { type: "string" },
  endpoint: { type: "string" },
  region: { type: "string" },
  upgrade: { type: "boolean" },
  watch: { type: "boolean" },
  "retry-uncertain": { type: "boolean" },
  "skip-uncertain": { type: "boolean" },
} as const;

const commands = {
  backup: ["output", "config", "endpoint", "region"],
  restore: ["at", "output", "config", "endpoint", "region"],
  status: ["output", "config", "watch"],
  stop: ["output", "config"],
  resume: ["output", "config", "retry-uncertain", "skip-uncertain"],
  upgrade: ["upgrade"],
};

export function argumentsFor(argv: string[]) {
  const end = argv.indexOf("--");
  const args = argv.map((arg, i) => {
    if (end >= 0 && i >= end) return arg;
    if (arg === "-n" || arg === "--dry-run") return "--dry-run=1000";
    return arg;
  });
  const {
    values,
    positionals: inputs,
    tokens,
  } = parseArgs({
    args,
    options,
    allowPositionals: true,
    tokens: true,
  });
  if (values.help) return { command: "help", values, inputs } as const;
  if (values.version) return { command: "version", values, inputs } as const;

  const first = tokens.find((t) => t.kind !== "option");
  let command: keyof typeof commands | "collect" = "collect";
  if (values.upgrade) command = "upgrade";
  else if (
    first?.kind === "positional" &&
    ["status", "stop", "resume", "backup", "restore"].includes(first.value)
  ) {
    command = first.value as keyof typeof commands;
    inputs.shift();
  }
  if (command === "collect") {
    if (
      values.input !== undefined &&
      (inputs.length > 1 ||
        (inputs.length === 1 && !/^https?:\/\//i.test(inputs[0]!)))
    )
      throw new Error("--input cannot be combined with positional values");
    if (values.at !== undefined) throw Error("--at requires restore");
    if (values.endpoint !== undefined || values.region !== undefined)
      throw Error("--endpoint and --region require backup or restore");
    if (values.watch || values["retry-uncertain"] || values["skip-uncertain"])
      throw new Error("Management options require status or resume");
    if (values.persist && values["dry-run"] !== undefined)
      throw new Error("Cannot persist a dry run");
  } else {
    if (command === "backup" || command === "restore") {
      if (inputs.length > 1) throw Error("Expected one S3 URL");
    } else if (inputs.length) throw new Error(`${command} takes no inputs`);
    for (const option of Object.keys(values)) {
      if (!commands[command].includes(option))
        throw new Error(`Invalid option for ${command}: --${option}`);
    }
    if (values["retry-uncertain"] && values["skip-uncertain"])
      throw new Error("Choose either retry or skip");
  }
  return { command, values, inputs };
}

export type Arguments = ReturnType<typeof argumentsFor>;
