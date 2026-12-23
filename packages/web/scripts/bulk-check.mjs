#!/usr/bin/env node
/**
 * Column multi-select check, driven with Playwright against the real Web UI.
 *
 * It seeds cards through the API, then proves the user-facing contract:
 * per-column selection, select-all of rendered cards only, confirmed bulk
 * move/delete, live-move selection pruning, keyboard focus restoration,
 * optimistic revision conflicts, and partial-failure reporting.
 *
 *   pnpm --filter @wayblink/kanbanplus-web bulk-check
 */
/* global window, document */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startServer } from "@wayblink/kanbanplus-server";

const actor = { name: "bulk-checker", type: "human" };

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

let dir = "";
let server = null;
let base = "";
let browser = null;
let page = null;
let consoleErrors = [];
const writeRequests = [];

async function api(path, { method = "GET", body, expected } = {}) {
  const separator = path.includes("?") ? "&" : "?";
  const response = await fetch(`${base}${path}${separator}token=bulk-check`, {
    method,
    headers: {
      "X-Actor-Name": actor.name,
      "X-Actor-Type": actor.type,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload =
    response.status === 204 ? null : await response.json().catch(() => null);
  if (expected === undefined ? !response.ok : response.status !== expected) {
    throw new Error(
      `${method} ${path} returned ${response.status}: ${JSON.stringify(payload)}`,
    );
  }
  return payload;
}

async function create(title, extra = {}) {
  const { card } = await api("/api/cards", {
    method: "POST",
    body: { title, project: "bulk-test", ...extra },
  });
  return card;
}

const cardSelector = (id) => `.card[data-card-id="${id}"]`;
const bulk = ".board-bulk";
const checkbox = (id) => `${cardSelector(id)} .card-select`;
const selectionText = () => page.locator(`${bulk} .bulk-count`).textContent();

try {
  dir = mkdtempSync(join(tmpdir(), "ukb-bulk-check-"));
  server = await startServer({
    dir,
    uiDir: fileURLToPath(new URL("../src", import.meta.url)),
    port: 0,
    token: "bulk-check",
    actor,
    owner: actor.name,
  });
  base = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  // Record every card write the page itself issues. `api()` above runs in
  // Node, so it does not pollute this list.
  page.on("request", (request) => {
    const method = request.method();
    if (!["POST", "PATCH", "DELETE", "PUT"].includes(method)) return;
    let path = "";
    try {
      path = new URL(request.url()).pathname;
    } catch {
      return;
    }
    if (!path.startsWith("/api/cards")) return;
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {
      // A bodyless DELETE is still a write worth counting.
    }
    writeRequests.push({ method, path, body });
  });

  const todoA = await create("Bulk todo A");
  const todoB = await create("Bulk todo B");
  const todoC = await create("Bulk todo C");
  const keep = await create("Bulk keep");

  await page.goto(`${base}/?token=bulk-check#/board`, {
    waitUntil: "networkidle",
  });
  await page.locator(cardSelector(keep.id)).waitFor();

  let refreshRound = 0;
  const dialogAccept = () => page.once("dialog", (dialog) => dialog.accept());
  const dialogDismiss = () => page.once("dialog", (dialog) => dialog.dismiss());

  /** Edit `keep` elsewhere and wait for the SSE-triggered board redraw. */
  async function refreshViaSse() {
    refreshRound += 1;
    await page.evaluate(() => {
      window.__preRefreshFirstCard = document.querySelector("#board .card");
    });
    const boardResponse = page.waitForResponse(
      (response) =>
        response.url().includes("/api/board") &&
        response.request().method() === "GET",
    );
    await api(`/api/cards/${keep.id}`, {
      method: "PATCH",
      body: { title: `Bulk keep (edited ${refreshRound})` },
    });
    await boardResponse;
    await page.waitForFunction(
      () =>
        window.__preRefreshFirstCard !== document.querySelector("#board .card"),
    );
  }

  const selectButton = page.locator("#select-cards");
  check(
    "board opens in browse mode with no visible checkboxes, select-all or bulk bar",
    (await page.locator(`${cardSelector(keep.id)} .card-select`).isHidden()) &&
      (await page.locator(".column-select").first().isHidden()) &&
      (await page.locator(bulk).isHidden()) &&
      (await selectButton.textContent()) === "Select" &&
      (await selectButton.getAttribute("aria-pressed")) === "false",
  );
  await selectButton.click();
  check(
    "Select enters selection mode with checkboxes, select-all and an empty bar",
    (await page.locator(`${cardSelector(keep.id)} .card-select`).isVisible()) &&
      (await page.locator(".column-select").first().isVisible()) &&
      (await page.locator(bulk).isVisible()) &&
      (await selectionText()).includes("0 selected") &&
      (await selectButton.textContent()) === "Exit selection" &&
      (await selectButton.getAttribute("aria-pressed")) === "true" &&
      (await page.locator(`${bulk} .bulk-delete`).isDisabled()),
  );
  await page.keyboard.press("Escape");
  check(
    "Escape leaves selection mode and restores browse",
    (await page.locator(bulk).isHidden()) &&
      (await page
        .locator(`${cardSelector(keep.id)} .card-select`)
        .isHidden()) &&
      (await selectButton.textContent()) === "Select",
  );
  await selectButton.click();
  check(
    "clicking Select again re-enters selection mode with nothing selected",
    (await page.locator(bulk).isVisible()) &&
      (await selectionText()).includes("0 selected"),
  );

  // Selecting is local state; an SSE-driven board refresh must not drop it.
  await page.locator(checkbox(todoA.id)).click();
  check(
    "selecting one card shows the bulk bar",
    (await selectionText()).includes("1 selected"),
    await selectionText(),
  );
  check(
    "clicking the checkbox does not open the card page",
    (await page.locator("#card-page").isHidden()) &&
      locationHash() === "#/board",
  );
  await refreshViaSse();
  check(
    "selection survives an SSE board refresh",
    await page.locator(checkbox(todoA.id)).isChecked(),
  );

  // A live refresh replaces every node in the board and the bulk bar. Focus
  // must come back to the rebuilt control the reader was on.
  await page.locator(checkbox(todoA.id)).focus();
  await refreshViaSse();
  const focusedCardBox = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active?.classList.contains("card-select")) return null;
    return active.closest(".card")?.dataset.cardId ?? null;
  });
  check(
    "SSE refresh keeps focus on the ticked card's checkbox",
    focusedCardBox === String(todoA.id),
    String(focusedCardBox),
  );
  await page.locator('.column[data-column="todo"] .column-select').focus();
  await refreshViaSse();
  const focusedColumnBox = await page.evaluate(() => {
    const active = document.activeElement;
    return active?.classList.contains("column-select")
      ? active.dataset.col
      : null;
  });
  check(
    "SSE refresh keeps focus on the column select-all checkbox",
    focusedColumnBox === "todo",
    String(focusedColumnBox),
  );
  await page.locator(`${bulk} .bulk-target`).focus();
  await refreshViaSse();
  check(
    "SSE refresh keeps focus on the bulk target dropdown",
    (await page.evaluate(() => document.activeElement?.id)) === "bulk-target",
    await page.evaluate(() => document.activeElement?.id ?? "none"),
  );
  await page.locator(`${bulk} .bulk-target`).selectOption("review");
  await page.locator(`${bulk} .bulk-move`).focus();
  await refreshViaSse();
  check(
    "SSE refresh keeps focus on a bulk bar button",
    (await page.evaluate(() => document.activeElement?.id)) === "bulk-move",
    await page.evaluate(() => document.activeElement?.id ?? "none"),
  );

  // If another client moves a ticked card to a different column, the card is
  // still on the board — but its old tick must not follow it there.
  const mover = await create("Bulk moves away");
  await page.locator(cardSelector(mover.id)).waitFor();
  await page.locator(checkbox(mover.id)).click();
  check(
    "two cards selected before the live move",
    (await selectionText()).includes("2 selected"),
    await selectionText(),
  );
  const movedResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/board") &&
      response.request().method() === "GET",
  );
  await api(`/api/cards/${mover.id}/move`, {
    method: "POST",
    body: { to: "review" },
  });
  await movedResponse;
  await page
    .locator(`.column[data-column="review"] ${cardSelector(mover.id)}`)
    .waitFor();
  check(
    "an SSE move to another column drops only that card's tick",
    !(await page.locator(checkbox(mover.id)).isChecked()) &&
      (await page.locator(checkbox(todoA.id)).isChecked()) &&
      (await selectionText()).includes("1 selected"),
    await selectionText(),
  );
  await page.locator(checkbox(todoA.id)).click();
  check(
    "clicking that card clears the last tick",
    (await selectionText()).includes("0 selected"),
    await selectionText(),
  );

  // Keyboard users tick with Space on the focused checkbox; that must not be
  // mistaken for the card's own Space-to-open shortcut.
  await page.locator(checkbox(keep.id)).focus();
  await page.keyboard.press("Space");
  check(
    "Space ticks the focused checkbox without opening the card",
    (await page.locator(checkbox(keep.id)).isChecked()) &&
      (await selectionText()).includes("1 selected") &&
      (await page.locator("#card-page").isHidden()),
    await selectionText(),
  );
  await page.keyboard.press("Space");
  check(
    "Space again clears that card",
    (await selectionText()).includes("0 selected"),
  );

  const todoSelectAll = page.locator(
    '.column[data-column="todo"] .column-select',
  );
  await todoSelectAll.click();
  check(
    "column select-all selects every rendered card",
    (await selectionText()).includes("4 selected") &&
      (await todoSelectAll.isChecked()),
    await selectionText(),
  );
  await todoSelectAll.click();
  check(
    "clicking checked select-all clears that column but stays in selection mode",
    (await page.locator(bulk).isVisible()) &&
      (await selectionText()).includes("0 selected") &&
      (await todoSelectAll.isVisible()),
    await selectionText(),
  );

  // Move three selected cards: A, B, C -> Review. Moving is confirmed, and
  // cancelling must send nothing.
  await todoSelectAll.click();
  await page.locator(checkbox(keep.id)).click();
  check(
    "deselecting updates the count without dropping the others",
    (await selectionText()).includes("3 selected"),
    await selectionText(),
  );
  await page.locator(`${bulk} .bulk-target`).selectOption("review");
  const writesBeforeMoveCancel = writeRequests.length;
  dialogDismiss();
  await page.locator(`${bulk} .bulk-move`).click();
  await page.waitForTimeout(150);
  check(
    "cancelling bulk move sends no write and keeps every tick",
    writeRequests.length === writesBeforeMoveCancel &&
      (await selectionText()).includes("3 selected") &&
      (await api(`/api/cards/${todoA.id}`)).card.state === "todo",
    `${writeRequests.length - writesBeforeMoveCancel} writes`,
  );
  dialogAccept();
  await page.locator(`${bulk} .bulk-move`).click();
  await page.waitForFunction(() =>
    document
      .querySelector("#board-bulk .bulk-count")
      ?.textContent.includes("0 selected"),
  );
  for (const card of [todoA, todoB, todoC]) {
    await page
      .locator(`.column[data-column="review"] ${cardSelector(card.id)}`)
      .waitFor();
    const current = await api(`/api/cards/${card.id}`);
    if (current.card.state !== "review") {
      throw new Error(`#${card.id} stayed in ${current.card.state}`);
    }
  }
  const keepAfterMove = await api(`/api/cards/${keep.id}`);
  check(
    "bulk move lands every selected card in the target column and leaves the rest",
    keepAfterMove.card.state === "todo",
  );
  const movedWrites = writeRequests.filter(
    (write) =>
      write.method === "POST" &&
      [todoA, todoB, todoC].some((card) =>
        write.path.endsWith(`/api/cards/${card.id}/review`),
      ),
  );
  check(
    "bulk move posts each card's snapshot revision",
    movedWrites.length === 3 &&
      movedWrites.every(
        (write) => write.body?.expectedRevision === todoA.revision,
      ),
    JSON.stringify(movedWrites.map((write) => write.body)),
  );

  // Dragging a selected card moves the whole selection too, but only after
  // the same confirmation; dismissing it keeps every card where it was.
  const dragA = await create("Bulk drag A");
  const dragB = await create("Bulk drag B");
  await page.locator(cardSelector(dragB.id)).waitFor();
  await page.locator(checkbox(dragA.id)).click();
  await page.locator(checkbox(dragB.id)).click();
  const writesBeforeDragCancel = writeRequests.length;
  dialogDismiss();
  await page.dragAndDrop(
    cardSelector(dragA.id),
    '.column[data-column="someday"] .card-list',
  );
  await page.waitForTimeout(150);
  check(
    "cancelling a dragged bulk move sends no write and keeps the ticks",
    writeRequests.length === writesBeforeDragCancel &&
      (await selectionText()).includes("2 selected") &&
      (await api(`/api/cards/${dragA.id}`)).card.state === "todo" &&
      (await api(`/api/cards/${dragB.id}`)).card.state === "todo",
    `${writeRequests.length - writesBeforeDragCancel} writes`,
  );
  dialogAccept();
  await page.dragAndDrop(
    cardSelector(dragA.id),
    '.column[data-column="someday"] .card-list',
  );
  await page
    .locator(`.column[data-column="someday"] ${cardSelector(dragB.id)}`)
    .waitFor();
  await page.waitForFunction(() =>
    document
      .querySelector("#board-bulk .bulk-count")
      ?.textContent.includes("0 selected"),
  );
  for (const card of [dragA, dragB]) {
    const current = await api(`/api/cards/${card.id}`);
    if (current.card.state !== "someday") {
      throw new Error(`dragged #${card.id} stayed in ${current.card.state}`);
    }
  }
  check("confirming a dragged bulk move moves the whole selection", true);

  // A lone card drag stays a plain move: no batch confirmation.
  const solo = await create("Bulk solo drag");
  await page.locator(cardSelector(solo.id)).waitFor();
  let soloDialog = false;
  const soloDialogHandler = (dialog) => {
    soloDialog = true;
    void dialog.accept();
  };
  page.on("dialog", soloDialogHandler);
  await page.dragAndDrop(
    cardSelector(solo.id),
    '.column[data-column="review"] .card-list',
  );
  await page
    .locator(`.column[data-column="review"] ${cardSelector(solo.id)}`)
    .waitFor();
  page.off("dialog", soloDialogHandler);
  check(
    "dragging a single unselected card moves it without a batch confirmation",
    !soloDialog && (await api(`/api/cards/${solo.id}`)).card.state === "review",
  );

  // A blocked card cannot enter Doing. Moving blocker + blocked must apply the
  // valid half, keep the failed card selected, and name it in the notice.
  const blocker = await create("Bulk blocker");
  const blocked = await create("Bulk blocked");
  await api(`/api/cards/${blocked.id}/block`, {
    method: "POST",
    body: { blockedBy: blocker.id },
  });
  await page.locator(cardSelector(blocked.id)).waitFor();
  const errorsBeforeFailure = consoleErrors.length;
  await page.locator(checkbox(blocker.id)).click();
  await page.locator(checkbox(blocked.id)).click();
  await page.locator(`${bulk} .bulk-target`).selectOption("doing");
  dialogAccept();
  await page.locator(`${bulk} .bulk-move`).click();
  await page
    .locator(`${bulk} .bulk-notice`)
    .filter({ hasText: `#${blocked.id}` })
    .waitFor();
  const notice = await page.locator(`${bulk} .bulk-notice`).textContent();
  const blockerAfter = await api(`/api/cards/${blocker.id}`);
  const blockedAfter = await api(`/api/cards/${blocked.id}`);
  check(
    "partial failure applies the valid move and leaves the refused card in place",
    blockerAfter.card.state === "doing" && blockedAfter.card.state === "todo",
    `blocker=${blockerAfter.card.state} blocked=${blockedAfter.card.state}`,
  );
  check(
    "failed card stays selected and is named with the success/failure counts",
    (await page.locator(checkbox(blocked.id)).isChecked()) &&
      (await page.locator(bulk).isVisible()) &&
      notice.includes("1 moved, 1 failed"),
    notice,
  );
  const focusAfterPartialMove = await page.evaluate(
    () => document.activeElement?.id ?? null,
  );
  check(
    "a partial move leaves focus on the still-usable retry button",
    focusAfterPartialMove === "bulk-move",
    String(focusAfterPartialMove),
  );
  const refusedErrors = consoleErrors.splice(errorsBeforeFailure);
  check(
    "the refused move is the only console network error",
    refusedErrors.length === 1 && refusedErrors[0].includes("409"),
    refusedErrors.join(" | "),
  );
  await page.locator('.lang-option[data-lang="zh"]').click();
  check(
    "the failure notice follows a language switch without losing the selection",
    (await page.locator(`${bulk} .bulk-notice`).textContent()).includes(
      "已移动 1 张，失败 1 张",
    ) && (await selectionText()).includes("已选 1 张"),
  );
  await page.locator('.lang-option[data-lang="en"]').click();
  await page.locator(`${bulk} .bulk-clear`).click();
  check(
    "Clear selection empties the count and notice but keeps selection mode open",
    (await page.locator(bulk).isVisible()) &&
      (await selectionText()).includes("0 selected") &&
      (await page.locator(`${bulk} .bulk-notice`).count()) === 0 &&
      (await page.locator(checkbox(blocked.id)).isVisible()) &&
      !(await page.locator(checkbox(blocked.id)).isChecked()),
    await selectionText(),
  );

  // More than three failures keep the total in the summary and expose every
  // per-card reason behind a disclosure, retranslated by error code.
  const wideBlocker = await create("Bulk wide blocker");
  const wideBlocked = [];
  for (let index = 0; index < 5; index += 1) {
    const card = await create(`Bulk wide blocked ${index}`);
    await api(`/api/cards/${card.id}/block`, {
      method: "POST",
      body: { blockedBy: wideBlocker.id },
    });
    wideBlocked.push(card);
  }
  await page.locator(cardSelector(wideBlocked.at(-1).id)).waitFor();
  // Relation changes bump revision; let the SSE read land before snapshotting.
  await refreshViaSse();
  for (const card of wideBlocked) await page.locator(checkbox(card.id)).click();
  await page.locator(`${bulk} .bulk-target`).selectOption("doing");
  const errorsBeforeWideFailure = consoleErrors.length;
  dialogAccept();
  await page.locator(`${bulk} .bulk-move`).click();
  const wideNotice = page.locator(`${bulk} .bulk-notice`);
  await wideNotice.filter({ hasText: "0 moved, 5 failed" }).waitFor();
  const wideSummary = await wideNotice
    .locator(".bulk-notice-summary")
    .textContent();
  const wideDetails = wideNotice.locator("details.bulk-failures");
  check(
    "more than three failures keep the total and offer a disclosure",
    wideSummary.includes("0 moved, 5 failed") &&
      (await wideDetails.count()) === 1 &&
      (await wideDetails.locator("summary").textContent()) ===
        "View all 5 failure details",
    wideSummary,
  );
  await wideDetails.locator("summary").click();
  const wideDetailTexts = await wideDetails.locator("li").allTextContents();
  check(
    "expanding the disclosure lists every failed card with its reason",
    (await wideDetails.evaluate((element) => element.open)) &&
      wideDetailTexts.length === 5 &&
      wideBlocked.every((card) =>
        wideDetailTexts.some(
          (text) =>
            text.includes(`#${card.id}`) && text.includes("invalid state"),
        ),
      ),
    wideDetailTexts.join(" | "),
  );
  await refreshViaSse();
  check(
    "an SSE refresh keeps the expanded failure details open and focused",
    (await wideDetails.evaluate((element) => element.open)) &&
      (await wideDetails.locator("li").count()) === 5 &&
      (await page.evaluate(() => document.activeElement?.id)) ===
        "bulk-failures-toggle",
    await page.evaluate(() => document.activeElement?.id ?? "none"),
  );
  await page.locator('.lang-option[data-lang="zh"]').click();
  const wideChinese = await page
    .locator(`${bulk} .bulk-notice`)
    .locator("details.bulk-failures li")
    .allTextContents();
  check(
    "failure details are retranslated from their stored error code",
    (await page
      .locator(`${bulk} .bulk-notice`)
      .filter({ hasText: "查看全部 5 条失败明细" })
      .count()) === 1 &&
      wideChinese.length === 5 &&
      wideChinese.every((text) => text.includes("状态无效")),
    wideChinese.join(" | "),
  );
  check(
    "switching language keeps the failure details open",
    await wideDetails.evaluate((element) => element.open),
  );
  await page.locator('.lang-option[data-lang="en"]').click();
  const wideErrors = consoleErrors.splice(errorsBeforeWideFailure);
  check(
    "the five refused moves are the only console network errors",
    wideErrors.length === 5 && wideErrors.every((text) => text.includes("409")),
    wideErrors.join(" | "),
  );
  await page.locator(`${bulk} .bulk-clear`).click();

  // Delete asks first: dismissing keeps the cards and the selection.
  const delA = await create("Bulk delete A");
  const delB = await create("Bulk delete B");
  const keepDel = await create("Bulk keep after delete");
  await page.locator(cardSelector(keepDel.id)).waitFor();
  await page.locator(checkbox(delA.id)).click();
  await page.locator(checkbox(delB.id)).click();
  dialogDismiss();
  await page.locator(`${bulk} .bulk-delete`).click();
  check(
    "dismissing the delete confirmation keeps cards selected",
    (await api(`/api/cards/${delA.id}`)).card.state === "todo" &&
      (await selectionText()).includes("2 selected"),
  );
  dialogAccept();
  await page.locator(`${bulk} .bulk-delete`).click();
  await page.waitForFunction(() =>
    document
      .querySelector("#board-bulk .bulk-count")
      ?.textContent.includes("0 selected"),
  );
  const delAGone = await api(`/api/cards/${delA.id}`, { expected: 404 });
  const delBGone = await api(`/api/cards/${delB.id}`, { expected: 404 });
  const keepDelAfter = await api(`/api/cards/${keepDel.id}`);
  check(
    "confirmed bulk delete removes exactly the selected cards",
    delAGone.error && delBGone.error && keepDelAfter.card.id === keepDel.id,
  );

  // A search narrows the board: select-all may only take the cards shown.
  const filterA = await create("Filter needle alpha", {
    project: "bulk-filter",
  });
  const filterB = await create("Filter needle beta", {
    project: "bulk-filter",
  });
  const filterC = await create("Filter needle hidden", {
    project: "bulk-other",
  });
  await page.locator(cardSelector(filterC.id)).waitFor();
  await page.locator("#filter-q").fill("Filter needle");
  await page.waitForFunction(
    () => document.querySelectorAll("#board .card").length === 3,
  );
  await page.locator('.column[data-column="todo"] .column-select').click();
  check(
    "select-all under a search takes only matching cards",
    (await selectionText()).includes("3 selected") &&
      (await page.locator(checkbox(filterA.id)).isChecked()) &&
      (await page.locator(checkbox(filterB.id)).isChecked()) &&
      (await page.locator(checkbox(filterC.id)).isChecked()),
    await selectionText(),
  );
  await page.locator("#filter-q").fill("");
  await page.waitForFunction(
    () => document.querySelectorAll("#board .card").length > 3,
  );
  check(
    "clearing the search keeps only the previously visible cards selected",
    (await selectionText()).includes("3 selected") &&
      !(await page.locator(checkbox(keepDel.id)).isChecked()) &&
      (await page.locator(checkbox(filterA.id)).isChecked()),
    await selectionText(),
  );
  await page.locator(`${bulk} .bulk-clear`).click();

  // A project filter narrows both the server read and what select-all takes.
  const projectResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/board") &&
      response.request().method() === "GET",
  );
  await page.locator("#filter-project").selectOption("bulk-filter");
  await projectResponse;
  await page.waitForFunction(
    () => document.querySelectorAll("#board .card").length === 2,
  );
  await page.locator('.column[data-column="todo"] .column-select').click();
  check(
    "select-all under a project filter takes only that project's cards",
    (await selectionText()).includes("2 selected") &&
      (await page.locator(checkbox(filterA.id)).isChecked()) &&
      (await page.locator(checkbox(filterB.id)).isChecked()),
    await selectionText(),
  );
  const otherProjectResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/board") &&
      response.request().method() === "GET",
  );
  await page.locator("#filter-project").selectOption("bulk-other");
  await otherProjectResponse;
  await page.locator(cardSelector(filterC.id)).waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll("#board .card").length === 1,
  );
  check(
    "changing project drops ticks on cards that left the filter",
    (await selectionText()).includes("0 selected") &&
      !(await page.locator(checkbox(filterC.id)).isChecked()),
    await selectionText(),
  );
  await page.locator('.column[data-column="todo"] .column-select').click();
  check(
    "select-all after a project filter selects only the new visible slice",
    (await selectionText()).includes("1 selected") &&
      (await page.locator(checkbox(filterC.id)).isChecked()),
    await selectionText(),
  );
  await page.locator(`${bulk} .bulk-clear`).click();
  const resetProjectResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/board") &&
      response.request().method() === "GET",
  );
  await page.locator("#filter-project").selectOption("");
  await resetProjectResponse;
  await page.waitForFunction(
    () => document.querySelectorAll("#board .card").length > 3,
  );

  // A card changed by another client while the move confirmation is open is
  // refused with a 409 rather than silently moved using yesterday's snapshot.
  const raceMovingA = await create("Bulk race move A");
  const raceMovingB = await create("Bulk race move B");
  await page.locator(cardSelector(raceMovingB.id)).waitFor();
  await page.locator(checkbox(raceMovingA.id)).click();
  await page.locator(checkbox(raceMovingB.id)).click();
  await page.locator(`${bulk} .bulk-target`).selectOption("doing");
  const errorsBeforeRaceMove = consoleErrors.length;
  page.once("dialog", async (dialog) => {
    await api(`/api/cards/${raceMovingB.id}/move`, {
      method: "POST",
      body: { to: "review" },
    });
    await dialog.accept();
  });
  await page.locator(`${bulk} .bulk-move`).click();
  await page
    .locator(`${bulk} .bulk-notice`)
    .filter({ hasText: `#${raceMovingB.id}` })
    .waitFor();
  const raceMoveNotice = await page
    .locator(`${bulk} .bulk-notice`)
    .textContent();
  const raceMovedA = await api(`/api/cards/${raceMovingA.id}`);
  const raceMovedB = await api(`/api/cards/${raceMovingB.id}`);
  check(
    "a bulk move reports the card another client moved after the snapshot",
    raceMovedA.card.state === "doing" &&
      raceMovedB.card.state === "review" &&
      raceMoveNotice.includes(`#${raceMovingB.id}`) &&
      raceMoveNotice.includes("revision conflict"),
    raceMoveNotice,
  );
  const raceMoveErrors = consoleErrors.splice(errorsBeforeRaceMove);
  check(
    "the refused bulk move is the only extra console error",
    raceMoveErrors.length === 1 && raceMoveErrors[0].includes("409"),
    raceMoveErrors.join(" | "),
  );
  await page.locator("#select-cards").click();
  await page.locator("#select-cards").click();

  // The same guarantee for deletion: the moved card must still exist.
  const raceDeleteA = await create("Bulk race delete A");
  const raceDeleteB = await create("Bulk race delete B");
  await page.locator(cardSelector(raceDeleteB.id)).waitFor();
  await page.locator(checkbox(raceDeleteA.id)).click();
  await page.locator(checkbox(raceDeleteB.id)).click();
  const errorsBeforeRaceDelete = consoleErrors.length;
  page.once("dialog", async (dialog) => {
    await api(`/api/cards/${raceDeleteB.id}/move`, {
      method: "POST",
      body: { to: "review" },
    });
    await dialog.accept();
  });
  await page.locator(`${bulk} .bulk-delete`).click();
  await page
    .locator(`${bulk} .bulk-notice`)
    .filter({ hasText: `#${raceDeleteB.id}` })
    .waitFor();
  const raceDeleteNotice = await page
    .locator(`${bulk} .bulk-notice`)
    .textContent();
  const raceDeletedAGone = await api(`/api/cards/${raceDeleteA.id}`, {
    expected: 404,
  });
  const raceDeletedB = await api(`/api/cards/${raceDeleteB.id}`);
  check(
    "bulk delete refuses a card moved after the snapshot instead of deleting it",
    raceDeletedAGone.error &&
      raceDeletedB.card.state === "review" &&
      raceDeleteNotice.includes(`#${raceDeleteB.id}`) &&
      raceDeleteNotice.includes("revision conflict"),
    raceDeleteNotice,
  );
  const focusAfterPartialDelete = await page.evaluate(
    () => document.activeElement?.id ?? null,
  );
  check(
    "a partial delete with no selection left focuses its failure notice",
    focusAfterPartialDelete === "bulk-notice",
    String(focusAfterPartialDelete),
  );
  const raceDeleteWrites = writeRequests.filter(
    (write) =>
      write.method === "DELETE" &&
      [raceDeleteA.id, raceDeleteB.id].some((id) =>
        write.path.endsWith(`/api/cards/${id}`),
      ),
  );
  check(
    "every bulk delete carries the revision captured at confirmation",
    raceDeleteWrites.length === 2 &&
      raceDeleteWrites.every(
        (write) => write.body?.expectedRevision === raceDeleteA.revision,
      ),
    JSON.stringify(raceDeleteWrites.map((write) => write.body)),
  );
  const raceDeleteErrors = consoleErrors.splice(errorsBeforeRaceDelete);
  check(
    "the refused bulk delete is the only extra console error",
    raceDeleteErrors.length === 1 && raceDeleteErrors[0].includes("409"),
    raceDeleteErrors.join(" | "),
  );

  // The confirmation names exactly the cards that will change. While the
  // first request is held, another client moves B into the destination and
  // moves C (which was selected but already in Review, so it was not part of
  // the confirmed change set) out of it. The loop must still send B's guarded
  // request — it fails with 409 — and must not touch C.
  const frozenA = await create("Bulk frozen snapshot A");
  const frozenB = await create("Bulk frozen snapshot B");
  const frozenC = await create("Bulk frozen snapshot C");
  await api(`/api/cards/${frozenC.id}/move`, {
    method: "POST",
    body: { to: "review" },
  });
  await page
    .locator(`.column[data-column="review"] ${cardSelector(frozenC.id)}`)
    .waitFor();
  await page.locator(cardSelector(frozenA.id)).waitFor();
  await page.locator(cardSelector(frozenB.id)).waitFor();
  await page.locator(checkbox(frozenA.id)).click();
  await page.locator(checkbox(frozenB.id)).click();
  await page.locator(checkbox(frozenC.id)).click();
  await page.locator(`${bulk} .bulk-target`).selectOption("review");

  let frozenPrompt = "";
  let markFrozenAArrived;
  let releaseFrozenA;
  const frozenAArrived = new Promise((resolve) => {
    markFrozenAArrived = resolve;
  });
  const frozenARelease = new Promise((resolve) => {
    releaseFrozenA = resolve;
  });
  // Moving to Review uses the review action endpoint, not /move.
  const frozenAPattern = new RegExp(`/api/cards/${frozenA.id}/review(?:\\?|$)`);
  await page.route(frozenAPattern, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    markFrozenAArrived();
    await frozenARelease;
    await route.continue();
  });
  const errorsBeforeFrozen = consoleErrors.length;
  page.once("dialog", (dialog) => {
    frozenPrompt = dialog.message();
    void dialog.accept();
  });
  await page.locator(`${bulk} .bulk-move`).click();
  await frozenAArrived;
  await api(`/api/cards/${frozenB.id}/move`, {
    method: "POST",
    body: { to: "review" },
  });
  await api(`/api/cards/${frozenC.id}/move`, {
    method: "POST",
    body: { to: "todo" },
  });
  // Let the page consume the SSE updates before releasing the held request.
  await page
    .locator(`.column[data-column="review"] ${cardSelector(frozenB.id)}`)
    .waitFor();
  await page
    .locator(`.column[data-column="todo"] ${cardSelector(frozenC.id)}`)
    .waitFor();
  releaseFrozenA();
  await page
    .locator(`${bulk} .bulk-notice`)
    .filter({ hasText: `#${frozenB.id}` })
    .waitFor();
  await page.unroute(frozenAPattern);
  const frozenAAfter = await api(`/api/cards/${frozenA.id}`);
  const frozenBAfter = await api(`/api/cards/${frozenB.id}`);
  const frozenCAfter = await api(`/api/cards/${frozenC.id}`);
  const frozenNotice = await page.locator(`${bulk} .bulk-notice`).textContent();
  const frozenWrites = writeRequests.filter(
    (write) =>
      write.method === "POST" &&
      [frozenA.id, frozenB.id, frozenC.id].some((id) =>
        write.path.startsWith(`/api/cards/${id}/`),
      ),
  );
  const frozenBWrites = frozenWrites.filter((write) =>
    write.path.endsWith(`/api/cards/${frozenB.id}/review`),
  );
  const frozenCWrites = frozenWrites.filter((write) =>
    write.path.startsWith(`/api/cards/${frozenC.id}/`),
  );
  check(
    "a bulk move keeps the confirmed changing snapshot across live updates",
    frozenPrompt.includes("2 selected cards") &&
      frozenAAfter.card.state === "review" &&
      frozenBAfter.card.state === "review" &&
      frozenCAfter.card.state === "todo" &&
      frozenBWrites.length === 1 &&
      frozenBWrites[0].body?.expectedRevision === frozenB.revision &&
      frozenCWrites.length === 0 &&
      frozenNotice.includes(`#${frozenB.id}`) &&
      frozenNotice.includes("revision conflict"),
    `prompt=${frozenPrompt} A=${frozenAAfter.card.state} B=${frozenBAfter.card.state} C=${frozenCAfter.card.state} notice=${frozenNotice}`,
  );
  const focusAfterFrozenMove = await page.evaluate(
    () => document.activeElement?.id ?? null,
  );
  check(
    "a partial move with no selection left focuses the failure notice",
    focusAfterFrozenMove === "bulk-notice",
    String(focusAfterFrozenMove),
  );
  const frozenErrors = consoleErrors.splice(errorsBeforeFrozen);
  check(
    "the refused frozen-snapshot move is the only extra console error",
    frozenErrors.length === 1 && frozenErrors[0].includes("409"),
    frozenErrors.join(" | "),
  );

  // A collapsed Done column renders only a preview. Select-all must only take
  // what is on screen; expanding first is what makes the hidden ones eligible.
  const doneCards = [];
  for (let index = 0; index < 10; index += 1) {
    const card = await create(`Bulk done ${index}`);
    await api(`/api/cards/${card.id}/done`, {
      method: "POST",
      body: {},
    });
    doneCards.push(card);
  }
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.column[data-column="done"] .card').length ===
      8,
  );
  const doneSelectAll = page.locator(
    '.column[data-column="done"] .column-select',
  );
  await doneSelectAll.click();
  check(
    "done select-all selects only the rendered preview cards",
    (await selectionText()).includes("8 selected"),
    await selectionText(),
  );
  await page.locator('.column[data-column="done"] .column-more').click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('.column[data-column="done"] .card').length ===
      10,
  );
  check(
    "expanded Done reports a partial (indeterminate) selection",
    await doneSelectAll.evaluate((element) => element.indeterminate),
  );
  await doneSelectAll.click();
  check(
    "after expansion select-all includes the other two cards",
    (await selectionText()).includes("10 selected"),
    await selectionText(),
  );

  // Switching language rebuilds the board; the ticked cards and their count
  // must survive, and the bar must come back translated.
  await page.locator('.lang-option[data-lang="zh"]').click();
  check(
    "switching language keeps the selection and translates the bar",
    (await selectionText()).includes("已选 10 张") &&
      (await page.locator(`${bulk} .bulk-delete`).textContent()) ===
        "删除所选" &&
      (await page
        .locator(`${bulk} .bulk-target option`)
        .first()
        .textContent()) === "移动到…" &&
      (await page.locator("#select-cards").textContent()) === "退出选择",
    await selectionText(),
  );
  await page.screenshot({ path: "/tmp/ukb-bulk-check.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  const narrowOverflow = await page
    .locator(bulk)
    .evaluate((element) => element.scrollWidth - element.clientWidth);
  check(
    "bulk bar wraps without horizontal overflow on a narrow viewport",
    narrowOverflow <= 1,
    `${narrowOverflow}px`,
  );

  await page.locator("#select-cards").click();
  check(
    "Exit selection clears every tick and returns to browse mode",
    (await page.locator(bulk).isHidden()) &&
      (await page.locator(".column-select").first().isHidden()) &&
      (await page
        .locator(`${cardSelector(doneCards.at(-1).id)} .card-select`)
        .isHidden()) &&
      (await page.locator("#select-cards").textContent()) === "选择" &&
      (await page.locator("#select-cards").getAttribute("aria-pressed")) ===
        "false",
  );

  // The mode is board-local; leaving the page must not leave it armed.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.locator("#select-cards").click();
  await page.locator('.nav-link[data-route="insights"]').click();
  await page.locator('.nav-link[data-route="board"]').click();
  await page.locator(cardSelector(doneCards.at(-1).id)).waitFor();
  check(
    "leaving the board resets selection mode",
    (await page.locator(bulk).isHidden()) &&
      (await page.locator("#select-cards").textContent()) === "选择" &&
      (await page
        .locator(`${cardSelector(doneCards.at(-1).id)} .card-select`)
        .isHidden()),
  );

  check(
    "no console errors",
    consoleErrors.length === 0,
    consoleErrors.slice(0, 2).join(" | "),
  );
} catch (error) {
  failures += 1;
  console.error(`✗ bulk check aborted: ${error?.stack ?? error}`);
} finally {
  if (browser) await browser.close().catch(() => undefined);
  if (server) await server.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
}

console.log(`  screenshot → /tmp/ukb-bulk-check.png\n`);
process.exitCode = failures === 0 ? 0 : 1;

function locationHash() {
  return new URL(page.url()).hash;
}
