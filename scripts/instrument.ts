import { writeFileSync } from "node:fs";
import { createInstrumenter } from "istanbul-lib-instrument";
import type { CoverageMapData } from "istanbul-lib-coverage";

const source = new Set(
  new Bun.Glob("src/**/*.ts").scanSync({ absolute: true }),
);
const instrumenter = createInstrumenter({
  esModules: true,
  parserPlugins: ["typescript"],
});

Bun.plugin({
  name: "fetchbase-coverage",
  setup(build) {
    build.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
      if (!source.has(path)) return;
      return {
        loader: "ts",
        contents: instrumenter.instrumentSync(
          await Bun.file(path).text(),
          path,
        ),
      };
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
