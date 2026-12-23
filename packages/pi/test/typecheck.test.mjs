import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(packageRoot, "scripts/typecheck.mjs");
const realTypeScript = join(packageRoot, "../../node_modules/typescript");

function write(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, mode === undefined ? undefined : { mode });
}

function hostPackage(host, name, version, declaration) {
  const dir = join(host, name);
  write(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version,
        types: "./index.d.ts",
        exports: { ".": { types: "./index.d.ts" } },
      },
      null,
      2,
    )}\n`,
  );
  write(join(dir, "index.d.ts"), declaration);
}

function fixtureHost(host) {
  hostPackage(
    host,
    "@earendil-works/pi-coding-agent",
    "9.9.9",
    "export interface ExtensionAPI { readonly hostVersion: string }\n",
  );
  hostPackage(
    host,
    "@earendil-works/pi-tui",
    "9.9.9",
    "export interface Theme { readonly name: string }\n",
  );
  hostPackage(
    host,
    "@earendil-works/pi-ai",
    "9.9.9",
    "export declare function StringEnum<T extends readonly string[]>(values: T): T[number];\n",
  );
  hostPackage(
    host,
    "typebox",
    "9.9.9",
    "export declare const Type: { String(): unknown };\n",
  );
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-typecheck-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  symlinkSync(realTypeScript, join(root, "node_modules/typescript"), "dir");
  mkdirSync(join(root, "packages/pi/scripts"), { recursive: true });
  copyFileSync(scriptPath, join(root, "packages/pi/scripts/typecheck.mjs"));
  write(
    join(root, "packages/pi/tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
          paths: {
            "@earendil-works/pi-coding-agent": [
              "./.host-types/node_modules/@earendil-works/pi-coding-agent",
            ],
            "@earendil-works/pi-tui": [
              "./.host-types/node_modules/@earendil-works/pi-tui",
            ],
            "@earendil-works/pi-ai": [
              "./.host-types/node_modules/@earendil-works/pi-ai",
            ],
            typebox: ["./.host-types/node_modules/typebox"],
          },
        },
        include: ["extensions/**/*.ts"],
        exclude: ["node_modules", ".host-types"],
      },
      null,
      2,
    )}\n`,
  );
  write(
    join(root, "packages/pi/extensions/using-kanban/probe.ts"),
    [
      'import { StringEnum } from "@earendil-works/pi-ai";',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
      'import type { Theme } from "@earendil-works/pi-tui";',
      'import { Type } from "typebox";',
      "",
      'const host: ExtensionAPI = { hostVersion: "fixture" };',
      'const theme: Theme = { name: "probe" };',
      'const action = StringEnum(["mine", "list"] as const);',
      "const schema = Type.String();",
      "",
      "export { action, host, schema, theme };",
      "",
    ].join("\n"),
  );
  return root;
}

function run(root, extraEnv = {}) {
  return spawnSync(
    process.execPath,
    [join(root, "packages/pi/scripts/typecheck.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PI_HOST_DIR: join(root, "host"),
        ...extraEnv,
      },
    },
  );
}

test("links a complete Pi host and fails on a real extension type error", () => {
  const root = makeFixture();
  try {
    const host = join(root, "host");
    fixtureHost(host);

    const ok = run(root);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /Pi 9\.9\.9/);
    assert.match(ok.stdout, /linked from/);

    const link = join(
      root,
      "packages/pi/.host-types/node_modules/@earendil-works/pi-coding-agent",
    );
    assert.ok(existsSync(link), "host package was not linked");
    assert.equal(
      realpathSync(link),
      realpathSync(join(host, "@earendil-works/pi-coding-agent")),
    );

    // Reverse probe: the same check must report a real type error, not skip it.
    const probe = join(root, "packages/pi/extensions/using-kanban/probe.ts");
    write(
      probe,
      `${readFileSync(probe, "utf8")}\nconst wrong: number = host.hostVersion;\nexport { wrong };\n`,
    );
    const bad = run(root);
    const output = `${bad.stdout}\n${bad.stderr}`;
    assert.notEqual(bad.status, 0, "type error was not reported");
    assert.match(output, /TS2322/);
    assert.match(output, /probe\.ts/);
    assert.match(bad.stdout, /Pi 9\.9\.9/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an incomplete host is never treated as a successful check", () => {
  const root = makeFixture();
  try {
    const host = join(root, "host");
    hostPackage(
      host,
      "@earendil-works/pi-coding-agent",
      "9.9.9",
      "export interface ExtensionAPI { readonly hostVersion: string }\n",
    );
    const bin = join(root, "bin");
    write(
      join(bin, "npm"),
      '#!/bin/sh\necho "fake npm: $*" >&2\nexit 9\n',
      0o755,
    );

    const result = run(root, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0, "incomplete host was accepted");
    assert.match(output, /incomplete host/);
    assert.match(
      output,
      /missing @earendil-works\/pi-tui, @earendil-works\/pi-ai, typebox/,
    );
    assert.match(output, /fake npm/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
