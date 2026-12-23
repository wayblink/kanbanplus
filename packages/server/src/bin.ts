#!/usr/bin/env node
import {
  loadConfig,
  resolveAuthSwitch,
  resolveOwnerName,
} from "@wayblink/kanbanplus-config";
import { startServer } from "./server.js";
import type { ServerOptions } from "./options.js";

interface ParsedArgs {
  options: ServerOptions;
  quiet: boolean;
  authFlag?: string;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const options: ServerOptions = {};
  let quiet = false;
  let authFlag: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== undefined && arg.startsWith("--auth=")) {
      authFlag = arg.slice("--auth=".length);
      continue;
    }
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--dir":
        options.dir = next();
        break;
      case "--storage":
        options.storage = next() as ServerOptions["storage"];
        break;
      case "--pg-url":
        options.postgresUrl = next();
        break;
      case "--host":
        options.host = next();
        break;
      case "--port":
        options.port = Number(next());
        break;
      case "--token":
        options.token = next();
        break;
      case "--open-access":
        options.openAccess = true;
        break;
      case "--auth": {
        // Kept raw until main, so flag → env is resolved in one place by the
        // shared parser (the standalone server ignores config.auth).
        authFlag = next();
        break;
      }
      case "--allow-anonymous":
        options.allowAnonymous = true;
        break;
      case "--owner":
        options.owner = next();
        break;
      case "--actor":
        options.actor = { type: "human", name: next() };
        break;
      case "--actor-type":
        options.actor = {
          type: next() as "human" | "agent",
          name: String(options.actor?.name ?? ""),
        };
        break;
      case "--ui":
        options.uiDir = next();
        break;
      case "--doc-root":
        options.docRoots = [...(options.docRoots ?? []), next()];
        break;
      case "--cors-origin":
        options.corsOrigin = next();
        break;
      case "--quiet":
        quiet = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  return { options, quiet, ...(authFlag === undefined ? {} : { authFlag }) };
}

function printHelp(): void {
  process.stdout.write(
    [
      "ukb-server — local REST + SSE API for using-kanban",
      "",
      "Usage: ukb-server [options]",
      "",
      "  --dir <path>        board directory (store lives at <dir>/.ukb/)",
      "  --storage <kind>    sqlite (default) | jsonl | memory | postgres",
      "  --pg-url <url>      postgres DSN (or UKB_PG_URL / DATABASE_URL)",
      "  --host <addr>       bind address (default 127.0.0.1)",
      "  --port <n>          port (default: random free port)",
      "  --token <token>     machine token for scripts (default: generated)",
      "  --auth on|off       the one access switch (default: on): off disables",
      "                      login and the per-card guard and allows anonymous",
      "                      writes — personal/trusted board only",
      "                      precedence: --auth → UKB_AUTH. The standalone",
      "                      server deliberately ignores config.auth so a",
      "                      personal config cannot open a non-loopback bind.",
      "  --open-access      legacy per-card guard switch (prefer --auth)",
      "  --allow-anonymous   allow a non-loopback bind with no accounts: reads",
      "                      open, writes still need the token (trusted LAN only)",
      "  --owner <name>      the human on this machine (default: the config",
      "                      owner, else the machine name)",
      "  --actor <name>      default actor name (default: the owner)",
      "  --actor-type <t>    human (default) | agent",
      "  --ui <dir>          static UI bundle to serve at /",
      "  --doc-root <dir>    a directory card notes may link documents from",
      "                      (repeatable; the store dir and cwd always count)",
      "  --cors-origin <o>   Access-Control-Allow-Origin (default: *)",
      "  --quiet             print only the URL",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const { options, quiet, authFlag } = parseArgs(process.argv.slice(2));
  // The config file is read at the edge, not inside the resolvers, so an
  // embedder (or a test) gets a predictable server when it passes nothing.
  const config = loadConfig(process.env);
  const owner = options.owner ?? resolveOwnerName({ env: process.env, config });
  const auth = resolveAuthSwitch({
    flag: authFlag,
    env: process.env,
  });
  const running = await startServer({
    ...options,
    auth,
    openAccess:
      options.openAccess ??
      /^(1|true|yes)$/iu.test(process.env.UKB_OPEN_ACCESS ?? ""),
    allowImport:
      options.allowImport ??
      /^(1|true|yes)$/iu.test(process.env.UKB_ALLOW_IMPORT ?? ""),
    postgresUrl:
      options.postgresUrl ?? process.env.UKB_PG_URL ?? process.env.DATABASE_URL,
    owner,
  });

  if (quiet) {
    process.stdout.write(`${running.url}\n`);
  } else {
    process.stdout.write(
      [
        `using-kanban server listening on ${running.url}`,
        "",
        `  board      GET  /api/board`,
        `  cards      GET  /api/cards?state=open&assignee=me`,
        `  events     GET  /api/events            (SSE, live board)`,
        `  openapi    GET  /openapi.json`,
        "",
        `  store      ${running.handler.options.dir}/.ukb (${running.handler.options.storage})`,
        `  actor      ${running.handler.options.actor.type}/${running.handler.options.actor.name}`,
        ...(running.handler.options.docRoots.length > 0
          ? [`  docs       ${running.handler.options.docRoots.join(", ")}`]
          : []),
        "",
        "Mutations need the token: Authorization: Bearer <token>, or ?token=<token>",
        "Press Ctrl+C to stop.",
        "",
      ].join("\n"),
    );
  }

  const shutdown = (): void => {
    void running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  // A refused configuration carries EX_CONFIG (78); a real crash stays 1.
  const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
  process.exit(
    typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : 1,
  );
});
