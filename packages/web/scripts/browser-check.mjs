#!/usr/bin/env node
/**
 * Zero-dependency browser check: drives headless Chrome over the DevTools
 * Protocol using Node's built-in WebSocket. No Playwright, no Puppeteer.
 *
 *   node scripts/browser-check.mjs [--url <url>] [--out <file>] [--width 1600]
 *
 * It screenshots the page, asserts the layout, exercises the card dialog and modal,
 * and prints any console errors.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "@wayblink/kanbanplus-server";

/**
 * The Chrome binary, resolved the same way on every platform: `CHROME_PATH`
 * (or `CHROME_BIN`) wins, then the macOS app, then whatever `google-chrome` /
 * `chromium` is on PATH — which is what the Linux CI runner ships. A hardcoded
 * macOS path is why this check could only ever have run on one laptop.
 */
function resolveChrome() {
  const explicit = process.env.CHROME_PATH ?? process.env.CHROME_BIN;
  if (explicit) return explicit;
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(mac)) return mac;
  for (const name of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    const found = spawnSync("which", [name], { encoding: "utf8" });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  throw new Error(
    "no Chrome found — install one or set CHROME_PATH (looked for the macOS app, google-chrome, chromium)",
  );
}

const CHROME = resolveChrome();
const DEBUG_PORT = 9222;

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
}

// Reusing whatever happens to listen on the default port makes the run
// non-deterministic (and token-less). Only reuse a server when --url is given.
const explicitUrl = args.includes("--url");
let url = flag("url", "http://127.0.0.1:48999/");
const out = flag("out", "/tmp/ukb-browser-check.png");
const width = Number(flag("width", "1600"));
const height = Number(flag("height", "1000"));

/* ------------------------------- cdp client ------------------------------ */

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.consoleErrors = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params ?? {});
      }
    };
  }

  static async connect(webSocketDebuggerUrl) {
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("websocket failed to open"));
    });
    return new Cdp(ws);
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
    });
  }

  on(method, listener) {
    const existing = this.listeners.get(method) ?? [];
    existing.push(listener);
    this.listeners.set(method, existing);
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      const description = details.exception?.description ?? details.text;
      throw new Error(`page js failed: ${description}`);
    }
    return result.result.value;
  }

  async clickCenter(selector) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) {
        // surface why: page errors, or simply nothing rendered
        return { missing: true, text: document.body.innerText.slice(0, 300) };
      }
      // Bring it into view first, the way a real click would. A page whose
      // container scrolls (the card dialog, a column) puts targets below the fold,
      // and a synthetic click at those coordinates lands on nothing — or on the
      // backdrop, which closes the very panel the next step reads.
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (box?.missing) {
      throw new Error(
        `no element for ${selector} — page says: ${JSON.stringify(box.text)}`,
      );
    }
    if (!box) throw new Error(`no element for ${selector}`);
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: box.x,
      y: box.y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: box.x,
      y: box.y,
      button: "left",
      clickCount: 1,
    });
  }

  async clickPoint(x, y) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  close() {
    this.ws.close();
  }
}

/* --------------------------------- main --------------------------------- */

