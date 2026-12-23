/**
 * How an agent finds out who it is and who the human is.
 *
 * The config file is passed in rather than read here — the bin reads it at the
 * edge — so these cases do not depend on what this machine has configured.
 */
import { describe, expect, it } from "vitest";
import type { UkbConfig } from "@wayblink/kanbanplus-config";
import { resolveMcpOptions } from "../src/options.js";

const config: UkbConfig = { owner: "jyxc", agent: "pi" };

describe("resolveMcpOptions", () => {
  it("takes the agent name from a flag, then the environment, then the file", () => {
    expect(resolveMcpOptions(["--agent", "codex"], {}, config).actor.name).toBe(
      "codex",
    );
    expect(
      resolveMcpOptions([], { UKB_AGENT: "opencode" }, config).actor.name,
    ).toBe("opencode");
    expect(resolveMcpOptions([], {}, config).actor.name).toBe("pi");
    expect(resolveMcpOptions([], {}, {}).actor.name).toBe("agent");
  });

  it("reports whether the agent name was a generic fallback", () => {
    // The bin warns about this: an agent nobody named gets attributed to
    // "agent", which tells the reader nothing about who did the work.
    expect(resolveMcpOptions([], {}, {}).usedDefaultAgent).toBe(true);
    expect(resolveMcpOptions([], {}, config).usedDefaultAgent).toBe(false);
    expect(resolveMcpOptions(["--agent", "x"], {}, {}).usedDefaultAgent).toBe(
      false,
    );
  });

  it("resolves the owner from the file, and defaults to the machine", () => {
    expect(resolveMcpOptions([], {}, config).owner).toBe("jyxc");
    // No owner configured: the machine's name, pinned here via the override so
    // the assertion does not depend on the host running the suite.
    expect(
      resolveMcpOptions([], { UKB_MACHINE_NAME: "workshop" }, {}).owner,
    ).toBe("workshop");
  });

  it("lets UKB_OWNER override the file", () => {
    expect(
      resolveMcpOptions([], { UKB_OWNER: "someone-else" }, config).owner,
    ).toBe("someone-else");
  });

  it("keeps the store and storage resolution untouched", () => {
    const options = resolveMcpOptions(
      ["--dir", "/tmp/board", "--storage", "jsonl"],
      {},
      config,
    );
    expect(options.dir).toBe("/tmp/board");
    expect(options.storage).toBe("jsonl");
    expect(options.actor.type).toBe("agent");
  });
});

describe("remote transport", () => {
  it("takes the server and token from flags, then environment, then the file", () => {
    const env = {
      UKB_SERVER: "https://env.example.com",
      UKB_TOKEN: "env-token",
    };
    const fromEnv = resolveMcpOptions([], env, {});
    expect(fromEnv.server).toBe("https://env.example.com");
    expect(fromEnv.token).toBe("env-token");

    const fromFlags = resolveMcpOptions(
      ["--server", "https://flag.example.com", "--token", "flag-token"],
      env,
      {},
    );
    expect(fromFlags.server).toBe("https://flag.example.com");
    expect(fromFlags.token).toBe("flag-token");

    const fromFile = resolveMcpOptions(
      [],
      {},
      {
        server: "https://file.example.com",
      },
    );
    expect(fromFile.server).toBe("https://file.example.com");
  });

  it("stays local when nothing names a server", () => {
    const options = resolveMcpOptions([], {}, {});
    expect(options.server).toBeNull();
    expect(options.token).toBeNull();
  });
});

