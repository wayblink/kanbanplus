import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  flagBoolean,
  flagNumbers,
  flagString,
  parseArgv,
  resolveAuth,
  resolveDir,
  resolveOpenAccess,
  resolveStorage,
  UsageError,
} from "../src/argv.js";

describe("parseArgv", () => {
  it("splits the command from positionals and flags", () => {
    const parsed = parseArgv([
      "add",
      "write",
      "docs",
      "--body",
      "AC: tests",
      "--assignee",
      "codex",
    ]);
    expect(parsed.command).toBe("add");
    expect(parsed.positionals).toEqual(["write", "docs"]);
    expect(parsed.flags).toEqual({ body: "AC: tests", assignee: "codex" });
  });

  it("supports --flag=value and boolean flags", () => {
    const parsed = parseArgv(["web", "--port=4173", "--no-open"]);
    expect(parsed.command).toBe("web");
    expect(parsed.flags.port).toBe("4173");
    expect(flagBoolean(parsed.flags, "no-open")).toBe(true);
  });

  it("treats a lone trailing flag as boolean rather than swallowing a value", () => {
    const parsed = parseArgv(["board", "--agent"]);
    expect(parsed.flags.agent).toBe(true);
    expect(flagString(parsed.flags, "agent")).toBeUndefined();
  });

  it("collects everything after -- as positionals", () => {
    const parsed = parseArgv(["add", "--", "--not-a-flag"]);
    expect(parsed.positionals).toEqual(["--not-a-flag"]);
  });

  it("returns a null command when none is given (→ mine)", () => {
    expect(parseArgv([]).command).toBeNull();
    expect(parseArgv(["--agent", "codex"]).command).toBeNull();
  });
});

describe("flag helpers", () => {
  it("parses repeatable numeric flags", () => {
    expect(flagNumbers({ "blocked-by": "3" }, "blocked-by")).toEqual([3]);
    expect(flagNumbers({}, "blocked-by")).toEqual([]);
  });

  it("rejects nonsense ids", () => {
    expect(() =>
      flagNumbers({ "blocked-by": "abc" }, "blocked-by"),
    ).toThrowError(UsageError);
    expect(() =>
      flagNumbers({ "blocked-by": "-1" }, "blocked-by"),
    ).toThrowError(UsageError);
  });
});

describe("storage and dir resolution", () => {
  it("prefers flags, then env, then defaults", () => {
    expect(resolveStorage({ storage: "jsonl" }, {})).toBe("jsonl");
    expect(resolveStorage({}, { UKB_STORAGE: "jsonl" })).toBe("jsonl");
    expect(resolveStorage({}, {})).toBe("sqlite");
  });

  it("resolves the auth switch and lets it drive open access", () => {
    expect(resolveAuth({}, {})).toBeUndefined();
    expect(resolveAuth({ auth: "off" }, {})).toBe(false);
    expect(resolveAuth({ auth: "enable" }, {})).toBe(true);
    expect(resolveAuth({ auth: " disabled " }, {})).toBe(false);
    expect(resolveAuth({}, { UKB_AUTH: "off" })).toBe(false);
    expect(resolveAuth({}, { UKB_AUTH: "enabled" })).toBe(true);
    expect(resolveAuth({}, {}, { auth: false })).toBe(false);
    // Blank env falls through to the file; the flag still beats both.
    expect(resolveAuth({}, { UKB_AUTH: "  " }, { auth: false })).toBe(false);
    expect(
      resolveAuth({ auth: "on" }, { UKB_AUTH: "off" }, { auth: false }),
    ).toBe(true);
    expect(resolveAuth({}, { UKB_AUTH: "on" }, { auth: false })).toBe(true);
    expect(resolveOpenAccess({}, {}, {}, false)).toBe(true);
    expect(resolveOpenAccess({}, {}, {}, true)).toBe(false);
  });

  it("rejects invalid auth values on both the flag and the environment", () => {
    expect(() => resolveAuth({ auth: "maybe" }, {})).toThrowError(UsageError);
    expect(() => resolveAuth({ auth: "maybe" }, {})).toThrowError(
      /--auth.*"maybe".*on\|off/i,
    );
    expect(() => resolveAuth({}, { UKB_AUTH: "maybe" })).toThrowError(
      UsageError,
    );
    expect(() => resolveAuth({}, { UKB_AUTH: "maybe" })).toThrowError(
      /UKB_AUTH.*"maybe".*on\|off/i,
    );
    // A bare --auth must not silently mean "on".
    expect(() => resolveAuth({ auth: true }, {})).toThrowError(UsageError);
  });

  it("resolves open access from the flag, environment or config", () => {
    expect(resolveOpenAccess({}, {})).toBe(false);
    expect(resolveOpenAccess({}, { UKB_OPEN_ACCESS: "1" })).toBe(true);
    expect(resolveOpenAccess({ "open-access": true }, {})).toBe(true);
    expect(resolveOpenAccess({}, {}, { openAccess: true })).toBe(true);
    expect(
      resolveOpenAccess({}, { UKB_OPEN_ACCESS: "0" }, { openAccess: true }),
    ).toBe(false);
  });

  it("accepts postgres and rejects unknown storage kinds", () => {
    expect(resolveStorage({ storage: "postgres" }, {})).toBe("postgres");
    expect(() => resolveStorage({ storage: "redis" }, {})).toThrowError(
      /sqlite \| jsonl \| memory \| postgres/,
    );
  });

  it("resolves the board directory to a centralised store", () => {
    expect(resolveDir({ dir: "/tmp/x" }, {})).toBe("/tmp/x");
    expect(resolveDir({}, { UKB_DIR: "/tmp/y" })).toBe("/tmp/y");
    // The default is the home directory, NOT the working directory: one board
    // per machine, projects separated by the `project` field. Running `ukb
    // board` from anywhere must show the same board.
    expect(resolveDir({}, {})).toBe(homedir());
  });
});
