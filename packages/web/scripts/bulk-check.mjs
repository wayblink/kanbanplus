#!/usr/bin/env node
/**
 * Column multi-select check, driven with Playwright against the real Web UI.
 *
 * It seeds cards through the API, then proves the user-facing contract:
 * per-column selection, select-all of rendered cards only, bulk move with a
 * partial failure kept selected and named, and confirmed bulk delete.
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

const dir = mkdtempSync(join(tmpdir(), "ukb-bulk-check-"));
const actor = { name: "bulk-checker", type: "human" };
const server = await startServer({
  dir,
  uiDir: fileURLToPath(new URL("../src", import.meta.url)),
  port: 0,
  token: "bulk-check",
  actor,
  owner: actor.name,
});
const base = `http://127.0.0.1:${server.port}`;

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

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

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const consoleErrors = [];
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("pageerror", (error) => consoleErrors.push(error.message));

try {
  const todoA = await create("Bulk todo A");
  const todoB = await create("Bulk todo B");
  const todoC = await create("Bulk todo C");
  const keep = await create("Bulk keep");

  await page.goto(`${base}/?token=bulk-check#/board`, {
    waitUntil: "networkidle",
  });
  await page.locator(cardSelector(keep.id)).waitFor();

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
  const nextBoard = page.waitForResponse(
    (response) =>
      response.url().includes("/api/board") &&
      response.request().method() === "GET",
  );
  await page.evaluate(() => {
    window.__oldFirstCard = document.querySelector("#board .card");
  });
  await api(`/api/cards/${keep.id}`, {
    method: "PATCH",
    body: { title: "Bulk keep (edited)" },
  });
  await nextBoard;
  await page.waitForFunction(
    () => window.__oldFirstCard !== document.querySelector("#board .card"),
  );
  check(
    "selection survives an SSE board refresh",
    await page.locator(checkbox(todoA.id)).isChecked(),
  );

  // Keyboard users tick with Space on the focused checkbox; that must not be
  // mistaken for the card's own Space-to-open shortcut.
  await page.locator(checkbox(keep.id)).focus();
  await page.keyboard.press("Space");
  check(
    "Space ticks the focused checkbox without opening the card",
    (await page.locator(checkbox(keep.id)).isChecked()) &&
      (await selectionText()).includes("2 selected") &&
      (await page.locator("#card-page").isHidden()),
    await selectionText(),
  );
  await page.keyboard.press("Space");
  check(
    "Space again clears that card",
    (await selectionText()).includes("1 selected"),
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

  // Move three selected cards: A, B, C -> Review.
  await todoSelectAll.click();
  await page.locator(checkbox(keep.id)).click();
  check(
    "deselecting updates the count without dropping the others",
    (await selectionText()).includes("3 selected"),
    await selectionText(),
  );
  await page.locator(`${bulk} .bulk-target`).selectOption("review");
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

  // Dragging a selected card moves the whole selection out of the box too.
  const dragA = await create("Bulk drag A");
  const dragB = await create("Bulk drag B");
  await page.locator(cardSelector(dragB.id)).waitFor();
  await page.locator(checkbox(dragA.id)).click();
  await page.locator(checkbox(dragB.id)).click();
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
  check("dragging one selected card moves the whole selection", true);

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

  // Delete asks first: dismissing keeps the cards and the selection.
  const delA = await create("Bulk delete A");
  const delB = await create("Bulk delete B");
  const keepDel = await create("Bulk keep after delete");
  await page.locator(cardSelector(keepDel.id)).waitFor();
  await page.locator(checkbox(delA.id)).click();
  await page.locator(checkbox(delB.id)).click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.locator(`${bulk} .bulk-delete`).click();
  check(
    "dismissing the delete confirmation keeps cards selected",
    (await api(`/api/cards/${delA.id}`)).card.state === "todo" &&
      (await selectionText()).includes("2 selected"),
  );
  page.once("dialog", (dialog) => dialog.accept());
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
} finally {
  await browser.close();
  await server.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`  screenshot → /tmp/ukb-bulk-check.png\n`);
process.exitCode = failures === 0 ? 0 : 1;

function locationHash() {
  return new URL(page.url()).hash;
}