describe("auth switch", () => {
  it("accepts every spelling on --auth and UKB_AUTH", () => {
    for (const value of ["on", "TRUE", "1", "yes", "enable", " Enabled "]) {
      expect(resolveMcpOptions(["--auth", value], {}, {}).auth, value).toBe(
        true,
      );
    }
    for (const value of ["off", "FALSE", "0", "no", "disable", " Disabled "]) {
      expect(resolveMcpOptions(["--auth", value], {}, {}).auth, value).toBe(
        false,
      );
      expect(resolveMcpOptions([], { UKB_AUTH: value }, {}).auth, value).toBe(
        false,
      );
    }
  });

  it("resolves flag → env → explicit config and lets off drive openAccess", () => {
    const off = resolveMcpOptions(["--auth", "off"], {}, {});
    expect(off.auth).toBe(false);
    expect(off.openAccess).toBe(true);

    const on = resolveMcpOptions(["--auth", "on"], { UKB_AUTH: "off" }, {});
    expect(on.auth).toBe(true);
    expect(on.openAccess).toBe(false);

    expect(resolveMcpOptions([], { UKB_AUTH: "off" }, {}).auth).toBe(false);
    expect(resolveMcpOptions([], {}, { auth: false }).auth).toBe(false);
    expect(resolveMcpOptions([], {}, { auth: false }).openAccess).toBe(true);
    expect(resolveMcpOptions([], {}, { auth: true }).openAccess).toBe(false);
    expect(resolveMcpOptions([], {}, {}).auth).toBeUndefined();
    // Blank env falls through to the file rather than becoming false.
    expect(
      resolveMcpOptions([], { UKB_AUTH: "  " }, { auth: false }).auth,
    ).toBe(false);
  });

  it("rejects invalid non-empty values instead of silently turning auth off", () => {
    expect(() => resolveMcpOptions(["--auth", "maybe"], {}, {})).toThrowError(
      /--auth.*"maybe".*on\|off/i,
    );
    expect(() =>
      resolveMcpOptions([], { UKB_AUTH: "maybe" }, { auth: false }),
    ).toThrowError(/UKB_AUTH.*"maybe".*on\|off/i);
    expect(() => resolveMcpOptions(["--auth", "garbage"], {}, {})).toThrow();
  });

  it("lets an explicit auth override every legacy openAccess source", () => {
    const legacySources = [
      { argv: ["--open-access"], env: {}, config: {} },
      { argv: [], env: { UKB_OPEN_ACCESS: "1" }, config: {} },
      { argv: [], env: {}, config: { openAccess: true } },
    ];
    const explicitAuth = [
      { argv: ["--auth", "on"], env: {}, config: {} },
      { argv: [], env: { UKB_AUTH: "on" }, config: {} },
      { argv: [], env: {}, config: { auth: true } },
    ];
    for (const legacy of legacySources) {
      for (const explicit of explicitAuth) {
        const options = resolveMcpOptions(
          [...legacy.argv, ...explicit.argv],
          { ...legacy.env, ...explicit.env },
          { ...legacy.config, ...explicit.config },
        );
        expect(options.auth).toBe(true);
        expect(options.openAccess).toBe(false);
      }
    }
  });

  it("keeps legacy openAccess sources working when auth is not configured", () => {
    expect(resolveMcpOptions(["--open-access"], {}, {}).openAccess).toBe(true);
    expect(resolveMcpOptions([], { UKB_OPEN_ACCESS: "1" }, {}).openAccess).toBe(
      true,
    );
    expect(resolveMcpOptions([], {}, { openAccess: true }).openAccess).toBe(
      true,
    );
    expect(resolveMcpOptions(["--open-access"], {}, {}).auth).toBeUndefined();
  });

  it("turns openAccess on when auth is explicitly off", () => {
    for (const config of [
      {},
      { openAccess: false },
      { openAccess: true },
    ] as const) {
      expect(resolveMcpOptions(["--auth", "off"], {}, config).openAccess).toBe(
        true,
      );
      expect(
        resolveMcpOptions([], { UKB_AUTH: "off" }, config).openAccess,
      ).toBe(true);
      expect(
        resolveMcpOptions([], {}, { ...config, auth: false }).openAccess,
      ).toBe(true);
    }
  });
});