async function main() {
  const profileDir = mkdtempSync(join(tmpdir(), "ukb-chrome-"));
  const chrome = spawn(CHROME, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--hide-scrollbars",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ]);
  chrome.stderr.on("data", () => undefined);

  const cleanup = () => {
    chrome.kill();
    try {
      rmSync(profileDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    } catch {
      // chrome may still be flushing its profile
    }
  };
  process.on("exit", cleanup);

  // If nothing is serving the UI, start a throwaway board so the check is
  // self-contained: `pnpm browser-check` works with zero setup.
  let server = null;
  let probeDir = null;
  let probeServer = null;
  let probeDir2 = null;
  if (!explicitUrl) {
    const dir = mkdtempSync(join(tmpdir(), "ukb-browser-board-"));
    probeDir = dir;
    // A document a note can link at, so the in-UI document viewer has something
    // real to read rather than a fixture.
    const docRoot = join(dir, "docs");
    mkdirSync(docRoot, { recursive: true });
    writeFileSync(
      join(docRoot, "rest-api.md"),
      [
        "# REST API design",
        "",
        "The board is **event-sourced**: every change appends an event.",
        "",
        "## Endpoints",
        "",
        "- `GET /api/board`",
        "- `POST /api/cards`",
        "",
        "| Method | Path |",
        "| --- | --- |",
        "| GET | /api/board |",
      ].join("\n"),
      "utf8",
    );
    server = await startServer({
      dir,
      uiDir: new URL("../src", import.meta.url).pathname,
      port: Number(new URL(url).port) || 48080,
      token: "browser-check",
      docRoots: [docRoot],
      // The browser has no identity picker any more — it acts as the server's
      // default actor, so the seeded cards must be created by that same name.
      actor: { name: "jyxc", type: "human" },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const created = [];
    for (const card of [
      {
        title: "Design the REST API",
        body: "AC: verified in a browser",
        reviewer: "jyxc",
      },
      {
        title: "Write the MCP tool descriptions",
        body: "AC: verified in a browser",
        reviewer: "jyxc",
      },
      {
        title: "project: web card",
        project: "web",
        subproject: "checkout",
        reviewer: "jyxc",
      },
      { title: "project: api card", project: "api", reviewer: "jyxc" },
    ]) {
      const response = await fetch(`${base}/api/cards?token=browser-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Actor-Name": "jyxc" },
        body: JSON.stringify(card),
      });
      created.push(await response.json());
    }
    const [api, mcp] = created;
    // A relation (card 2 waits on card 1) and a note pointing at the document
    // above — the two things the card dialog has to render from either end.
    await fetch(`${base}/api/cards/${mcp.card.id}/relate?token=browser-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Actor-Name": "jyxc" },
      body: JSON.stringify({ other: api.card.id, direction: "upstream" }),
    });
    await fetch(`${base}/api/cards/${api.card.id}/notes?token=browser-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Actor-Name": "jyxc" },
      body: JSON.stringify({
        text: "the REST design doc",
        url: "docs/rest-api.md",
      }),
    });
    // Enough finished cards to exercise the done-column preview, which is what
    // keeps a centralised board (dozens or hundreds of done cards) on one screen.
    for (let index = 0; index < 11; index += 1) {
      const created = await fetch(`${base}/api/cards?token=browser-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Actor-Name": "jyxc" },
        body: JSON.stringify({
          title: `finished card ${index + 1}`,
          project: index % 2 === 0 ? "web" : "api",
        }),
      }).then((response) => response.json());
      await fetch(
        `${base}/api/cards/${created.card.id}/done?token=browser-check`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Actor-Name": "jyxc",
          },
          body: "{}",
        },
      );
    }
    url = `${base}/?token=browser-check`;
  }

  try {
    // wait for the debugging endpoint
    let version = null;
    for (let attempt = 0; attempt < 40 && !version; attempt += 1) {
      try {
        version = await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/version`,
        ).then((r) => r.json());
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!version) throw new Error("chrome did not expose a debugging endpoint");

    const targets = await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`,
    ).then((r) => r.json());
    const page = targets.find((target) => target.type === "page");
    if (!page) throw new Error("no page target");

    const cdp = await Cdp.connect(page.webSocketDebuggerUrl);

    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        cdp.consoleErrors.push(
          params.args.map((arg) => arg.value ?? arg.description).join(" "),
        );
      }
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
      cdp.consoleErrors.push(params.exceptionDetails.text);
    });

    const loaded = new Promise((resolve) =>
      cdp.on("Page.loadEventFired", resolve),
    );
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url });
    await Promise.race([
      loaded,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("page never loaded")), 15000),
      ),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 600));

    /* ---------------------------- assertions ---------------------------- */

    const report = [];
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const pageToken = new URL(url).searchParams.get("token") ?? "";
    const apiUrl = (path) => {
      const endpoint = new URL(path, url);
      if (pageToken) endpoint.searchParams.set("token", pageToken);
      return endpoint;
    };
    const waitUntil = async (probe, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      let value = await probe();
      while (!value && Date.now() < deadline) {
        await pause(100);
        value = await probe();
      }
      return value;
    };
    const readFilterUi = async () =>
      JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          q: document.getElementById("filter-q").value,
          project: document.getElementById("filter-project").value,
          subproject: document.getElementById("filter-subproject").value,
          subprojectDisabled: document.getElementById("filter-subproject").disabled,
          assignee: document.getElementById("filter-assignee").value,
          reviewer: document.getElementById("filter-reviewer").value,
          projectOptions: [...document.querySelectorAll("#filter-project option")].map((o) => o.value),
          subprojectOptions: [...document.querySelectorAll("#filter-subproject option")].map((o) => o.value),
          assigneeOptions: [...document.querySelectorAll("#filter-assignee option")].map((o) => o.value),
          reviewerOptions: [...document.querySelectorAll("#filter-reviewer option")].map((o) => o.value),
          cards: [...document.querySelectorAll(".card-title")].map((e) => e.textContent),
          hash: window.location.hash,
          boardVisible: document.querySelector("#board").hidden === false,
          loading: Boolean(document.querySelector("#board .board-status")),
        })`),
      );

    // The home page is the board: a tool people open every day should not land
    // on its own manual.
    const home = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        hash: window.location.hash,
        boardVisible: getComputedStyle(document.querySelector('#board')).display !== 'none',
        docsHidden: getComputedStyle(document.querySelector('#docs')).display === 'none',
        active: document.querySelector('.nav-link.active')?.dataset.route ?? '',
        nav: [...document.querySelectorAll('.nav-link')].map((a) => a.dataset.route),
      })`),
    );
    report.push([
      "the empty hash lands on the board",
      home.boardVisible && home.docsHidden && home.active === "board",
      `hash="${home.hash}" · nav=${home.nav.join(" / ")}`,
    ]);
    report.push([
      "the nav runs board, insights, events, docs",
      home.nav.join(",") === "board,insights,events,docs",
      home.nav.join(" / "),
    ]);

    // start on the board view for the board assertions below
    await cdp.send("Page.navigate", { url: `${url}#/board` });
    await new Promise((resolve) => setTimeout(resolve, 600));

    const phantom = await cdp.evaluate(`(() => {
      const hidden = [];
      for (const selector of ['#card-page', '#modal', '#modal-backdrop']) {
        const el = document.querySelector(selector);
        hidden.push([selector, getComputedStyle(el).display]);
      }
      return hidden;
    })()`);
    report.push([
      "hidden panels are display:none",
      phantom.every(([, display]) => display === "none"),
      phantom,
    ]);

    const layout = await cdp.evaluate(`(() => {
      const board = document.querySelector('#board');
      const columns = [...document.querySelectorAll('.column')];
      return {
        viewport: window.innerWidth,
        boardWidth: Math.round(board.getBoundingClientRect().width),
        columns: columns.length,
        columnTops: columns.map((c) => Math.round(c.getBoundingClientRect().top)),
        columnWidths: columns.map((c) => Math.round(c.getBoundingClientRect().width)),
        cards: document.querySelectorAll('.card').length,
      };
    })()`);
    const fillsWidth = layout.boardWidth >= layout.viewport - 2;
    report.push([
      "board fills the viewport",
      fillsWidth,
      `viewport ${layout.viewport}px, board ${layout.boardWidth}px, ${layout.columns} columns ${JSON.stringify(layout.columnWidths)}`,
    ]);
    report.push([
      "five columns rendered",
      layout.columns === 5,
      `${layout.columns} columns, ${layout.cards} cards`,
    ]);
    // Every state is a column in one row; a hardcoded grid count let the fifth
    // wrap to a second row, which no other check here noticed.
    report.push([
      "columns share one row",
      new Set(layout.columnTops).size === 1,
      `tops=${JSON.stringify(layout.columnTops)}`,
    ]);

    // open a card page with a real mouse click
    await cdp.clickCenter(".card");
    let pageReady = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      pageReady = await cdp.evaluate(
        `document.querySelector('#card-page .dialog-head h2') !== null`,
      );
      if (pageReady) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const cardPage = await cdp.evaluate(`(() => {
      const el = document.querySelector('#card-page');
      const r = el.getBoundingClientRect();
      return {
        display: getComputedStyle(el).display,
        width: Math.round(r.width),
        viewport: window.innerWidth,
        boardHidden: getComputedStyle(document.querySelector('#board')).display === 'none',
        hash: location.hash,
        columns: getComputedStyle(el.querySelector('.dialog-columns')).gridTemplateColumns,
        heading: el.querySelector('.dialog-head h2')?.textContent ?? '',
        hasHistory: el.querySelectorAll('.history li').length > 0,
        historyItems: el.querySelectorAll('.history li').length,
        hasBack: [...el.querySelectorAll('.dialog-head button')].some((b) => b.textContent.includes('←')),
        hasCopy: [...el.querySelectorAll('.dialog-head button')].some((b) => /copy|复制/i.test(b.textContent)),
      };
    })()`);
    const pageWide = cardPage.width / cardPage.viewport;
    report.push([
      "a card opens as its own page with a shareable hash",
      pageReady &&
        cardPage.display !== "none" &&
        cardPage.boardHidden &&
        cardPage.heading.length > 0 &&
        cardPage.hasHistory &&
        cardPage.hash.startsWith("#/card/") &&
        pageWide > 0.6 &&
        cardPage.hasBack &&
        cardPage.hasCopy &&
        // Two columns — the page is wide enough that one would stretch.
        cardPage.columns.split(" ").length === 2,
      `"${cardPage.heading}" · hash=${cardPage.hash} · ${cardPage.width}px of ${cardPage.viewport} (${Math.round(pageWide * 100)}%) · columns=${cardPage.columns} · ${cardPage.historyItems} history entries · back=${cardPage.hasBack} copy=${cardPage.hasCopy}`,
    ]);

    const deleteAction = await cdp.evaluate(`(() => {
        const foot = document.querySelector('#card-page .dialog-foot');
        const buttons = [...foot.querySelectorAll('button')];
        const del = buttons.find((b) => /delete|删除/i.test(b.textContent));
        const claim = buttons.find((b) => /claim|认领/i.test(b.textContent));
        const group = foot.querySelector('.actions');
        if (!del || !claim || !group) return { found: false };
        return {
          found: true,
          label: del.textContent.trim(),
          grouped: del.parentElement === group && claim.parentElement === group,
          rightOfClaim:
            del.getBoundingClientRect().left >=
            claim.getBoundingClientRect().left,
          groups: foot.querySelectorAll('.actions').length,
        };
      })()`);
    report.push([
      "delete is one word in the right-hand action group",
      deleteAction.found &&
        (deleteAction.label === "Delete" || deleteAction.label === "删除") &&
        deleteAction.grouped &&
        deleteAction.rightOfClaim &&
        deleteAction.groups === 1,
      JSON.stringify(deleteAction),
    ]);

    // escape leaves the page and returns to the board
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    let backOnBoard = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      backOnBoard = await cdp.evaluate(
        `getComputedStyle(document.querySelector('#card-page')).display === 'none' && document.querySelector('#board').hidden === false`,
      );
      if (backOnBoard) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const closed = await cdp.evaluate(
      `JSON.stringify({ page: getComputedStyle(document.querySelector('#card-page')).display, hash: location.hash })`,
    );
    report.push([
      "Escape closes the card page and returns to the board",
      backOnBoard,
      closed,
    ]);

    // A shared link must work cold: open the card page without visiting the
    // board first, so it never has to download the whole board to know a title.
    await cdp.send("Page.navigate", { url: `${url}#/card/1` });
    let directReady = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      directReady = await cdp.evaluate(
        `(document.querySelector('#card-page .dialog-head h2')?.textContent ?? '').startsWith('#1 ')`,
      );
      if (directReady) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const direct = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        hash: location.hash,
        boardHidden: getComputedStyle(document.querySelector('#board')).display === 'none',
        heading: document.querySelector('#card-page .dialog-head h2')?.textContent ?? '',
      })`),
    );
    report.push([
      "a shared card link opens the card page directly",
      directReady && direct.boardHidden && direct.hash === "#/card/1",
      `hash=${direct.hash} · boardHidden=${direct.boardHidden} · "${direct.heading}"`,
    ]);

    /* ---------------------------- languages ------------------------------ */

    const clickLang = async (lang) => {
      const box = await cdp.evaluate(`(() => {
        const b = document.querySelector('.lang-option[data-lang="${lang}"]');
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await cdp.clickPoint(box.x, box.y);
      await new Promise((resolve) => setTimeout(resolve, 900));
    };

    // start on the board so column and drawer labels are in play
    await cdp.send("Page.navigate", { url: `${url}#/board` });
    await new Promise((resolve) => setTimeout(resolve, 700));

    const langState = async () =>
      JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          lang: document.documentElement.lang,
          active: document.querySelector('.lang-option.active')?.dataset.route ?? document.querySelector('.lang-option.active')?.dataset.lang,
          columns: [...document.querySelectorAll('.column-header .column-label')].map((e) => e.textContent),
          searchPlaceholder: document.getElementById('filter-q').placeholder,
          newCard: document.getElementById('new-card').textContent,
        })`),
      );

    await clickLang("en");
    const en = await langState();
    report.push([
      "English board labels",
      en.columns.join(",") === "Todo,Doing,Review,Done,Someday" &&
        en.active === "en" &&
        en.lang === "en",
      `columns=${en.columns.join("/")} · search="${en.searchPlaceholder}" · ${en.newCard}`,
    ]);

    await clickLang("zh");
    const zh = await langState();
    report.push([
      "Chinese board labels",
      zh.columns.join(",") === "待办,进行中,审查中,已完成,搁置" &&
        zh.active === "zh" &&
        zh.lang === "zh-CN",
      `columns=${zh.columns.join("/")} · search="${zh.searchPlaceholder}" · ${zh.newCard}`,
    ]);

    // the choice must survive a reload
    await cdp.send("Page.navigate", { url: `${url}#/board` });
    await new Promise((resolve) => setTimeout(resolve, 900));
    const persisted = await langState();
    report.push([
      "language persists across reloads",
      persisted.active === "zh" && persisted.lang === "zh-CN",
      `active=${persisted.active} · lang=${persisted.lang}`,
    ]);

    // back to English for the remaining board assertions
    await clickLang("en");
    await cdp.send("Page.navigate", { url });
    await new Promise((resolve) => setTimeout(resolve, 700));

    /* ------------------------------ projects ----------------------------- */

    // the language block above navigates back to the docs home
    await cdp.send("Page.navigate", { url: `${url}#/board` });
    await new Promise((resolve) => setTimeout(resolve, 900));

    const projectUi = async () =>
      JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          cards: [...document.querySelectorAll(".card-title")].map((e) => e.textContent),
          scopes: [...document.querySelectorAll(".card-scope")].map((e) => e.textContent),
          options: [...document.querySelectorAll("#filter-project option")].map((o) => o.textContent),
        })`),
      );

    const all = await projectUi();
    report.push([
      "card scopes and filter options render",
      all.cards.length === 12 &&
        all.scopes.length === 10 &&
        all.scopes.some((scope) => scope.includes("sub:checkout")) &&
        all.options.includes("web") &&
        all.options.includes("api"),
      `${all.cards.length} cards · ${all.scopes.length} scopes · options=${all.options.join("/")}`,
    ]);

    const initialSubproject = await readFilterUi();
    report.push([
      "subproject filter is disabled until a project is chosen",
      initialSubproject.subprojectDisabled &&
        initialSubproject.subproject === "" &&
        initialSubproject.subprojectOptions.length === 1 &&
        initialSubproject.subprojectOptions[0] === "",
      `disabled=${initialSubproject.subprojectDisabled} · subproject=${JSON.stringify(initialSubproject.subproject)} · options=${initialSubproject.subprojectOptions.join("/")}`,
    ]);

    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-project");
      s.value = "web";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const webOnly = await projectUi();
    report.push([
      "project filter narrows the board",
      // every surviving card is a web card, and nothing from api survives
      webOnly.cards.length > 1 &&
        webOnly.cards.every((title) => !title.includes("project: api")) &&
        webOnly.scopes.every((scope) => scope.startsWith("project:web")),
      `cards=${webOnly.cards.join("/")}`,
    ]);

    // the dropdown still lists every project while a filter is active
    report.push([
      "project options survive the filter",
      webOnly.options.includes("api") && webOnly.options.includes("web"),
      `options=${webOnly.options.join("/")}`,
    ]);

    // A direction is scoped to its repository: web offers checkout, nothing else.
    const subprojectUi = async () =>
      JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          options: [...document.querySelectorAll("#filter-subproject option")].map((o) => o.textContent),
          value: document.getElementById("filter-subproject").value,
          disabled: document.getElementById("filter-subproject").disabled,
          cards: [...document.querySelectorAll(".card-title")].map((e) => e.textContent),
        })`),
      );
    const directions = await subprojectUi();
    report.push([
      "subproject options follow the selected project",
      directions.options.includes("checkout") &&
        directions.value === "" &&
        directions.options.length === 2,
      `options=${directions.options.join("/")}`,
    ]);

    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-subproject");
      s.value = "checkout";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const directionOnly = await subprojectUi();
    report.push([
      "subproject filter narrows to the direction",
      directionOnly.cards.length === 1 &&
        directionOnly.cards[0] === "project: web card",
      `cards=${directionOnly.cards.join("/")}`,
    ]);

    const scopedHash = await cdp.evaluate("window.location.hash");
    report.push([
      "active board filters are carried in the hash",
      scopedHash === "#/board?project=web&subproject=checkout",
      `hash=${scopedHash}`,
    ]);
    report.push([
      "choosing a project enables only its directions and narrows the result",
      directions.disabled === false &&
        directions.value === "" &&
        directions.options.length === 2 &&
        directions.options.includes("checkout") &&
        directionOnly.cards.length === 1 &&
        directionOnly.cards[0] === "project: web card" &&
        scopedHash === "#/board?project=web&subproject=checkout",
      `disabled=${directions.disabled} · options=${directions.options.join("/")} · cards=${directionOnly.cards.join("/")} · hash=${scopedHash}`,
    ]);

    // Clicking the empty space around a card is a way back, and the board it
    // came from is still filtered.
    await cdp.clickCenter(".card");
    let scopedCardReady = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      scopedCardReady = await cdp.evaluate(
        `document.querySelector('#card-page .dialog-head h2') !== null`,
      );
      if (scopedCardReady) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // A click inside the page must not close it.
    await cdp.clickCenter("#card-page .dialog-head h2");
    await new Promise((resolve) => setTimeout(resolve, 250));
    const clickInsideStayed = await cdp.evaluate(
      `getComputedStyle(document.querySelector('#card-page')).display !== 'none' && window.location.hash.startsWith('#/card/')`,
    );
    const cardGutter = await cdp.evaluate(`(() => {
      const r = document.querySelector('#card-page').getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(innerWidth - r.right) };
    })()`);
    // Use the wider gutter so local runs with narrower windows still land on
    // the background rather than on the card.
    const outsideX =
      cardGutter.left >= cardGutter.right
        ? Math.max(1, Math.floor(cardGutter.left / 2))
        : width - Math.max(1, Math.floor(cardGutter.right / 2));
    await cdp.clickPoint(outsideX, Math.round(height / 2));
    let outsideClosed = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      outsideClosed = await cdp.evaluate(
        `getComputedStyle(document.querySelector('#card-page')).display === 'none' && document.querySelector('#board').hidden === false`,
      );
      if (outsideClosed) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    let restoredAfterOutside = {
      project: "",
      subproject: "",
      cards: [],
      hash: "",
    };
    if (outsideClosed) {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        restoredAfterOutside = JSON.parse(
          await cdp.evaluate(`JSON.stringify({
            project: document.getElementById("filter-project").value,
            subproject: document.getElementById("filter-subproject").value,
            cards: [...document.querySelectorAll(".card-title")].map((e) => e.textContent),
            hash: window.location.hash,
          })`),
        );
        if (restoredAfterOutside.project === "web") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    report.push([
      "clicking outside the card closes it and keeps the filters",
      scopedCardReady &&
        clickInsideStayed &&
        outsideClosed &&
        restoredAfterOutside.project === "web" &&
        restoredAfterOutside.subproject === "checkout" &&
        restoredAfterOutside.cards.length === 1 &&
        restoredAfterOutside.hash === "#/board?project=web&subproject=checkout",
      `insideStayed=${clickInsideStayed} · closed=${outsideClosed} · project=${restoredAfterOutside.project} · subproject=${restoredAfterOutside.subproject} · cards=${restoredAfterOutside.cards.join("/")} · hash=${restoredAfterOutside.hash}`,
    ]);

    // A dismissal is a primary-button click that starts and ends on the
    // background. Cancel, blur, right-click and either direction of a drag
    // across the card edge must leave the card open.
    const pointer = (type, x, y, button = "left") =>
      cdp.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button,
        buttons: type === "mouseReleased" ? 0 : button === "right" ? 2 : 1,
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
    await cdp.clickCenter(".card");
    const guardCardReady = await waitUntil(() =>
      cdp.evaluate(
        `document.querySelector('#card-page .dialog-head h2') !== null`,
      ),
    );
    const guard = JSON.parse(
      await cdp.evaluate(`JSON.stringify((() => {
        const r = document.querySelector("#card-page").getBoundingClientRect();
        const wideLeft = r.left >= innerWidth - r.right;
        const bgX = wideLeft
          ? Math.max(1, Math.floor(r.left / 2))
          : innerWidth - Math.max(1, Math.floor((innerWidth - r.right) / 2));
        const heading = document.querySelector("#card-page .dialog-head h2").getBoundingClientRect();
        return {
          bgX,
          bgY: Math.round(innerHeight / 2),
          cardX: heading.left + heading.width / 2,
          cardY: heading.top + heading.height / 2,
        };
      })())`),
    );
    const cardStillOpen = async () =>
      cdp.evaluate(
        `window.location.hash.startsWith('#/card/') && getComputedStyle(document.querySelector('#card-page')).display !== 'none'`,
      );
    const clickBackground = async () =>
      cdp.evaluate(`(() => {
        const el = document.elementFromPoint(${guard.bgX}, ${guard.bgY});
        el?.dispatchEvent(new MouseEvent("click", {
          bubbles: true,
          button: 0,
          clientX: ${guard.bgX},
          clientY: ${guard.bgY},
        }));
      })()`);
    // A press belongs to one pointer. Releasing or clicking with another
    // pointer id must not turn it into a backdrop dismissal.
    const otherPointerClick = async (downId, upId, clickId) =>
      cdp.evaluate(`(() => {
        const el = document.elementFromPoint(${guard.bgX}, ${guard.bgY});
        const init = (pointerId) => ({
          bubbles: true,
          button: 0,
          isPrimary: true,
          pointerId,
          clientX: ${guard.bgX},
          clientY: ${guard.bgY},
        });
        el.dispatchEvent(new PointerEvent("pointerdown", init(${downId})));
        el.dispatchEvent(new PointerEvent("pointerup", init(${upId})));
        el.dispatchEvent(new PointerEvent("click", init(${clickId})));
      })()`);

    await pointer("mousePressed", guard.bgX, guard.bgY);
    await cdp.evaluate(
      `document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }))`,
    );
    await pointer("mouseReleased", guard.bgX, guard.bgY);
    await pause(150);
    await clickBackground();
    const afterCancel = await cardStillOpen();

    await pointer("mousePressed", guard.bgX, guard.bgY);
    await cdp.evaluate(`window.dispatchEvent(new Event("blur"))`);
    await pointer("mouseReleased", guard.bgX, guard.bgY);
    await pause(150);
    await clickBackground();
    const afterBlur = await cardStillOpen();

    await cdp.evaluate(
      `window.addEventListener("contextmenu", (event) => event.preventDefault(), { once: true })`,
    );
    await pointer("mousePressed", guard.bgX, guard.bgY, "right");
    await pointer("mouseReleased", guard.bgX, guard.bgY, "right");
    await pause(150);
    const afterRightClick = await cardStillOpen();

    await pointer("mousePressed", guard.bgX, guard.bgY);
    await pointer("mouseMoved", guard.cardX, guard.cardY);
    await pointer("mouseReleased", guard.cardX, guard.cardY);
    await pause(150);
    const afterBackgroundToCard = await cardStillOpen();

    // Selecting text inside the card and releasing over the margin is not a
    // click on the background.
    await pointer("mousePressed", guard.cardX, guard.cardY);
    await pointer("mouseMoved", guard.bgX, guard.bgY);
    await pointer("mouseReleased", guard.bgX, guard.bgY);
    await pause(150);
    const afterCardToBackground = await cardStillOpen();

    await otherPointerClick(7, 8, 8);
    const afterOtherPointerUp = await cardStillOpen();

    await otherPointerClick(7, 7, 8);
    await pause(150);
    const afterOtherPointerClick = await cardStillOpen();

    await cdp.clickPoint(guard.bgX, guard.bgY);
    let afterNormalClose = { onBoard: false, hash: "" };
    for (let attempt = 0; attempt < 40; attempt += 1) {
      afterNormalClose = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          onBoard: getComputedStyle(document.querySelector('#card-page')).display === 'none' && document.querySelector('#board').hidden === false,
          hash: window.location.hash,
        })`),
      );
      if (afterNormalClose.onBoard) break;
      await pause(100);
    }
    report.push([
      "only a primary click that starts and ends on the background closes the card",
      guardCardReady &&
        afterCancel &&
        afterBlur &&
        afterRightClick &&
        afterBackgroundToCard &&
        afterCardToBackground &&
        afterOtherPointerUp &&
        afterOtherPointerClick &&
        afterNormalClose.onBoard,
      `cancel=${afterCancel} · blur=${afterBlur} · right=${afterRightClick} · bg→card=${afterBackgroundToCard} · card→bg=${afterCardToBackground} · otherUp=${afterOtherPointerUp} · otherClick=${afterOtherPointerClick} · normalClose=${afterNormalClose.onBoard}`,
    ]);

    // The browser's own Back button must restore the same filtered board.
    await cdp.clickCenter(".card");
    let backCardReady = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      backCardReady = await cdp.evaluate(
        `document.querySelector('#card-page .dialog-head h2') !== null`,
      );
      if (backCardReady) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await cdp.evaluate("history.back()");
    let afterBack = {
      onBoard: false,
      project: "",
      subproject: "",
      hash: "",
    };
    for (let attempt = 0; attempt < 50; attempt += 1) {
      afterBack = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          onBoard: getComputedStyle(document.querySelector('#card-page')).display === 'none' && document.querySelector('#board').hidden === false,
          project: document.getElementById("filter-project").value,
          subproject: document.getElementById("filter-subproject").value,
          hash: window.location.hash,
        })`),
      );
      if (afterBack.onBoard && afterBack.project === "web") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    report.push([
      "browser Back restores the filtered board",
      backCardReady &&
        afterBack.onBoard &&
        afterBack.project === "web" &&
        afterBack.subproject === "checkout" &&
        afterBack.hash === "#/board?project=web&subproject=checkout",
      `onBoard=${afterBack.onBoard} · project=${afterBack.project} · subproject=${afterBack.subproject} · hash=${afterBack.hash}`,
    ]);

    // The origin lives on the card's own history entry. Changing the board
    // while the card is in the past must not rewrite where Forward's card
    // returns: Back → Forward still comes back to the filter it was opened
    // from, even though Forward never calls openCard().
    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-project");
      s.value = "";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let beforeForward = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        beforeForward.hash === "#/board" &&
        beforeForward.cards.length === 12 &&
        !beforeForward.loading
      ) {
        break;
      }
      await pause(100);
      beforeForward = await readFilterUi();
    }
    await cdp.evaluate("history.forward()");
    const forwardCardReady = await waitUntil(() =>
      cdp.evaluate(
        `window.location.hash.startsWith("#/card/") && document.querySelector('#card-page .dialog-head h2') !== null`,
      ),
    );
    const forwardReturnHash = await cdp.evaluate(
      "window.history.state?.cardReturnHash ?? ''",
    );
    await cdp.clickPoint(guard.bgX, guard.bgY);
    let afterForwardClose = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        afterForwardClose.boardVisible &&
        afterForwardClose.hash === "#/board?project=web&subproject=checkout" &&
        afterForwardClose.project === "web" &&
        afterForwardClose.subproject === "checkout" &&
        afterForwardClose.cards.length === 1 &&
        !afterForwardClose.loading
      ) {
        break;
      }
      await pause(100);
      afterForwardClose = await readFilterUi();
    }
    report.push([
      "a forward-revisited card returns to the filter it was opened from",
      beforeForward.hash === "#/board" &&
        beforeForward.cards.length === 12 &&
        forwardCardReady &&
        forwardReturnHash === "#/board?project=web&subproject=checkout" &&
        afterForwardClose.boardVisible &&
        afterForwardClose.hash === "#/board?project=web&subproject=checkout" &&
        afterForwardClose.project === "web" &&
        afterForwardClose.subproject === "checkout" &&
        afterForwardClose.cards.length === 1 &&
        afterForwardClose.cards[0] === "project: web card",
      `beforeForward=${beforeForward.hash} (${beforeForward.cards.length} cards) · forwardCard=${forwardCardReady} · entryOrigin=${forwardReturnHash} · returned=${afterForwardClose.hash} (${afterForwardClose.cards.length} cards) · project=${afterForwardClose.project} · subproject=${afterForwardClose.subproject}`,
    ]);

    // clear it again so the rest of the check sees the whole board; changing
    // the project also resets the direction.
    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-project");
      s.value = "";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let anyProjectSubproject = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        anyProjectSubproject.hash === "#/board" &&
        anyProjectSubproject.cards.length === 12 &&
        !anyProjectSubproject.loading
      ) {
        break;
      }
      await pause(100);
      anyProjectSubproject = await readFilterUi();
    }
    const reset = anyProjectSubproject.subproject;
    report.push([
      "changing the project clears the direction filter",
      reset === "",
      `subproject=${JSON.stringify(reset)}`,
    ]);

    // A project without any direction has nothing to pick, so the direction
    // control stays disabled and no stale value is carried into the hash.
    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-project");
      s.value = "api";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let apiSubproject = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        apiSubproject.hash === "#/board?project=api" &&
        apiSubproject.cards.includes("project: api card") &&
        !apiSubproject.cards.includes("project: web card") &&
        !apiSubproject.loading
      ) {
        break;
      }
      await pause(100);
      apiSubproject = await readFilterUi();
    }
    report.push([
      "any project or a directionless project leaves no selectable or orphan subproject",
      anyProjectSubproject.subproject === "" &&
        anyProjectSubproject.subprojectDisabled &&
        anyProjectSubproject.subprojectOptions.length === 1 &&
        anyProjectSubproject.hash === "#/board" &&
        apiSubproject.subproject === "" &&
        apiSubproject.subprojectDisabled &&
        apiSubproject.subprojectOptions.length === 1 &&
        apiSubproject.hash === "#/board?project=api" &&
        apiSubproject.cards.includes("project: api card") &&
        !apiSubproject.cards.includes("project: web card"),
      `any=${JSON.stringify(anyProjectSubproject.subproject)}/${anyProjectSubproject.subprojectDisabled}/${anyProjectSubproject.hash} · api=${JSON.stringify(apiSubproject.subproject)}/${apiSubproject.subprojectDisabled}/${apiSubproject.hash} · cards=${apiSubproject.cards.join("/")}`,
    ]);
    await cdp.evaluate(`(() => {
      const s = document.getElementById("filter-project");
      s.value = "";
      s.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitUntil(async () => {
      const ui = await readFilterUi();
      return ui.hash === "#/board" && ui.cards.length === 12 && !ui.loading;
    });

    /* ------------------------- deep-linked filters ------------------------ */

    // The reload/delete regression below depends on a dedicated card seeded on
    // this run's own temporary board. --url targets a board the script did not
    // create, so never POST a fixture card to it.
    if (!explicitUrl) {
      // A dedicated card carries all four dropdown values plus a search term, so
      // the reload below can assert every filter at once. The delete regression
      // removes it again, leaving the rest of the fixture unchanged.
      const filterTargetTitle = "reload: filter target";
      const filterTarget = await fetch(apiUrl("/api/cards"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: filterTargetTitle,
          project: "web",
          subproject: "checkout",
          assignee: "alice",
          reviewer: "bob",
        }),
      }).then((response) => response.json());
      const createdCardId = filterTarget?.card?.id;
      if (!Number.isInteger(createdCardId)) {
        throw new Error(
          `could not seed the deep-link filter card: ${JSON.stringify(filterTarget)}`,
        );
      }
      const filterHash =
        "#/board?q=reload&project=web&subproject=checkout&assignee=alice&reviewer=bob";

      await cdp.send("Page.navigate", { url: `${url}${filterHash}` });
      await pause(300);
      // A real reload starts with empty cards and projects: this is the cold-load
      // path that used to drop four filters before the first board request.
      await cdp.send("Page.reload");
      await pause(500);
      let reloadedFilters = await readFilterUi();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (!reloadedFilters.loading && reloadedFilters.cards.length > 0) break;
        await pause(100);
        reloadedFilters = await readFilterUi();
      }
      report.push([
        "a cold reload keeps every filter, its selected option and the result",
        reloadedFilters.q === "reload" &&
          reloadedFilters.project === "web" &&
          reloadedFilters.subproject === "checkout" &&
          reloadedFilters.assignee === "alice" &&
          reloadedFilters.reviewer === "bob" &&
          reloadedFilters.projectOptions.includes("web") &&
          reloadedFilters.subprojectOptions.includes("checkout") &&
          reloadedFilters.assigneeOptions.includes("alice") &&
          reloadedFilters.reviewerOptions.includes("bob") &&
          reloadedFilters.cards.length === 1 &&
          reloadedFilters.cards[0] === filterTargetTitle &&
          reloadedFilters.hash === filterHash &&
          reloadedFilters.boardVisible,
        `q=${reloadedFilters.q} · project=${reloadedFilters.project} · subproject=${reloadedFilters.subproject} · assignee=${reloadedFilters.assignee} · reviewer=${reloadedFilters.reviewer} · cards=${reloadedFilters.cards.join("/")} · hash=${reloadedFilters.hash}`,
      ]);

      // Delete that only match through the card page. Its filters must survive
      // the empty result, with the four selects still showing the chosen values.
      // Open the card by its exact id, never by position in the column.
      await cdp.clickCenter(`.card[data-card-id="${createdCardId}"]`);
      const expectedCardHeading = `#${createdCardId} ${filterTargetTitle}`;
      const expectedCardHash = `#/card/${createdCardId}`;
      const filterCardReady = await waitUntil(() =>
        cdp.evaluate(
          `window.location.hash === ${JSON.stringify(expectedCardHash)} &&
          document.querySelector('#card-page .dialog-head h2')?.textContent === ${JSON.stringify(expectedCardHeading)}`,
        ),
      );
      // Reload the detail page before deleting: its live board filter starts
      // empty, while the filtered origin survives on the history entry.
      await cdp.send("Page.reload");
      await pause(500);
      const reloadedCardReady = await waitUntil(() =>
        cdp.evaluate(
          `window.location.hash === ${JSON.stringify(expectedCardHash)} &&
          document.querySelector('#card-page .dialog-head h2')?.textContent === ${JSON.stringify(expectedCardHeading)}`,
        ),
      );
      const reloadedReturnHash = await cdp.evaluate(
        "window.history.state?.cardReturnHash ?? ''",
      );
      report.push([
        "reloading a card page restores its filtered board origin",
        filterCardReady &&
          reloadedCardReady &&
          reloadedReturnHash === filterHash,
        `cardOpen=${filterCardReady} · reloaded=${reloadedCardReady} · origin=${reloadedReturnHash}`,
      ]);
      // HARD GUARD: after the reload and before overriding confirm or clicking
      // Delete, prove this is the card the script just created — exact route,
      // exact id, exact title. On any mismatch abort; never fall back to
      // deleting whatever is open.
      const deleteTarget = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        hash: window.location.hash,
        heading: document.querySelector('#card-page .dialog-head h2')?.textContent ?? '',
      })`),
      );
      if (
        deleteTarget.hash !== expectedCardHash ||
        deleteTarget.heading !== expectedCardHeading
      ) {
        throw new Error(
          `refusing to delete: expected ${expectedCardHash} "${expectedCardHeading}" but got ${deleteTarget.hash} "${deleteTarget.heading}"`,
        );
      }
      await cdp.evaluate(`(() => {
      window.__browserCheckConfirm = window.confirm;
      window.confirm = () => true;
    })()`);
      await cdp.clickCenter("#card-page .actions button.danger");
      await pause(400);
      await cdp.evaluate(`(() => {
      if (window.__browserCheckConfirm) window.confirm = window.__browserCheckConfirm;
      delete window.__browserCheckConfirm;
    })()`);
      let emptiedFilters = await readFilterUi();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (
          emptiedFilters.boardVisible &&
          !emptiedFilters.loading &&
          emptiedFilters.cards.length === 0 &&
          emptiedFilters.hash.startsWith("#/board")
        ) {
          break;
        }
        await pause(100);
        emptiedFilters = await readFilterUi();
      }
      report.push([
        "deleting the only match keeps every filter and shows an empty result",
        filterCardReady &&
          reloadedCardReady &&
          reloadedReturnHash === filterHash &&
          emptiedFilters.q === "reload" &&
          emptiedFilters.project === "web" &&
          emptiedFilters.subproject === "checkout" &&
          emptiedFilters.assignee === "alice" &&
          emptiedFilters.reviewer === "bob" &&
          emptiedFilters.projectOptions.includes("web") &&
          emptiedFilters.subprojectOptions.includes("checkout") &&
          emptiedFilters.assigneeOptions.includes("alice") &&
          emptiedFilters.reviewerOptions.includes("bob") &&
          emptiedFilters.cards.length === 0 &&
          emptiedFilters.hash === filterHash &&
          emptiedFilters.boardVisible,
        `cardOpen=${filterCardReady} · reloaded=${reloadedCardReady} · origin=${reloadedReturnHash} · q=${emptiedFilters.q} · project=${emptiedFilters.project} · subproject=${emptiedFilters.subproject} · assignee=${emptiedFilters.assignee} · reviewer=${emptiedFilters.reviewer} · cards=${emptiedFilters.cards.join("/")} · hash=${emptiedFilters.hash}`,
      ]);
    } else {
      report.push([
        "the deep-link filter fixture is not created when --url targets an existing board",
        true,
        "--url given · no fixture card POSTed",
      ]);
    }

    // Clearing by hand brings the whole board back.
    await cdp.evaluate(`(() => {
      const choose = (id, value, type) => {
        const el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event(type, { bubbles: true }));
      };
      choose("filter-project", "", "change");
      choose("filter-subproject", "", "change");
      choose("filter-assignee", "", "change");
      choose("filter-reviewer", "", "change");
      choose("filter-q", "", "input");
    })()`);
    let clearedFilters = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (!clearedFilters.loading && clearedFilters.cards.length === 12) break;
      await pause(100);
      clearedFilters = await readFilterUi();
    }
    report.push([
      "clearing the kept filters by hand restores the whole board",
      clearedFilters.q === "" &&
        clearedFilters.project === "" &&
        clearedFilters.subproject === "" &&
        clearedFilters.assignee === "" &&
        clearedFilters.reviewer === "" &&
        clearedFilters.projectOptions.includes("web") &&
        clearedFilters.projectOptions.includes("api") &&
        clearedFilters.cards.length === 12 &&
        clearedFilters.hash === "#/board",
      `q=${JSON.stringify(clearedFilters.q)} · project=${clearedFilters.project} · subproject=${clearedFilters.subproject} · assignee=${clearedFilters.assignee} · reviewer=${clearedFilters.reviewer} · cards=${clearedFilters.cards.length} · hash=${clearedFilters.hash}`,
    ]);

    // Opening a link with a direction but no project is not a valid scope. The
    // reader gets the whole board, the control state is cleared, and the URL
    // is normalized instead of keeping the orphan around for the next reload.
    await cdp.send("Page.navigate", {
      url: `${url}#/board?subproject=checkout`,
    });
    let orphanSubproject = await readFilterUi();
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (
        orphanSubproject.hash === "#/board" &&
        orphanSubproject.cards.length === 12 &&
        !orphanSubproject.loading
      ) {
        break;
      }
      await pause(100);
      orphanSubproject = await readFilterUi();
    }
    report.push([
      "an orphaned subproject deep link falls back to the whole board and normalizes the hash",
      orphanSubproject.project === "" &&
        orphanSubproject.subproject === "" &&
        orphanSubproject.subprojectDisabled &&
        orphanSubproject.subprojectOptions.length === 1 &&
        orphanSubproject.cards.length === 12 &&
        orphanSubproject.hash === "#/board",
      `project=${JSON.stringify(orphanSubproject.project)} · subproject=${JSON.stringify(orphanSubproject.subproject)} · disabled=${orphanSubproject.subprojectDisabled} · cards=${orphanSubproject.cards.length} · hash=${orphanSubproject.hash}`,
    ]);

    /* --------------------- column height and preview ---------------------- */

    const columnLayout = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        pageScrolls: document.documentElement.scrollHeight > window.innerHeight + 50,
        columns: [...document.querySelectorAll(".column")].map((c) => ({
          id: c.dataset.column,
          height: Math.round(c.getBoundingClientRect().height),
          scrolls: c.querySelector(".card-list").scrollHeight > c.querySelector(".card-list").clientHeight,
        })),
        donePreview: document.querySelector('[data-column="done"] .column-more')?.textContent ?? null,
        doneRendered: document.querySelectorAll('[data-column="done"] .card').length,
      })`),
    );
    report.push([
      "the board fits the viewport without scrolling the page",
      columnLayout.pageScrolls === false,
      `pageScrolls=${columnLayout.pageScrolls} · columns=${columnLayout.columns.map((c) => `${c.id}:${c.height}px`).join(" ")}`,
    ]);

    report.push([
      "the done column is previewed with a way to see the rest",
      /show the other \d+/.test(columnLayout.donePreview ?? "") &&
        columnLayout.doneRendered === 8,
      `preview="${columnLayout.donePreview}" · rendered=${columnLayout.doneRendered}`,
    ]);

    // expanding must reveal everything, including cards from another project
    await cdp.evaluate(
      `document.querySelector('[data-column="done"] .column-more')?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 700));
    const expanded = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        rendered: document.querySelectorAll('[data-column="done"] .card').length,
        scopes: [...new Set([...document.querySelectorAll('[data-column="done"] .card-scope')].map((b) => b.textContent))],
        collapse: document.querySelector('[data-column="done"] .column-more')?.textContent ?? null,
      })`),
    );
    report.push([
      "expanding the done column reveals every project's cards",
      expanded.rendered > 8 &&
        expanded.scopes.some((scope) => scope.includes("project:web")) &&
        expanded.scopes.some((scope) => scope.includes("project:api")),
      `rendered=${expanded.rendered} · scopes=${expanded.scopes.join("/")} · control="${expanded.collapse}"`,
    ]);

    /* --------------------- relations, notes, documents -------------------- */

    await cdp.send("Page.navigate", { url: `${url}#/board` });
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The browser acts as the server's default actor, which created every
    // seeded card — so the mutations below are permitted.
    await cdp.send("Page.reload");
    await new Promise((resolve) => setTimeout(resolve, 900));

    // open the card that has both a relation and a note
    await cdp.evaluate(
      `[...document.querySelectorAll('.card')].find((c) => c.querySelector('.card-title')?.textContent === 'Design the REST API')?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 600));

    const relations = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        fields: [...document.querySelectorAll('#card-page .field > label')].map((l) => l.textContent),
        downstream: [...document.querySelectorAll('#card-page .badge.relation')].map((b) => b.textContent),
      })`),
    );
    report.push([
      "the card dialog shows both ends of a relation",
      relations.fields.some((label) => label.startsWith("Upstream")) &&
        relations.fields.some((label) => label.startsWith("Downstream")) &&
        relations.downstream.some((chip) =>
          chip.includes("Write the MCP tool descriptions"),
        ),
      `fields=${relations.fields.join(" / ")} · downstream=${relations.downstream.join(" / ")}`,
    ]);

    const noteUi = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        text: document.querySelector('#card-page .note .note-body')?.textContent?.trim() ?? '',
        link: document.querySelector('#card-page .note-link')?.textContent ?? '',
        badge: document.querySelector('.badge.notes')?.textContent ?? '',
      })`),
    );
    report.push([
      "a note shows its remark and its document link",
      noteUi.text === "the REST design doc" &&
        noteUi.link === "docs/rest-api.md",
      `text="${noteUi.text}" · link=${noteUi.link} · card badge="${noteUi.badge}"`,
    ]);

    // clicking the link reads the document from the server and renders it here
    await cdp.clickCenter("#card-page .note-link");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const viewer = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        visible: getComputedStyle(document.querySelector('#doc-viewer')).display !== 'none',
        heading: document.querySelector('#doc-viewer .markdown h1')?.textContent ?? '',
        strong: document.querySelector('#doc-viewer .markdown strong')?.textContent ?? '',
        listItems: document.querySelectorAll('#doc-viewer .markdown li').length,
        tableRows: document.querySelectorAll('#doc-viewer .markdown tbody tr').length,
        iframes: document.querySelectorAll('#doc-viewer iframe').length,
        scriptTags: document.querySelectorAll('#doc-viewer script').length,
      })`),
    );
    report.push([
      "the document viewer renders a local markdown doc",
      viewer.visible &&
        viewer.heading === "REST API design" &&
        viewer.strong === "event-sourced" &&
        viewer.listItems === 2 &&
        viewer.tableRows === 1 &&
        viewer.iframes === 0 &&
        viewer.scriptTags === 0,
      `heading="${viewer.heading}" · strong="${viewer.strong}" · ${viewer.listItems} list items · ${viewer.tableRows} table rows`,
    ]);

    // the rendered document is worth a screenshot of its own
    const docShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(
      out.replace(/\.png$/, "") + "-doc.png",
      Buffer.from(docShot.data, "base64"),
    );

    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const docClosed = await cdp.evaluate(
      `getComputedStyle(document.querySelector('#doc-viewer')).display`,
    );
    report.push([
      "Escape closes the document viewer",
      docClosed === "none",
      `display: ${docClosed}`,
    ]);

    // and adding a relation from the UI writes the edge
    await cdp.evaluate(`(() => {
      const fields = [...document.querySelectorAll('#card-page .field')];
      const downstream = fields.find((f) => f.querySelector('label')?.textContent.startsWith('Downstream'));
      const input = downstream.querySelector('input');
      input.value = '3';
      const relate = [...downstream.querySelectorAll('button')].find((b) => b.textContent === 'Relate');
      relate.click();
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 900));
    const addedRelation = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        downstream: [...document.querySelectorAll('#card-page .badge.relation')].map((b) => b.textContent),
        toasts: [...document.querySelectorAll('.toast')].map((toast) => toast.textContent),
      })`),
    );
    report.push([
      "adding a downstream relation from the UI works",
      addedRelation.downstream.some((chip) => chip.startsWith("#3")),
      `downstream=${addedRelation.downstream.join(" / ")} · toasts=${JSON.stringify(addedRelation.toasts)}`,
    ]);

    /* ---------------------------- insights page --------------------------- */

    await cdp.send("Page.navigate", { url: `${url}#/insights` });
    await new Promise((resolve) => setTimeout(resolve, 900));

    const insights = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        visible: getComputedStyle(document.querySelector('#insights')).display !== 'none',
        boardHidden: getComputedStyle(document.querySelector('#board')).display === 'none',
        active: document.querySelector('.nav-link.active')?.dataset.route ?? '',
        panels: document.querySelectorAll('.insights .panel').length,
        kpis: document.querySelectorAll('.kpi').length,
        charts: document.querySelectorAll('.chart-svg').length,
        projectRows: document.querySelectorAll('.project-row').length,
        stuckPanels: document.querySelectorAll('.panel-stuck').length,
        stuckRows: document.querySelectorAll('.stuck-row').length,
        stuckEmpty:
          document.querySelector('.panel-stuck .stuck-empty')?.textContent ?? '',
        ranges: [...document.querySelectorAll('.segmented-option')].map((b) => b.dataset.days),
        window: document.querySelector('#insights').dataset.days ?? '',
        lead: document.querySelector('.insights-lead')?.textContent ?? '',
        pulseDone: document.querySelector('.pulse-stat.done .pulse-stat-value')?.textContent ?? '',
        pulseDots: document.querySelectorAll('.pulse-svg .scatter-dot').length,
        liveAgents: document.querySelector('.pulse-stat.hero-agents .pulse-stat-value')?.textContent ?? '',
        liveState: document.querySelector('.cockpit')?.dataset.liveState ?? '',
        liveTitle: document.querySelector('.pulse-stat.hero-agents .pulse-stat-label')?.textContent ?? '',
        liveBadge: document.querySelector('.pulse-stat.hero-agents .pulse-pill')?.textContent ?? '',
        modelLabel: document.querySelector('.model-source')?.textContent ?? '',
        legendPills: document.querySelectorAll('.scatter-pill').length,
        bottomPanels: document.querySelectorAll('.cockpit-bottom, .pulse-win, .pulse-proj-row').length,
        sourceChip: document.querySelector('.cockpit-source-chip')?.textContent ?? '',
        windowInGrid: (() => {
          const seg = document.querySelector('#insights .segmented');
          const cockpit = document.querySelector('.cockpit');
          if (!seg || !cockpit) return false;
          const segRect = seg.getBoundingClientRect();
          const cockpitRect = cockpit.getBoundingClientRect();
          return (
            Boolean(seg.closest('.insight-grid')) &&
            !document.querySelector('.insights-head .segmented') &&
            Boolean(
              cockpit.compareDocumentPosition(seg) &
                Node.DOCUMENT_POSITION_FOLLOWING,
            ) &&
            segRect.top >= cockpitRect.bottom
          );
        })(),
        cockpitHeading: document.querySelector('.cockpit-heading')?.textContent ?? '',
        rowTags: [...document.querySelectorAll('.cockpit-row-tag')].map(
          (tag) => tag.textContent.trim(),
        ),
        traceTitle: document.querySelector('.scatter-title')?.textContent ?? '',
      })`),
    );
    report.push([
      "insights renders its panels from the log",
      insights.visible &&
        insights.boardHidden &&
        insights.active === "insights" &&
        insights.panels >= 6 &&
        insights.kpis === 5 &&
        insights.charts === 2 &&
        insights.projectRows > 0 &&
        insights.stuckPanels === 1 &&
        // The fixture has nothing in doing/review, so the panel must say so
        // rather than render an empty table.
        /Nothing is in doing or review/.test(insights.stuckEmpty) &&
        insights.lead.length > 0 &&
        insights.windowInGrid &&
        insights.cockpitHeading === "Tasks Panel" &&
        insights.rowTags.includes("Task Events") &&
        insights.traceTitle === "Agent & Task Trace",
      `${insights.panels} panels · ${insights.kpis} tiles · ${insights.charts} charts · ` +
        `${insights.projectRows} project rows · stuck: "${insights.stuckEmpty}" · lead "${insights.lead}" · ` +
        `windowInGrid=${insights.windowInGrid} · cockpit="${insights.cockpitHeading}" · ` +
        `rowTags=${JSON.stringify(insights.rowTags)} · trace="${insights.traceTitle}"`,
    ]);
    report.push([
      "the rolling 24h achievement panel leads insights",
      insights.pulseDone === "11" &&
        insights.pulseDots === 11 &&
        insights.liveAgents === "0" &&
        insights.liveState === "empty" &&
        insights.liveTitle === "Doing owners (estimated)" &&
        insights.liveBadge === "No data" &&
        insights.modelLabel === "Inferred from events / owners" &&
        insights.legendPills === 4 &&
        insights.bottomPanels === 0 &&
        insights.sourceChip === "No data",
      `done=${insights.pulseDone} · ${insights.pulseDots} scatter dots · ${insights.legendPills} legend pills · ${insights.bottomPanels} bottom panels · state=${insights.liveState} · title="${insights.liveTitle}" · source="${insights.sourceChip}"`,
    ]);

    // Theme: the cockpit follows the page's own palette in both schemes, and
    // the header switch cycles follow-system → light → dark → follow-system.
    const readTheme = async () =>
      JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          mode: document.documentElement.dataset.themeMode,
          theme: document.documentElement.dataset.theme,
          stored: localStorage.getItem("using-kanban.theme"),
          bodyText: getComputedStyle(document.body).color,
          cockpitText: getComputedStyle(document.querySelector(".cockpit")).color,
          cockpitBg: getComputedStyle(document.querySelector(".cockpit")).backgroundImage,
          bodyBg: getComputedStyle(document.body).backgroundColor,
        })`),
      );
    const themeInitial = await readTheme();
    await cdp.clickCenter("#theme-toggle");
    const themeLight = await readTheme();
    await cdp.clickCenter("#theme-toggle");
    const themeDark = await readTheme();
    await cdp.clickCenter("#theme-toggle");
    const themeSystem = await readTheme();
    report.push([
      "the web theme cycles follow-system → light → dark and keeps the cockpit on the page palette",
      themeInitial.mode === "system" &&
        themeLight.mode === "light" &&
        themeLight.theme === "light" &&
        themeLight.stored === "light" &&
        themeDark.mode === "dark" &&
        themeDark.theme === "dark" &&
        themeDark.stored === "dark" &&
        themeSystem.mode === "system" &&
        themeSystem.stored === null &&
        themeLight.cockpitText === themeLight.bodyText &&
        themeDark.cockpitText === themeDark.bodyText &&
        themeLight.cockpitBg !== themeDark.cockpitBg &&
        themeDark.bodyBg === "rgb(20, 22, 29)" &&
        themeLight.bodyBg === "rgb(241, 242, 246)",
      `initial=${themeInitial.mode}/${themeInitial.theme} · cycle=${themeLight.mode}→${themeDark.mode}→${themeSystem.mode} · light text ${themeLight.cockpitText}/${themeLight.bodyText} · dark text ${themeDark.cockpitText}/${themeDark.bodyText} · dark body ${themeDark.bodyBg}`,
    ]);

    // A scatter dot is a card link too: its open records Insights as the
    // origin on the card's own history entry. Back clears the live page
    // state, and Forward re-enters the card without openCard(); the entry's
    // origin plus a background click must still land on Insights.
    await cdp.clickCenter(".pulse-svg .scatter-dot");
    const scatterCardReady = await waitUntil(() =>
      cdp.evaluate(
        `window.location.hash.startsWith("#/card/") && document.querySelector('#card-page .dialog-head h2') !== null`,
      ),
    );
    const insightCardHash = await cdp.evaluate("window.location.hash");
    const insightEntryOrigin = await cdp.evaluate(
      "window.history.state?.cardReturnHash ?? ''",
    );

    await cdp.evaluate("history.back()");
    const insightBackReady = await waitUntil(() =>
      cdp.evaluate(
        `window.location.hash === "#/insights" &&
          getComputedStyle(document.querySelector("#insights")).display !== "none" &&
          document.querySelector(".nav-link.active")?.dataset.route === "insights"`,
      ),
    );
    await pause(500);
    await cdp.evaluate("history.forward()");
    const forwardInsightReady = await waitUntil(() =>
      cdp.evaluate(
        `window.location.hash === ${JSON.stringify(insightCardHash)} &&
          document.querySelector('#card-page .dialog-head h2') !== null`,
      ),
    );
    const forwardInsightOrigin = await cdp.evaluate(
      "window.history.state?.cardReturnHash ?? ''",
    );
    const insightGutter = JSON.parse(
      await cdp.evaluate(`JSON.stringify((() => {
        const r = document.querySelector("#card-page").getBoundingClientRect();
        const wideLeft = r.left >= innerWidth - r.right;
        return {
          x: wideLeft
            ? Math.max(1, Math.floor(r.left / 2))
            : innerWidth - Math.max(1, Math.floor((innerWidth - r.right) / 2)),
          y: Math.round(innerHeight / 2),
        };
      })())`),
    );
    await cdp.clickPoint(insightGutter.x, insightGutter.y);
    let afterInsightsCard = {
      hash: "",
      insightsVisible: false,
      boardHidden: false,
      active: "",
      cardHidden: false,
    };
    for (let attempt = 0; attempt < 40; attempt += 1) {
      afterInsightsCard = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
          hash: window.location.hash,
          insightsVisible: getComputedStyle(document.querySelector("#insights")).display !== "none",
          boardHidden: getComputedStyle(document.querySelector("#board")).display === "none",
          active: document.querySelector(".nav-link.active")?.dataset.route ?? "",
          cardHidden: getComputedStyle(document.querySelector("#card-page")).display === "none",
        })`),
      );
      if (
        afterInsightsCard.hash === "#/insights" &&
        afterInsightsCard.insightsVisible
      )
        break;
      await pause(100);
    }
    // Let the returning Insights load settle before the legend interaction below.
    await pause(500);
    report.push([
      "an insights-opened card returns to insights after Back, Forward and a backdrop click",
      scatterCardReady &&
        insightCardHash.startsWith("#/card/") &&
        insightEntryOrigin === "#/insights" &&
        insightBackReady &&
        forwardInsightReady &&
        forwardInsightOrigin === "#/insights" &&
        afterInsightsCard.hash === "#/insights" &&
        afterInsightsCard.insightsVisible &&
        afterInsightsCard.boardHidden &&
        afterInsightsCard.active === "insights" &&
        afterInsightsCard.cardHidden,
      `card=${insightCardHash} · entryOrigin=${insightEntryOrigin} · back=${insightBackReady} · forward=${forwardInsightReady} (${forwardInsightOrigin}) · close=${afterInsightsCard.hash} · visible=${afterInsightsCard.insightsVisible}`,
    ]);

    // Clicking a scatter legend pill hides its dots, and clicking again restores them.
    await cdp.clickCenter('.scatter-pill[data-action="done"]');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const hiddenDoneDots = await cdp.evaluate(
      `[...document.querySelectorAll('.scatter-dot[data-action="done"]')].filter((n) => n.style.display !== 'none').length`,
    );
    await cdp.clickCenter('.scatter-pill[data-action="done"]');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const restoredDoneDots = await cdp.evaluate(
      `[...document.querySelectorAll('.scatter-dot[data-action="done"]')].filter((n) => n.style.display !== 'none').length`,
    );
    report.push([
      "scatter legend pills toggle dot visibility",
      hiddenDoneDots === 0 && restoredDoneDots === 11,
      `hidden=${hiddenDoneDots} · restored=${restoredDoneDots}`,
    ]);

    // The window switch refetches: the page records the window it drew.
    const rangeBefore = insights.window;
    await cdp.clickCenter('.segmented-option[data-days="90"]');
    await new Promise((resolve) => setTimeout(resolve, 900));
    const widened = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        active: document.querySelector('.segmented-option.active')?.dataset.days ?? '',
        window: document.querySelector('#insights').dataset.days ?? '',
        charts: document.querySelectorAll('.chart-svg').length,
        pulseDone: document.querySelector('.pulse-stat.done .pulse-stat-value')?.textContent ?? '',
        stuckEmpty:
          document.querySelector('.panel-stuck .stuck-empty')?.textContent ?? '',
      })`),
    );
    report.push([
      "the 7/30/90 switch refetches the window",
      widened.active === "90" &&
        widened.window === "90" &&
        widened.window !== rangeBefore &&
        widened.charts === 2 &&
        widened.pulseDone === insights.pulseDone &&
        // The stuck ranking is a snapshot of now: the window cannot change it.
        widened.stuckEmpty === insights.stuckEmpty,
      `${rangeBefore}d → ${widened.window}d · active=${widened.active} · 24h done unchanged=${widened.pulseDone === insights.pulseDone}`,
    ]);

    // A project bar drills through to the board, filtered to that project.
    const projectHref = await cdp.evaluate(
      `document.querySelector('a.project-row')?.getAttribute('href') ?? ''`,
    );
    const projectSlug = decodeURIComponent(
      projectHref.split("project=")[1] ?? "",
    );
    await cdp.clickCenter("a.project-row");
    await new Promise((resolve) => setTimeout(resolve, 900));
    const drilled = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        hash: window.location.hash,
        boardVisible: getComputedStyle(document.querySelector('#board')).display !== 'none',
        filter: document.querySelector('#filter-project')?.value ?? '',
        cards: document.querySelectorAll('.card').length,
      })`),
    );
    report.push([
      "a project row opens the board filtered to it",
      drilled.hash === `#/board?project=${projectSlug}` &&
        drilled.boardVisible &&
        drilled.filter === projectSlug &&
        drilled.cards > 0,
      `hash=${drilled.hash} filter=${drilled.filter} cards=${drilled.cards}`,
    ]);

    // Keep a picture of the page for whoever reviews the change.
    await cdp.send("Page.navigate", { url: `${url}#/insights` });
    await new Promise((resolve) => setTimeout(resolve, 900));
    const insightShot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
    });
    writeFileSync(
      out.replace(/\.png$/, "") + "-insights.png",
      Buffer.from(insightShot.data, "base64"),
    );

    /* ------------------------ live cockpit end to end --------------------- */

    // The scenarios below drive the real page and server: a snapshot file is
    // written into the board directory, the page's own poll must pick it up,
    // and browser fetch/network conditions reproduce races and staleness.
    if (!explicitUrl && probeDir !== null) {
      const origin = new URL(url).origin;
      const token = new URL(url).searchParams.get("token") ?? "";
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const writeRuntime = (
        dir,
        { source = "codex", idle = 1, active = 0 } = {},
      ) => {
        const runtimeDir = join(dir, ".ukb", "runtime-agents");
        mkdirSync(runtimeDir, { recursive: true });
        const now = new Date().toISOString();
        const agents = [];
        for (let index = 0; index < active; index += 1) {
          agents.push({
            agentId: `active-${index}`,
            model: "openai/gpt-5",
            cwd: "/work/browser",
            kind: "main",
            status: "running",
            updatedAt: now,
          });
        }
        for (let index = 0; index < idle; index += 1) {
          agents.push({
            agentId: `idle-${index}`,
            model: "openai/gpt-5",
            cwd: "/work/browser",
            kind: "main",
            status: "idle",
            updatedAt: now,
          });
        }
        const target = join(runtimeDir, "browser-check-probe.json");
        writeFileSync(
          target,
          JSON.stringify({
            schemaVersion: 1,
            source,
            writerId: "browser-check-probe",
            updatedAt: now,
            agents,
          }),
          "utf8",
        );
        return target;
      };
      const cockpitSnapshot = async () =>
        JSON.parse(
          await cdp.evaluate(`JSON.stringify({
            state: document.querySelector('.cockpit')?.dataset.liveState ?? '',
            badge: document.querySelector('.hero-agents .pulse-pill')?.textContent ?? '',
            title: document.querySelector('.hero-agents .pulse-stat-label')?.textContent ?? '',
            value: document.querySelector('.hero-agents .pulse-stat-value')?.textContent ?? '',
            note: document.querySelector('.hero-agents .pulse-stat-note')?.textContent ?? '',
            sources: document.querySelector('.cockpit-harness')?.textContent ?? '',
            updated: document.querySelector('.cockpit-updated')?.textContent ?? '',
            sourceChip: document.querySelector('.cockpit-source-chip')?.textContent ?? '',
            modelLabel: document.querySelector('.model-source')?.textContent ?? '',
            staleNote: document.querySelector('.cockpit-live-note')?.textContent ?? '',
            activeDays: document.querySelector('.segmented-option.active')?.dataset.days ?? '',
            hasCockpit: Boolean(document.querySelector('.cockpit')),
            hasPulse: document.querySelectorAll('.pulse-stat').length,
            project: document.querySelector('.cockpit-select')?.value ?? '',
            projectOptions: [...document.querySelectorAll('.cockpit-select option')].map((option) => option.value),
            hasRange: Boolean(document.querySelector('.cockpit-range')),
            rangeInputs: document.querySelectorAll('.cockpit-range input[type="datetime-local"]').length,
            text: document.querySelector('#insights')?.innerText ?? '',
          })`),
        );
      const closeInsightsStreams = async () => {
        await cdp
          .evaluate(
            `(() => {
            for (const source of window.__kpEventSources ?? []) {
              try { source.close(); } catch {}
            }
          })()`,
          )
          .catch(() => undefined);
      };
      const reloadInsights = async () => {
        // A page left in the back/forward cache keeps its EventSource open.
        // Several reloads would otherwise exhaust Chrome's six connections to
        // one origin and stall unrelated fetches at the end of this script.
        await closeInsightsStreams();
        await cdp.send("Page.navigate", { url: "about:blank" });
        await wait(150);
        await cdp.send("Page.navigate", { url: `${url}#/insights` });
        await wait(1100);
      };

      // (1) Board fallback: a Doing card is the only source of live activity.
      const boardNow = await fetch(
        `${origin}/api/board?summary=1&token=${encodeURIComponent(token)}`,
      ).then((response) => response.json());
      const todoCard =
        (boardNow.todo ?? []).find(
          (card) => card.title === "Design the REST API",
        ) ?? (boardNow.todo ?? [])[0];
      if (!todoCard) throw new Error("browser-check: no todo card to claim");
      const claimed = await fetch(
        `${origin}/api/cards/${todoCard.id}/claim?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Actor-Name": "jyxc",
          },
          body: "{}",
        },
      );
      await wait(2600);
      const boardFallback = await cockpitSnapshot();
      report.push([
        "board fallback labels Doing owners as estimated, never live",
        claimed.ok &&
          boardFallback.state === "board" &&
          boardFallback.badge === "Board estimated" &&
          boardFallback.title === "Doing owners (estimated)" &&
          boardFallback.value === "1" &&
          boardFallback.sourceChip === "Board estimated" &&
          boardFallback.note ===
            "Inferred from Doing cards and each card's latest recorded event" &&
          boardFallback.modelLabel === "Inferred from events / owners",
        `claim=${claimed.status} state=${boardFallback.state} title="${boardFallback.title}" value=${boardFallback.value} note="${boardFallback.note}"`,
      ]);

      // (2) A fresh runtime snapshot with zero active agents must override the
      // Doing estimate, and only the page's quiet poll brings it in (no SSE).
      writeRuntime(probeDir, { source: "codex", idle: 1, active: 0 });
      await wait(13_500);
      const polledRuntime = await cockpitSnapshot();
      report.push([
        "a quiet Insights poll picks up real runtime telemetry without board events",
        polledRuntime.state === "runtime" &&
          polledRuntime.badge === "Runtime live" &&
          polledRuntime.sourceChip === "Runtime live" &&
          polledRuntime.title === "Active Agents · Runtime" &&
          polledRuntime.value === "0" &&
          polledRuntime.note ===
            "0 main · 0 sub-agents · 0 orchestrating · 1 idle" &&
          polledRuntime.sources === "Harness sources: codex" &&
          /^Updated \d{2}:\d{2}:\d{2}$/.test(polledRuntime.updated),
        `state=${polledRuntime.state} badge=${polledRuntime.badge} value=${polledRuntime.value} note="${polledRuntime.note}" sources="${polledRuntime.sources}" ${polledRuntime.updated}`,
      ]);

      // (3) Five-minute-old snapshot time + brand-new receipt must be Stale.
      await cdp.evaluate(`(async () => {
        const original = window.fetch.bind(window);
        const at = Date.now();
        window.fetch = async (input, init) => {
          const response = await original(input, init);
          if (String(input).includes('/api/insights')) {
            const body = await response.json();
            body.live = {
              doing: 0,
              review: 0,
              todo: 0,
              activeAgents: 2,
              runningAgents: 2,
              orchestratingAgents: 0,
              mainAgents: 2,
              subagents: 0,
              idleAgents: 0,
              source: 'runtime',
              sources: ['codex'],
              updatedAt: new Date(at - 300000).toISOString(),
              ttlMs: 60000,
              runtimeState: 'ok',
              models: [],
            };
            return new Response(JSON.stringify(body), {
              status: response.status,
              headers: { 'content-type': 'application/json' },
            });
          }
          return response;
        };
        document.querySelector('.segmented-option[data-days="7"]').click();
        await new Promise((resolve) => setTimeout(resolve, 900));
        window.fetch = original;
      })()`);
      const stale = await cockpitSnapshot();
      report.push([
        "a five-minute-old live.updatedAt is Stale even when just received",
        stale.state === "stale" &&
          stale.badge === "Stale" &&
          stale.title === "Active Agents · Runtime" &&
          stale.value === "2" &&
          stale.note === "Snapshot no longer fresh; data may be out of date." &&
          !stale.text.includes("Runtime live"),
        `state=${stale.state} badge=${stale.badge} value=${stale.value} note="${stale.note}"`,
      ]);

      // (4) SSE reconnect: an old frame never lights LIVE while the fresh
      // request for the current scope is still held open.
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const Native = window.EventSource;
          if (!Native) return;
          window.__kpEventSources = [];
          window.EventSource = class extends Native {
            constructor(...args) {
              super(...args);
              window.__kpEventSources.push(this);
            }
          };
        })();`,
      });
      writeRuntime(probeDir, { source: "codex", idle: 1, active: 0 });
      await reloadInsights();
      const beforeReconnect = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        const original = window.fetch.bind(window);
        window.__kpOriginalFetch = original;
        window.__kpHeldInsights = [];
        window.fetch = (input, init) => {
          if (String(input).includes('/api/insights')) {
            return new Promise((resolve) => {
              window.__kpHeldInsights.push({ input, init, resolve });
            });
          }
          return original(input, init);
        };
      })()`);
      // Drive the page's own EventSource handlers deterministically instead of
      // depending on TCP timeouts: error = stream dropped, open = reconnected.
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
      })()`);
      await wait(250);
      const whileOffline = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(250);
      let heldCount = 0;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        heldCount = await cdp.evaluate(`window.__kpHeldInsights?.length ?? 0`);
        if (heldCount > 0) break;
        await wait(100);
      }
      const resyncing = await cockpitSnapshot();
      await cdp.evaluate(`(async () => {
        const original = window.__kpOriginalFetch;
        const held = window.__kpHeldInsights.splice(0);
        for (const entry of held) {
          entry.resolve(await original(entry.input, entry.init));
        }
        window.fetch = original;
      })()`);
      await wait(800);
      const afterReconnect = await cockpitSnapshot();
      report.push([
        "SSE reconnect keeps Reconnecting until a fresh in-scope frame lands",
        beforeReconnect.state === "runtime" &&
          whileOffline.state === "reconnecting" &&
          !whileOffline.text.includes("Runtime live") &&
          heldCount > 0 &&
          resyncing.state === "reconnecting" &&
          resyncing.badge === "Reconnecting…" &&
          resyncing.text.includes(
            "Live stream reconnecting; showing the last data.",
          ) &&
          afterReconnect.state === "runtime" &&
          afterReconnect.badge === "Runtime live",
        `before=${beforeReconnect.state} offline=${whileOffline.state}/${whileOffline.badge} held=${heldCount} syncing=${resyncing.state}/${resyncing.badge} after=${afterReconnect.state}/${afterReconnect.badge}`,
      ]);

      // (4c) A reconnect sync must not coalesce with the quiet poll that was
      // already in flight before the stream dropped. Hold an ordinary quiet
      // request A, drop and reopen the stream, then prove B is issued right
      // away and that releasing A alone never paints LIVE.
      writeRuntime(probeDir, { source: "codex", idle: 1, active: 0 });
      await reloadInsights();
      const beforeRace = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        const original = window.fetch.bind(window);
        window.__kpOriginalFetch = original;
        window.__kpReconnectRace = [];
        window.fetch = (input, init) => {
          if (String(input).includes('/api/insights')) {
            return new Promise((resolve) => {
              window.__kpReconnectRace.push({ input, init, resolve });
            });
          }
          return original(input, init);
        };
        // The stream schedules the same quiet load the 12s poll uses. Drive
        // it now instead of waiting out the interval: request A is held.
        const source = window.__kpEventSources?.at(-1);
        source?.onmessage?.(new MessageEvent('message', { data: '{}' }));
      })()`);
      let pollHeld = 0;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        pollHeld = await cdp.evaluate(`window.__kpReconnectRace?.length ?? 0`);
        if (pollHeld > 0) break;
        await wait(100);
      }
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
      })()`);
      await wait(150);
      const raceOffline = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onopen?.(new Event('open'));
      })()`);
      let reconnectHeld = 0;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        reconnectHeld = await cdp.evaluate(
          `window.__kpReconnectRace?.length ?? 0`,
        );
        if (reconnectHeld >= 2) break;
        await wait(50);
      }
      const raceSyncing = await cockpitSnapshot();
      // Release only the old answer A; the post-reconnect B stays held.
      await cdp.evaluate(`(async () => {
        const original = window.__kpOriginalFetch;
        const [old] = window.__kpReconnectRace.splice(0, 1);
        old?.resolve(await original(old.input, old.init));
      })()`);
      await wait(500);
      const raceOldLanded = await cockpitSnapshot();
      // Now release the fresh, post-reconnect answer B.
      await cdp.evaluate(`(async () => {
        const original = window.__kpOriginalFetch;
        const held = window.__kpReconnectRace.splice(0);
        for (const entry of held) {
          entry.resolve(await original(entry.input, entry.init));
        }
        window.fetch = original;
      })()`);
      await wait(800);
      const raceAfter = await cockpitSnapshot();
      report.push([
        "a reconnect sync supersedes a pre-disconnect quiet poll and waits for its own answer",
        beforeRace.state === "runtime" &&
          pollHeld === 1 &&
          reconnectHeld === 2 &&
          raceOffline.state === "reconnecting" &&
          raceSyncing.state === "reconnecting" &&
          raceSyncing.badge === "Reconnecting…" &&
          raceSyncing.text.includes(
            "Live stream reconnecting; showing the last data.",
          ) &&
          raceOldLanded.state === "reconnecting" &&
          !raceOldLanded.text.includes("Runtime live") &&
          raceAfter.state === "runtime" &&
          raceAfter.badge === "Runtime live",
        `before=${beforeRace.state} poll=${pollHeld} afterOpen=${reconnectHeld} offline=${raceOffline.state}/${raceOffline.badge} syncing=${raceSyncing.state}/${raceSyncing.badge} old=${raceOldLanded.state}/${raceOldLanded.badge} after=${raceAfter.state}/${raceAfter.badge}`,
      ]);

      // (4b) A focused date input defers the full redraw, but not the truth:
      // TTL expiry and a failed poll must remove LIVE immediately while the
      // form node, its focus, and the typed draft stay untouched.
      // Headless documents have no OS focus; emulate it so blur/focusout fire
      // as they do in a real foreground tab.
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp.evaluate(`(() => {
        const from = document.querySelector('#pulse-from');
        from.focus();
        from.value = '2026-12-21T09:30';
        from.dispatchEvent(new Event('input', { bubbles: true }));
        window.__kpFocusRange = document.querySelector('.cockpit-range');
        window.__kpFocusFrom = from;
        const original = window.fetch.bind(window);
        window.__kpOriginalFetch = original;
        window.fetch = async (input, init) => {
          const response = await original(input, init);
          if (!String(input).includes('/api/insights')) return response;
          const body = await response.json();
          body.live = {
            ...body.live,
            activeAgents: 2,
            runningAgents: 2,
            mainAgents: 2,
            subagents: 0,
            idleAgents: 0,
            updatedAt: new Date().toISOString(),
            ttlMs: 60000,
            expiresAt: new Date(Date.now() + 1400).toISOString(),
          };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        };
      })()`);
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(500);
      const focusedLive = await cockpitSnapshot();
      const focusBeforeExpiry = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        focused: document.activeElement === window.__kpFocusFrom,
        sameForm: document.querySelector('.cockpit-range') === window.__kpFocusRange,
        value: document.querySelector('#pulse-from')?.value ?? '',
      })`),
      );
      // updatedAt + ttlMs would still be fresh for a minute; only expiresAt
      // makes this frame stale now.
      await wait(1700);
      const focusedExpired = await cockpitSnapshot();
      const focusAfterExpiry = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        focused: document.activeElement === window.__kpFocusFrom,
        sameForm: document.querySelector('.cockpit-range') === window.__kpFocusRange,
        value: document.querySelector('#pulse-from')?.value ?? '',
        heroValue: document.querySelector('.hero-agents .pulse-stat-value')?.textContent ?? '',
        heroPill: document.querySelector('.hero-agents .pulse-pill')?.textContent ?? '',
      })`),
      );
      report.push([
        "a focused date input keeps its draft while TTL expiry removes LIVE in place",
        focusedLive.state === "runtime" &&
          focusedLive.value === "2" &&
          focusBeforeExpiry.focused &&
          focusBeforeExpiry.sameForm &&
          focusBeforeExpiry.value === "2026-12-21T09:30" &&
          focusedExpired.state === "stale" &&
          focusedExpired.badge === "Stale" &&
          !focusedExpired.text.includes("Runtime live") &&
          focusedExpired.value === "2" &&
          focusedExpired.staleNote.includes("Snapshot no longer fresh") &&
          focusAfterExpiry.focused &&
          focusAfterExpiry.sameForm &&
          focusAfterExpiry.value === "2026-12-21T09:30" &&
          focusAfterExpiry.heroValue === "2" &&
          focusAfterExpiry.heroPill === "Stale",
        `live=${focusedLive.state}/${focusedLive.badge}/${focusedLive.value} · expired=${focusedExpired.state}/${focusedExpired.badge}/${focusedExpired.value} · note="${focusedExpired.staleNote}" · focus=${focusAfterExpiry.focused}/${focusAfterExpiry.sameForm} value=${focusAfterExpiry.value}`,
      ]);

      // A successful refresh while still focused returns LIVE in place; then a
      // failing poll must immediately mark the retained numbers Stale.
      await cdp.evaluate(`(() => {
        window.fetch = window.__kpOriginalFetch;
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(700);
      const focusedRelive = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          if (String(input).includes('/api/insights')) {
            return new Response(JSON.stringify({
              error: { code: 'server_error', message: 'focus boom' },
            }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            });
          }
          return original(input, init);
        };
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(700);
      const focusedFailed = await cockpitSnapshot();
      const focusAfterFailure = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        focused: document.activeElement === window.__kpFocusFrom,
        sameForm: document.querySelector('.cockpit-range') === window.__kpFocusRange,
        value: document.querySelector('#pulse-from')?.value ?? '',
        heroValue: document.querySelector('.hero-agents .pulse-stat-value')?.textContent ?? '',
        heroPill: document.querySelector('.hero-agents .pulse-pill')?.textContent ?? '',
      })`),
      );
      report.push([
        "a focused date input keeps its draft while a failed poll removes LIVE in place",
        focusedRelive.state === "runtime" &&
          focusedFailed.state === "stale" &&
          focusedFailed.badge === "Stale" &&
          !focusedFailed.text.includes("Runtime live") &&
          focusedFailed.staleNote.includes("focus boom") &&
          focusedFailed.value === focusedRelive.value &&
          focusAfterFailure.focused &&
          focusAfterFailure.sameForm &&
          focusAfterFailure.value === "2026-12-21T09:30" &&
          focusAfterFailure.heroValue === focusedRelive.value &&
          focusAfterFailure.heroPill === "Stale",
        `live=${focusedRelive.state}/${focusedRelive.badge}/${focusedRelive.value} · failed=${focusedFailed.state}/${focusedFailed.badge}/${focusedFailed.value} · note="${focusedFailed.staleNote}" · focus=${focusAfterFailure.focused}/${focusAfterFailure.sameForm} value=${focusAfterFailure.value}`,
      ]);

      // Recover, then leave the input: the deferred full redraw must happen and
      // keep the unsaved draft rather than silently dropping it.
      await cdp.evaluate(`(() => {
        window.fetch = window.__kpOriginalFetch;
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(700);
      const focusedRecovered = await cockpitSnapshot();
      const afterBlur = JSON.parse(
        await cdp.evaluate(`(async () => {
        window.__kpFocusFrom.blur();
        await new Promise((resolve) => setTimeout(resolve, 120));
        return JSON.stringify({
          focused: document.activeElement === window.__kpFocusFrom,
          sameForm: document.querySelector('.cockpit-range') === window.__kpFocusRange,
          value: document.querySelector('#pulse-from')?.value ?? '',
          state: document.querySelector('.cockpit')?.dataset.liveState ?? '',
        });
      })()`),
      );
      report.push([
        "the deferred redraw after blur keeps the typed range draft",
        focusedRecovered.state === "runtime" &&
          afterBlur.state === "runtime" &&
          !afterBlur.focused &&
          !afterBlur.sameForm &&
          afterBlur.value === "2026-12-21T09:30",
        `recovered=${focusedRecovered.state}/${focusedRecovered.badge} blur=${afterBlur.state} focused=${afterBlur.focused} sameForm=${afterBlur.sameForm} value=${afterBlur.value}`,
      ]);

      // (4c) A mixed-writer frame shows the newest update time but must expire
      // at the earliest writer's deadline. The real server and the browser
      // freshness timer must agree; updatedAt + 60s would still call this live.
      await reloadInsights();
      writeRuntime(probeDir, { source: "codex", idle: 1, active: 0 });
      const earlyWriterAt = new Date(Date.now() - 56_000);
      const earlyWriterPath = join(
        probeDir,
        ".ukb",
        "runtime-agents",
        "browser-check-early.json",
      );
      writeFileSync(
        earlyWriterPath,
        JSON.stringify({
          schemaVersion: 1,
          source: "pi",
          writerId: "browser-check-early",
          updatedAt: earlyWriterAt.toISOString(),
          agents: [
            {
              agentId: "pi-idle",
              model: "openai/gpt-5",
              cwd: "/work/browser",
              kind: "main",
              status: "idle",
              updatedAt: earlyWriterAt.toISOString(),
            },
          ],
        }),
        "utf8",
      );
      const expectedExpiresAt = new Date(
        earlyWriterAt.getTime() + 60_000,
      ).toISOString();
      const mergedInsights = await fetch(
        `${origin}/api/insights?token=${encodeURIComponent(token)}`,
      ).then((response) => response.json());
      const mergedLive = mergedInsights.live;
      await cdp.evaluate(`(() => {
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      await wait(600);
      const mergedSnapshot = await cockpitSnapshot();
      const mergedClock = JSON.parse(
        await cdp.evaluate(`(() => {
        const expected = new Date(${JSON.stringify(mergedLive.updatedAt)});
        const pad = (value) => String(value).padStart(2, '0');
        return JSON.stringify({
          expectedUpdated:
            'Updated ' +
            pad(expected.getHours()) +
            ':' +
            pad(expected.getMinutes()) +
            ':' +
            pad(expected.getSeconds()),
        });
      })()`),
      );
      await wait(Math.max(0, Date.parse(expectedExpiresAt) - Date.now() + 400));
      const mergedExpired = await cockpitSnapshot();
      rmSync(earlyWriterPath, { force: true });
      report.push([
        "a mixed-writer frame shows newest updatedAt but expires at the earliest writer",
        Array.isArray(mergedLive.sources) &&
          mergedLive.sources.includes("pi") &&
          mergedLive.sources.includes("codex") &&
          mergedLive.expiresAt === expectedExpiresAt &&
          Date.parse(mergedLive.updatedAt) > earlyWriterAt.getTime() &&
          Date.parse(mergedLive.expiresAt) <
            Date.parse(mergedLive.updatedAt) + mergedLive.ttlMs - 20_000 &&
          mergedSnapshot.state === "runtime" &&
          mergedSnapshot.badge === "Runtime live" &&
          mergedSnapshot.updated === mergedClock.expectedUpdated &&
          mergedSnapshot.sources.includes("pi") &&
          mergedSnapshot.sources.includes("codex") &&
          mergedExpired.state === "stale" &&
          mergedExpired.badge === "Stale" &&
          !mergedExpired.text.includes("Runtime live") &&
          mergedExpired.updated === mergedClock.expectedUpdated,
        `writers=${JSON.stringify(mergedLive.sources)} updatedAt=${mergedLive.updatedAt} expiresAt=${mergedLive.expiresAt} ttl=${mergedLive.ttlMs} · live=${mergedSnapshot.state}/${mergedSnapshot.badge} updated="${mergedSnapshot.updated}" expected="${mergedClock.expectedUpdated}" · expired=${mergedExpired.state}/${mergedExpired.badge} updated="${mergedExpired.updated}"`,
      ]);

      // (5) A project switch whose request fails shows that project's error,
      // never the previous scope's numbers.
      await cdp.evaluate(`(() => {
        const original = window.fetch.bind(window);
        window.__kpOriginalFetch = original;
        window.fetch = async (input, init) => {
          const target = String(input);
          if (
            target.includes('/api/insights') &&
            target.includes('project=web')
          ) {
            return new Response(JSON.stringify({
              error: { code: 'server_error', message: 'project boom' },
            }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            });
          }
          return original(input, init);
        };
        const select = document.querySelector('.cockpit-select');
        select.value = 'web';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wait(800);
      const failedScope = await cockpitSnapshot();
      const failedControls = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        retry: Boolean([...document.querySelectorAll('#insights button')].find((button) => button.textContent === 'Retry')),
      })`),
      );
      // The error page must still offer the way back: switch project from the
      // failed one to All without reloading the page.
      await cdp.evaluate(`(() => {
        const select = document.querySelector('.cockpit-select');
        select.value = '';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wait(800);
      const recoveredScope = await cockpitSnapshot();
      await cdp.evaluate(`(() => {
        window.fetch = window.__kpOriginalFetch;
      })()`);
      report.push([
        "a failed project switch keeps its filters and the way back",
        !failedScope.hasCockpit &&
          failedScope.hasPulse === 0 &&
          failedScope.text.includes("project boom") &&
          !failedScope.text.includes("Runtime live") &&
          !failedScope.text.includes("Active Agents") &&
          failedScope.hasRange &&
          failedScope.rangeInputs === 2 &&
          failedScope.project === "web" &&
          failedScope.projectOptions.includes("") &&
          failedScope.projectOptions.includes("web") &&
          failedScope.projectOptions.includes("api") &&
          failedControls.retry &&
          recoveredScope.hasCockpit &&
          recoveredScope.state === "runtime" &&
          recoveredScope.project === "",
        `cockpit=${failedScope.hasCockpit} pulses=${failedScope.hasPulse} range=${failedScope.hasRange}/${failedScope.rangeInputs} project=${failedScope.project} options=${JSON.stringify(failedScope.projectOptions)} retry=${failedControls.retry} recovered=${recoveredScope.state}/${recoveredScope.project} error="${failedScope.text.replace(/\\s+/g, " ").slice(0, 120)}"`,
      ]);

      // (5b) A slow in-scope request must not be abandoned by the 12s poll:
      // the timer skips the tick instead of incrementing requestSeq and
      // discarding the answer that is still on its way.
      await reloadInsights();
      await cdp.evaluate(`(() => {
        const original = window.fetch.bind(window);
        window.__kpOriginalFetch = original;
        window.__kpInsightsFetchCount = 0;
        window.__kpSlowInsights = [];
        window.fetch = (input, init) => {
          if (String(input).includes('/api/insights')) {
            window.__kpInsightsFetchCount += 1;
            return new Promise((resolve) => {
              window.__kpSlowInsights.push({ input, init, resolve });
            });
          }
          return original(input, init);
        };
        const source = window.__kpEventSources?.at(-1);
        source?.onerror?.(new Event('error'));
        source?.onopen?.(new Event('open'));
      })()`);
      let slowHeld = 0;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        slowHeld = await cdp.evaluate(`window.__kpSlowInsights?.length ?? 0`);
        if (slowHeld > 0) break;
        await wait(100);
      }
      // Stay past one full poll interval while the quiet request is held.
      await wait(13_000);
      const slowDuring = await cockpitSnapshot();
      const slowCounts = JSON.parse(
        await cdp.evaluate(`JSON.stringify({
        held: window.__kpSlowInsights?.length ?? 0,
        fetches: window.__kpInsightsFetchCount ?? 0,
      })`),
      );
      await cdp.evaluate(`(async () => {
        const original = window.__kpOriginalFetch;
        const held = window.__kpSlowInsights.splice(0);
        for (const entry of held) {
          const response = await original(entry.input, entry.init);
          const body = await response.json();
          body.last24h = { ...body.last24h, done: 7373 };
          entry.resolve(new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }));
        }
        window.fetch = original;
      })()`);
      await wait(600);
      const slowAfter = await cockpitSnapshot();
      const slowDone = await cdp.evaluate(
        `document.querySelector('.pulse-stat.done .pulse-stat-value')?.textContent ?? ''`,
      );
      report.push([
        "a slow in-scope Insights request survives the 12s poll without being superseded",
        slowHeld === 1 &&
          slowCounts.held === 1 &&
          slowCounts.fetches === 1 &&
          slowDuring.state === "reconnecting" &&
          !slowDuring.text.includes("Runtime live") &&
          slowAfter.state === "runtime" &&
          slowAfter.badge === "Runtime live" &&
          slowDone === "7373",
        `held=${slowCounts.held} fetches=${slowCounts.fetches} during=${slowDuring.state}/${slowDuring.badge} after=${slowAfter.state}/${slowAfter.badge} done=${slowDone}`,
      ]);

      // (6) Two in-flight requests for the same new project: the range-90 answer
      // lands first, the late range-30 answer must be discarded.
      await reloadInsights();
      const order = JSON.parse(
        await cdp.evaluate(`(async () => {
          const original = window.fetch.bind(window);
          const held = [];
          // Hold every Insights request for the duration of this check: the
          // page also arms timer-driven quiet refreshes, and letting one of
          // those through could replace the two answers under test.
          window.fetch = (input, init) => {
            const target = String(input);
            if (target.includes('/api/insights')) {
              return new Promise((resolve) => {
                held.push({ url: target, input, init, resolve });
              });
            }
            return original(input, init);
          };
          const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const select = document.querySelector('.cockpit-select');
          select.value = 'web';
          select.dispatchEvent(new Event('change', { bubbles: true }));
          await tick(80);
          document.querySelector('.segmented-option[data-days="90"]').click();
          await tick(80);
          const first = held.find((item) => item.url.includes('days=30'));
          const second = held.find((item) => item.url.includes('days=90'));
          if (!first || !second) {
            return JSON.stringify({
              error: 'missing held requests',
              urls: held.map((item) => item.url),
            });
          }
          const answer = async (entry, doneValue) => {
            const response = await original(entry.input, entry.init);
            const body = await response.json();
            body.last24h = { ...body.last24h, done: doneValue };
            entry.resolve(new Response(JSON.stringify(body), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }));
          };
          const secondPromise = answer(second, 4242);
          await Promise.race([secondPromise, tick(1800)]);
          // Let loadInsights' continuation render before reading the DOM.
          await tick(200);
          const afterSecond = document.querySelector('.pulse-stat.done .pulse-stat-value')?.textContent ?? '';
          const firstPromise = answer(first, 1111);
          await Promise.race([firstPromise, tick(1800)]);
          await tick(200);
          const afterFirst = document.querySelector('.pulse-stat.done .pulse-stat-value')?.textContent ?? '';
          const result = {
            afterSecond,
            afterFirst,
            activeDays: document.querySelector('.segmented-option.active')?.dataset.days ?? '',
            project: document.querySelector('.cockpit-select')?.value ?? '',
            state: document.querySelector('.cockpit')?.dataset.liveState ?? '',
          };
          window.fetch = original;
          return JSON.stringify(result);
        })()`),
      );
      report.push([
        "a late out-of-order Insights answer is discarded",
        order.afterSecond === "4242" &&
          order.afterFirst === "4242" &&
          order.activeDays === "90" &&
          order.project === "web",
        JSON.stringify(order),
      ]);

      // (7) An empty board (no cards, no events) plus real runtime must still
      // render the Live Command Center, with zero active and its idle count.
      await closeInsightsStreams();
      probeDir2 = mkdtempSync(join(tmpdir(), "ukb-browser-empty-"));
      writeRuntime(probeDir2, { source: "codex", idle: 1, active: 0 });
      probeServer = await startServer({
        dir: probeDir2,
        uiDir: new URL("../src", import.meta.url).pathname,
        port: 0,
        token: "browser-check",
        actor: { name: "jyxc", type: "human" },
      });
      await cdp.send("Page.navigate", {
        url: `http://127.0.0.1:${probeServer.port}/?token=browser-check#/insights`,
      });
      await wait(900);
      // Chinese is this browser's default; this origin has no stored choice
      // yet, so pick English to match the assertions below.
      await cdp.evaluate(`(() => {
        localStorage.setItem('using-kanban.lang', 'en');
        location.reload();
      })()`);
      await wait(1200);
      const emptyBoardRuntime = await cockpitSnapshot();
      report.push([
        "an empty board with fresh runtime still renders the cockpit",
        emptyBoardRuntime.hasCockpit &&
          emptyBoardRuntime.state === "runtime" &&
          emptyBoardRuntime.badge === "Runtime live" &&
          emptyBoardRuntime.title === "Active Agents · Runtime" &&
          emptyBoardRuntime.value === "0" &&
          emptyBoardRuntime.note ===
            "0 main · 0 sub-agents · 0 orchestrating · 1 idle" &&
          emptyBoardRuntime.text.includes("Tasks Panel") &&
          emptyBoardRuntime.text.includes("Runtime live"),
        `cockpit=${emptyBoardRuntime.hasCockpit} state=${emptyBoardRuntime.state} badge=${emptyBoardRuntime.badge} value=${emptyBoardRuntime.value} note="${emptyBoardRuntime.note}"`,
      ]);
      probeServer.server.closeAllConnections?.();
      await probeServer.close();
      probeServer = null;
      rmSync(probeDir2, { recursive: true, force: true });
      probeDir2 = null;
      await closeInsightsStreams();
    }

    /* ------------------------------ docs page ----------------------------- */

    await cdp.send("Page.navigate", { url: `${url}#/docs` });
    await new Promise((resolve) => setTimeout(resolve, 700));

    const docs = await cdp.evaluate(`(() => {
      const docs = document.querySelector('#docs');
      const board = document.querySelector('#board');
      return {
        docsVisible: getComputedStyle(docs).display !== 'none',
        boardHidden: getComputedStyle(board).display === 'none',
        sections: docs.querySelectorAll('.docs-section').length,
        headings: [...docs.querySelectorAll('.docs-section h2')].map((h) => h.textContent),
        tables: docs.querySelectorAll('.docs-table').length,
        codeBlocks: docs.querySelectorAll('.docs-section pre').length,
        tocLinks: docs.querySelectorAll('.docs-toc a').length,
        hero: docs.querySelector('.docs-hero h1')?.textContent ?? '',
        cta: docs.querySelector('.docs-cta')?.getAttribute('href') ?? '',
        activeNav: document.querySelector('.nav-link.active')?.dataset.route ?? '',
        // The measure the audit log has to match, taken where it is defined.
        layoutWidth: Math.round(document.querySelector('.docs-layout').getBoundingClientRect().width),
      };
    })()`);
    report.push([
      "the docs page stands on its own",
      docs.docsVisible && docs.boardHidden && docs.activeNav === "docs",
      `hero "${docs.hero}" · nav=${docs.activeNav} · board hidden=${docs.boardHidden}`,
    ]);
    report.push([
      "docs content rendered",
      docs.sections >= 7 &&
        docs.tables >= 4 &&
        docs.codeBlocks >= 2 &&
        docs.tocLinks === docs.sections,
      `${docs.sections} sections · ${docs.tables} tables · ${docs.codeBlocks} code blocks · ${docs.tocLinks} toc links`,
    ]);
    report.push([
      "docs cover the whole product",
      [
        "The workflow",
        "Connecting an agent",
        "Local and shared boards",
        "Troubleshooting",
      ].every((title) => docs.headings.includes(title)),
      docs.headings.join(" / "),
    ]);

    // the table of contents must scroll, not just change the hash
    const tocBefore = await cdp.evaluate(
      `Math.round(document.querySelector('#docs').scrollTop)`,
    );
    const tocBox = await cdp.evaluate(`(() => {
      const link = [...document.querySelectorAll('.docs-toc a')].find((a) => a.dataset.section === 'mcp');
      const r = link.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await cdp.clickPoint(tocBox.x, tocBox.y);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const tocAfter = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        scrollTop: Math.round(document.querySelector('#docs').scrollTop),
        hash: window.location.hash,
        active: document.querySelector('.docs-toc a.active')?.dataset.section ?? null,
        sectionTop: Math.round(document.querySelector('#docs-mcp').getBoundingClientRect().top),
        stillOnDocs: getComputedStyle(document.querySelector('#docs')).display !== 'none',
      })`),
    );
    report.push([
      "table of contents scrolls to the section",
      tocAfter.scrollTop > tocBefore + 200 &&
        tocAfter.active === "mcp" &&
        tocAfter.stillOnDocs,
      `scroll ${tocBefore}→${tocAfter.scrollTop} · active=${tocAfter.active} · section top ${tocAfter.sectionTop}px`,
    ]);

    // the hero CTA must reach the board with the token intact
    // (scroll the docs container back to the top first — the TOC click moved it)
    await cdp.evaluate(`document.querySelector('#docs').scrollTo({ top: 0 })`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await cdp.clickCenter(".docs-cta");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const afterCta = await cdp.evaluate(`(() => ({
      route: window.location.hash,
      token: new URLSearchParams(window.location.search).get('token'),
      boardVisible: getComputedStyle(document.querySelector('#board')).display !== 'none',
      docsHidden: getComputedStyle(document.querySelector('#docs')).display === 'none',
      navActive: document.querySelector('.nav-link.active')?.dataset.route ?? '',
    }))()`);
    report.push([
      "hero CTA opens the board and keeps the token",
      afterCta.route === "#/board" &&
        afterCta.boardVisible &&
        afterCta.docsHidden &&
        afterCta.token !== null,
      `hash=${afterCta.route} token=${afterCta.token ? "kept" : "lost"} nav=${afterCta.navActive}`,
    ]);

    // and a mutation still works after navigating
    const createdAfterNav = await cdp.evaluate(`(async () => {
      const token = new URLSearchParams(window.location.search).get('token') ?? '';
      const response = await fetch('/api/cards' + (token ? '?token=' + encodeURIComponent(token) : ''), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Name': 'browser-check' },
        body: JSON.stringify({ title: 'created from the board view' }),
      });
      return response.status;
    })()`);
    report.push([
      "mutation works after navigation",
      createdAfterNav === 201,
      `status ${createdAfterNav}`,
    ]);

    // back to docs through the nav
    await cdp.clickCenter('.nav-link[data-route="docs"]');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const backToDocs = await cdp.evaluate(
      `getComputedStyle(document.querySelector('#docs')).display !== 'none'`,
    );
    report.push(["nav returns to docs", backToDocs]);

    // the new-card modal is board-only, so return to the board first
    await cdp.clickCenter('.nav-link[data-route="board"]');
    await new Promise((resolve) => setTimeout(resolve, 400));
    await cdp.clickCenter("#new-card");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const modal = await cdp.evaluate(`(() => {
      const el = document.querySelector('#modal');
      const box = el.getBoundingClientRect();
      // Every field measured against the modal's own box: one that hangs out
      // of it is the overflow this check exists for.
      const strays = [...el.querySelectorAll('.field')].filter((f) => {
        const b = f.getBoundingClientRect();
        return b.right > box.right + 0.5 || b.left < box.left - 0.5;
      }).length;
      const project = el.querySelector('.project-picker select');
      return {
        display: getComputedStyle(el).display,
        inputs: el.querySelectorAll('input, textarea').length,
        buttons: [...el.querySelectorAll('button')].map((b) => b.textContent),
        width: Math.round(box.width),
        fitsWidth: el.scrollWidth <= el.clientWidth,
        fitsHeight: box.top >= -0.5 && box.bottom <= window.innerHeight + 0.5,
        strays,
        // The caret is drawn in CSS, so the platform's own arrow must be off —
        // two arrows on one select is what this pins down.
        projectAppearance: project ? getComputedStyle(project).appearance : null,
        projectCaret: el.querySelector('.project-picker')
          ? getComputedStyle(el.querySelector('.project-picker'), '::after').content
          : null,
        projectOptions: project
          ? [...project.options].map((o) => o.value || '(none)')
          : null,
      };
    })()`);
    report.push([
      "new-card modal opens",
      modal.display !== "none" && modal.inputs >= 4,
      `${modal.inputs} fields, buttons: ${modal.buttons.join(" / ")}`,
    ]);
    report.push([
      "the new-card modal holds its own box",
      modal.fitsWidth && modal.fitsHeight && modal.strays === 0,
      `${modal.width}px wide · ${modal.strays} fields outside the box · fits the window: ${modal.fitsHeight}`,
    ]);
    report.push([
      "project is a dropdown of the projects in use",
      Array.isArray(modal.projectOptions) &&
        modal.projectOptions.includes("api") &&
        modal.projectOptions.includes("web"),
      `options: ${(modal.projectOptions ?? []).join(" / ")}`,
    ]);
    report.push([
      "the project picker draws one arrow, not two",
      modal.projectAppearance === "none" &&
        modal.projectCaret !== "none" &&
        modal.projectCaret !== "",
      `appearance: ${modal.projectAppearance} · caret: ${modal.projectCaret}`,
    ]);
    // "new project…" trades the list for a text box, so a slug the board has
    // not seen yet can still be typed.
    await cdp.evaluate(`(() => {
      const select = document.querySelector('.project-picker select');
      select.value = '__new';
      select.dispatchEvent(new Event('change'));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const typer = JSON.parse(
      await cdp.evaluate(`(() => {
        const picker = document.querySelector('.project-picker');
        return JSON.stringify({
          listGone: picker.querySelector('select').hidden,
          boxShown: !picker.querySelector('.project-typer').hidden,
          focused: document.activeElement?.type ?? '',
        });
      })()`),
    );
    report.push([
      "an unseen project can still be typed",
      typer.listGone && typer.boxShown && typer.focused === "text",
      `list hidden: ${typer.listGone} · text box shown: ${typer.boxShown} · focus: ${typer.focused}`,
    ]);
    // click a corner — the centre of the backdrop is covered by the modal itself
    await cdp.clickPoint(6, 6);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const modalClosed = await cdp.evaluate(
      `getComputedStyle(document.querySelector('#modal')).display`,
    );
    report.push([
      "backdrop click closes the modal",
      modalClosed === "none",
      `display: ${modalClosed}`,
    ]);

    /* ------------------------------- events ------------------------------ */

    await cdp.clickCenter('.nav-link[data-route="events"]');
    await new Promise((resolve) => setTimeout(resolve, 800));
    const eventsPage = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        active: document.querySelector('.nav-link.active')?.dataset.route ?? null,
        rows: document.querySelectorAll('.event-row').length,
        cards: [...document.querySelectorAll('.event-card')].filter((el) => /^#\\d+/.test(el.textContent)).length,
        header: document.querySelector('.events-header h1')?.textContent ?? '',
        projects: document.querySelectorAll('.events-project option').length,
        pagerButtons: document.querySelectorAll('.event-pager button').length,
        position: document.querySelector('.event-position')?.textContent ?? '',
      })`),
    );
    report.push([
      "events page lists the log, with a project filter and a pager",
      eventsPage.active === "events" &&
        eventsPage.rows > 0 &&
        eventsPage.cards > 0 &&
        eventsPage.projects >= 2 &&
        eventsPage.pagerButtons === 4 &&
        /Page 1/.test(eventsPage.position),
      `active=${eventsPage.active} · rows=${eventsPage.rows} · card refs=${eventsPage.cards} · projects=${eventsPage.projects} · position="${eventsPage.position}"`,
    ]);

    // The audit log is a page like the others, in the docs page's measure and
    // one type size up from it, opening at 25 rows and saying how many events
    // there are in total.
    const eventsLook = JSON.parse(
      await cdp.evaluate(`(() => {
        const row = document.querySelector('.event-row');
        const size = document.querySelector('.events-size');
        const position = document.querySelector('.event-position')?.textContent ?? '';
        const totals = /(\\d+) of (\\d+)/.exec(position);
        return JSON.stringify({
          panelWidth: Math.round(document.querySelector('.event-panel').getBoundingClientRect().width),
          head: [...document.querySelectorAll('.event-head > *')].map((c) => c.textContent),
          cells: [...document.querySelector('.event-row').children].map((c) => c.classList[0]),
          titleFont: parseFloat(getComputedStyle(document.querySelector('.events-header h1')).fontSize),
          rowFont: parseFloat(getComputedStyle(row).fontSize),
          rowBorder: getComputedStyle(document.querySelector('.event-pager button')).borderTopWidth,
          autoLabel: size?.querySelector('option[value="auto"]')?.textContent ?? '',
          chosen: size?.value ?? '',
          sizes: [...document.querySelectorAll('.events-size')].map((s) => s.value),
          inPager: [...document.querySelectorAll('.events-size')].every((s) => s.closest('.event-pager')),
          refreshIcon: Boolean(document.querySelector('.events-controls button svg')),
          refreshText: document.querySelector('.events-controls button')?.textContent ?? '',
          refreshLabel: document.querySelector('.events-controls button')?.getAttribute('aria-label') ?? '',
          position,
          shown: totals ? Number(totals[1]) : 0,
          total: totals ? Number(totals[2]) : 0,
        });
      })()`),
    );
    report.push([
      "events is laid out as the docs page, in the docs page's measure",
      eventsLook.panelWidth === docs.layoutWidth &&
        eventsLook.head.join(",") === "Time,Project,Card,Event,Actor,Source" &&
        eventsLook.cells.join(",") ===
          [
            "event-time",
            "event-project",
            "event-card",
            "event-desc",
            "event-actor",
            "event-source",
          ].join(",") &&
        eventsLook.titleFont >= 32 &&
        eventsLook.rowFont >= 15.5 &&
        // A real button, not the browser's default grey chrome.
        eventsLook.rowBorder !== "auto" &&
        eventsLook.rowBorder !== "0px",
      `panel=${eventsLook.panelWidth}px · docs=${docs.layoutWidth}px · head=${eventsLook.head.join("/")} · cells=${eventsLook.cells.join("/")} · title=${eventsLook.titleFont}px · row=${eventsLook.rowFont}px · button border=${eventsLook.rowBorder}`,
    ]);
    report.push([
      "the audit log opens at 25 a page, and the pager counts the whole log",
      eventsLook.chosen === "25" &&
        eventsPage.rows === 25 &&
        eventsLook.shown === 25 &&
        eventsLook.total > eventsLook.shown,
      `per page=${eventsLook.chosen} · ${eventsPage.rows} rows · position="${eventsLook.position}"`,
    ]);
    report.push([
      "the row budget rides with the pager, and refresh is a glyph",
      eventsLook.inPager &&
        eventsLook.sizes.length === 2 &&
        eventsLook.sizes.every((value) => value === "25") &&
        eventsLook.refreshIcon &&
        eventsLook.refreshText.trim() === "" &&
        eventsLook.refreshLabel !== "",
      `size selects=${eventsLook.sizes.join("/")} in pager=${eventsLook.inPager} · refresh svg=${eventsLook.refreshIcon} text="${eventsLook.refreshText.trim()}" label="${eventsLook.refreshLabel}"`,
    ]);

    // ...and `auto` is the escape hatch for "give me a screenful", which is what
    // it has to do if a reader is ever going to pick it.
    await cdp.evaluate(`(() => {
      const size = document.querySelector('.events-size');
      size.value = 'auto';
      size.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 900));
    const autoFit = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        rows: document.querySelectorAll('.event-row').length,
        listBottom: Math.round(document.querySelector('.event-list').getBoundingClientRect().bottom),
        viewport: window.innerHeight,
        // Choosing on one pager has to choose on the other, too.
        sizes: [...document.querySelectorAll('.events-size')].map((s) => s.value),
      })`),
    );
    report.push([
      "choosing `auto` fits the window instead, on both pagers",
      autoFit.rows > 0 &&
        autoFit.rows !== 25 &&
        autoFit.listBottom <= autoFit.viewport + 2 &&
        autoFit.sizes.join(",") === "auto,auto",
      `${autoFit.rows} rows · list ends at ${autoFit.listBottom}px of ${autoFit.viewport}px · size selects=${autoFit.sizes.join("/")}`,
    ]);
    // back to the default, so the screenshot is the page as it opens
    await cdp.evaluate(`(() => {
      const size = document.querySelector('.events-size');
      size.value = '25';
      size.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 900));

    // back to the board, so the final screenshot is the board
    await cdp.clickCenter('.nav-link[data-route="board"]');
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The modal, end to end: fill it, create, and find the card on the board.
    // Last, because it writes to the board the assertions above just read.
    await cdp.clickCenter("#new-card");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await cdp.evaluate(`(() => {
      const modal = document.querySelector('#modal');
      // text inputs in document order: title, assignee, reviewer
      modal.querySelectorAll('input[type="text"]')[0].value = 'created from the modal';
      modal.querySelector('.project-picker select').value = 'web';
    })()`);
    await cdp.clickCenter(".modal-actions button.primary");
    await new Promise((resolve) => setTimeout(resolve, 800));
    const created = await cdp.evaluate(
      `[...document.querySelectorAll('.card-title')].some((n) => n.textContent === 'created from the modal')`,
    );
    const createdProject = await cdp.evaluate(
      `[...document.querySelectorAll('.card')].find((c) => c.querySelector('.card-title')?.textContent === 'created from the modal')?.textContent ?? ''`,
    );
    report.push([
      "a card created in the modal lands on the board, in its project",
      created && /project:web/.test(createdProject),
      `on the board: ${created} · ${createdProject.trim()}`,
    ]);

    // screenshot the final state
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(out, Buffer.from(shot.data, "base64"));

    cdp.close();

    /* ------------------------------- report ------------------------------ */

    console.log(`\nbrowser check — ${url}`);
    let failures = 0;
    for (const [label, ok, detail] of report) {
      console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
      if (!ok) failures += 1;
    }
    console.log(
      cdp.consoleErrors.length === 0
        ? "✓ no console errors"
        : `✗ ${cdp.consoleErrors.length} console error(s):\n    ${cdp.consoleErrors.join("\n    ")}`,
    );
    if (cdp.consoleErrors.length > 0) failures += 1;
    console.log(`  screenshot → ${out}\n`);
    process.exitCode = failures === 0 ? 0 : 1;
  } finally {
    if (server) void server.close().catch(() => undefined);
    if (probeServer) void probeServer.close().catch(() => undefined);
    if (probeDir2) rmSync(probeDir2, { recursive: true, force: true });
    cleanup();
  }
}

main().catch((error) => {
  console.error(`browser check failed: ${error.message}`);
  process.exit(1);
});
