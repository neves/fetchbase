import { writeFileSync } from "node:fs";
import type { CoverageMapData } from "istanbul-lib-coverage";

const code: Record<string, string> = await Bun.file(
  `${Bun.env.FETCHBASE_COVERAGE}/instrumented`,
).json();

Bun.plugin({
  name: "fetchbase-coverage",
  setup(build) {
    build.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      const contents = code[path];
      if (contents !== undefined) return { loader: "ts", contents };
    });
  },
});

export function report() {
  const data: CoverageMapData | undefined = Reflect.get(
    globalThis,
    "__coverage__",
  );
  if (data)
    writeFileSync(
      `${Bun.env.FETCHBASE_COVERAGE}/${process.pid}.json`,
      JSON.stringify(data),
    );
}

process.on("exit", report);
