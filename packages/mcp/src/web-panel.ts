import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type RunningServer } from "@wayblink/kanbanplus-server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ResolvedMcpOptions } from "./options.js";

function resolveWebUiDir(): string {
  const bundled = fileURLToPath(new URL("../web/index.html", import.meta.url));
  if (existsSync(bundled)) return dirname(bundled);
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("@wayblink/kanbanplus-web/dist/index.html"));
}

/** One local Web UI per MCP session, or the configured remote Web UI. */
export function registerWebPanel(
  server: McpServer,
  options: ResolvedMcpOptions,
): void {
  let running: Promise<RunningServer> | null = null;
  const onclose = server.server.onclose;
  server.server.onclose = () => {
    onclose?.();
    const pending = running;
    running = null;
    void pending?.then((web) => web.close()).catch(() => undefined);
  };

  server.registerTool(
    "kanban_web_url",
    {
      title: "Open full board",
      description: "Open the full using-kanban Web UI from the board panel.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => {
      try {
        if (options.server !== null) {
          return {
            content: [],
            structuredContent: { url: options.server, mode: "remote" },
          };
        }
        if (options.storage === "memory")
          throw new Error(
            "An in-memory board cannot be shared with a separate Web UI.",
          );
        if (running === null) {
          const uiDir = resolveWebUiDir();
          running = startServer({
            dir: options.dir,
            storage: options.storage,
            postgresUrl: options.postgresUrl,
            owner: options.owner,
            openAccess: options.openAccess,
            auth: options.auth,
            uiDir,
          });
        }
        const web = await running;
        return {
          content: [],
          structuredContent: { url: web.url, mode: "local" },
        };
      } catch (error) {
        running = null;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  );
}
