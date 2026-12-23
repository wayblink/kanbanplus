import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readUkbConfig, ukbConfigPath } from "../src/config.js";

/**
 * The bundle reads the same `config.json` as the CLI, MCP server and Web UI.
 * A missing or broken file must degrade to defaults: the panel still renders,
 * and the CLI is the one that reports the broken config.
 */
test("the CLI config is read where the CLI reads it, and never throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "ukb-dsh-config-"));
  try {
    assert.deepEqual(readUkbConfig({ XDG_CONFIG_HOME: dir }), {});
    assert.equal(
      ukbConfigPath({ XDG_CONFIG_HOME: dir }),
      join(dir, "ukb", "config.json"),
    );

    mkdirSync(join(dir, "ukb"), { recursive: true });
    writeFileSync(
      join(dir, "ukb", "config.json"),
      JSON.stringify({ owner: "me", server: "https://kb.example.com" }),
    );
    assert.equal(readUkbConfig({ XDG_CONFIG_HOME: dir }).owner, "me");

    writeFileSync(join(dir, "ukb", "config.json"), "{ not json");
    assert.deepEqual(readUkbConfig({ XDG_CONFIG_HOME: dir }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * `packages/config` resolves the path once for every front door: a leading
 * `~` in XDG_CONFIG_HOME is expanded, and anything that is still relative
 * falls back to `~/.config`. The DSH bundle must not drift into reading a
 * different file — that silently drops a remote `server` and starts a local
 * board instead.
 */
test("XDG_CONFIG_HOME follows the CLI's home expansion and absolute-path fallback", () => {
  const home = mkdtempSync(join(tmpdir(), "ukb-dsh-home-"));
  const absolute = mkdtempSync(join(tmpdir(), "ukb-dsh-xdg-"));
  const writeConfig = (dir, server) => {
    mkdirSync(join(dir, "ukb"), { recursive: true });
    writeFileSync(join(dir, "ukb", "config.json"), JSON.stringify({ server }));
  };
  const expectedFallback = join(home, ".config", "ukb", "config.json");
  try {
    writeConfig(join(home, "cfg"), "https://tilde.example.com");
    assert.equal(
      ukbConfigPath({ HOME: home, XDG_CONFIG_HOME: "~/cfg" }),
      join(home, "cfg", "ukb", "config.json"),
    );
    assert.equal(
      readUkbConfig({ HOME: home, XDG_CONFIG_HOME: "~/cfg" }).server,
      "https://tilde.example.com",
    );

    writeConfig(home, "https://home.example.com");
    assert.equal(
      ukbConfigPath({ HOME: home, XDG_CONFIG_HOME: "~" }),
      join(home, "ukb", "config.json"),
    );
    assert.equal(
      readUkbConfig({ HOME: home, XDG_CONFIG_HOME: "~" }).server,
      "https://home.example.com",
    );

    writeConfig(join(home, ".config"), "https://fallback.example.com");
    for (const xdg of [undefined, "", "   ", "cfg", "./cfg"]) {
      const env = { HOME: home };
      if (xdg !== undefined) env.XDG_CONFIG_HOME = xdg;
      assert.equal(ukbConfigPath(env), expectedFallback, `fallback for ${xdg}`);
      assert.equal(
        readUkbConfig(env).server,
        "https://fallback.example.com",
        `config read for ${xdg}`,
      );
    }

    writeConfig(absolute, "https://absolute.example.com");
    assert.equal(
      ukbConfigPath({ HOME: home, XDG_CONFIG_HOME: ` ${absolute} ` }),
      join(absolute, "ukb", "config.json"),
    );
    assert.equal(
      readUkbConfig({ HOME: home, XDG_CONFIG_HOME: absolute }).server,
      "https://absolute.example.com",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(absolute, { recursive: true, force: true });
  }
});
