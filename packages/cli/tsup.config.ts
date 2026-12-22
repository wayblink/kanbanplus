import { cpSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    bin: "src/bin.ts",
    "mcp-bin": "../mcp/src/bin.ts",
    "server-bin": "../server/src/bin.ts",
  },
  format: ["esm"],
  target: "node20",
  dts: {
    entry: ["src/index.ts", "src/bin.ts"],
  },
  sourcemap: true,
  clean: true,
  noExternal: [/^@wayblink\/kanbanplus-/],
  async onSuccess() {
    const cliRoot = process.cwd();
    const webOut = resolve(cliRoot, "web");
    const appOut = resolve(cliRoot, "app");
    rmSync(webOut, { recursive: true, force: true });
    rmSync(appOut, { recursive: true, force: true });
    mkdirSync(webOut, { recursive: true });
    cpSync(
      resolve(cliRoot, "../web/dist/index.html"),
      resolve(webOut, "index.html"),
    );
    cpSync(resolve(cliRoot, "../mcp/app"), appOut, { recursive: true });
  },
});
