import { describe, expect, it } from "vitest";
import { KanbanError } from "../src/errors.js";
import { MemoryEventLog } from "../src/event-log.js";
import { Kanban } from "../src/kanban.js";
import type { Actor } from "../src/types.js";

const human: Actor = { type: "human", name: "jyxc" };
const other: Actor = { type: "agent", name: "codex" };

function makeKanban(): Kanban {
  return new Kanban({ log: new MemoryEventLog() });
}

async function todo(
  kanban: Kanban,
  title: string,
  extra: Omit<Parameters<Kanban["add"]>[0], "title"> = {},
) {
  return (await kanban.add({ title, ...extra }, human)).card;
}

describe("merge", () => {
  it("absorbs a source card into the target and retires the source", async () => {
    const kanban = makeKanban();
    const target = await todo(kanban, "弹窗精简", {
      body: "## 验收\n- 去掉说明",
      project: "civil-forest",
      subproject: "forest",
    });
    const source = await todo(kanban, "文案调整", {
      body: "## 验收\n- 改 placeholder",
      project: "civil-forest",
      subproject: "forest",
    });
    await kanban.addNote(
      source.id,
      { text: "设计稿", url: "docs/a.md" },
      human,
    );

    const result = await kanban.merge(target.id, [source.id], human, "cli");

    const mergedTarget = (await kanban.card(target.id))!;
    const mergedSource = (await kanban.card(source.id))!;
    expect(result.card.id).toBe(target.id);
    expect(mergedTarget.title).toBe("弹窗精简");
    expect(mergedTarget.state).toBe("todo");
    expect(mergedTarget.body).toContain("去掉说明");
    expect(mergedTarget.body).toContain("改 placeholder");
    expect(mergedTarget.body).toContain(`#${source.id}`);
    expect(mergedTarget.notes.map((note) => note.text)).toContain(
      `[#${source.id}] 设计稿`,
    );
    expect(mergedTarget.notes[0]?.url).toBe("docs/a.md");
    expect(mergedSource.state).toBe("done");
    expect(mergedSource.mergedInto).toBe(target.id);

    const sourceHistory = await kanban.history(source.id);
    expect(sourceHistory.map((event) => event.type)).toContain("card.merged");
    expect(sourceHistory.at(-1)?.payload).toEqual({ into: target.id });
  });

  it("refuses cards outside the same scope or workflow position", async () => {
    const kanban = makeKanban();
    const a = await todo(kanban, "A", { project: "p", subproject: "s1" });
    const b = await todo(kanban, "B", { project: "p", subproject: "s2" });
    const c = await todo(kanban, "C", { project: "p", subproject: "s1" });
    const elsewhere = await todo(kanban, "D", { project: "q" });

    await expect(
      kanban.merge(a.id, [b.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      kanban.merge(a.id, [elsewhere.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await kanban.claim(c.id, human, "cli");
    await expect(
      kanban.merge(a.id, [c.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      kanban.merge(c.id, [a.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });

    await expect(
      kanban.merge(a.id, [a.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      kanban.merge(a.id, [b.id, b.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(kanban.merge(a.id, [], human, "cli")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses umbrella cards and children of different umbrellas", async () => {
    const kanban = makeKanban();
    const epic = await todo(kanban, "阶段伞");
    const part = await todo(kanban, "子卡");
    await kanban.parent(part.id, epic.id, human, "cli");

    const leaf = await todo(kanban, "叶子");
    await expect(
      kanban.merge(leaf.id, [epic.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      kanban.merge(epic.id, [leaf.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });

    const epic2 = await todo(kanban, "另一阶段伞");
    await kanban.claim(epic2.id, human, "cli");
    const part2 = await todo(kanban, "另一个子卡");
    await kanban.parent(part2.id, epic2.id, human, "cli");
    await kanban.claim(epic.id, human, "cli");

    await expect(
      kanban.merge(part.id, [part2.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("enforces the cooperative permission guard", async () => {
    const kanban = makeKanban();
    const target = (await kanban.add({ title: "T" }, human)).card;
    const source = (await kanban.add({ title: "S" }, human)).card;
    await expect(
      kanban.merge(target.id, [source.id], other, "cli"),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("migrates upstream and downstream dependencies to the target", async () => {
    const kanban = makeKanban();
    const upstream = await todo(kanban, "上游");
    const downstream = await todo(kanban, "下游");
    const target = await todo(kanban, "主卡");
    const source = await todo(kanban, "从卡");
    await kanban.block(source.id, upstream.id, human, "cli");
    await kanban.block(downstream.id, source.id, human, "cli");
    await kanban.block(downstream.id, target.id, human, "cli");

    await kanban.merge(target.id, [source.id], human, "cli");

    const mergedTarget = (await kanban.card(target.id))!;
    const mergedSource = (await kanban.card(source.id))!;
    const mergedDown = (await kanban.card(downstream.id))!;
    const mergedUp = (await kanban.card(upstream.id))!;
    expect(mergedTarget.blockedBy).toEqual([upstream.id]);
    expect(mergedTarget.blocks).toEqual([downstream.id]);
    expect(mergedDown.blockedBy).toEqual([target.id]);
    expect(mergedSource.blockedBy).toEqual([]);
    expect(mergedSource.blocks).toEqual([]);
    expect(mergedUp.blocks).toEqual([target.id]);

    // The downstream card can only start once the merged target is done.
    await kanban.done(upstream.id, human, "cli");
    await kanban.claim(target.id, human, "cli");
    await expect(
      kanban.claim(downstream.id, human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("refuses a merge whose dependency migration would create a cycle", async () => {
    const kanban = makeKanban();
    const target = await todo(kanban, "主卡");
    const source = await todo(kanban, "从卡");
    const downstream = await todo(kanban, "下游");
    await kanban.block(downstream.id, source.id, human, "cli");
    await kanban.block(target.id, downstream.id, human, "cli");

    await expect(
      kanban.merge(target.id, [source.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await kanban.card(source.id))?.state).toBe("todo");
    expect((await kanban.card(source.id))?.mergedInto).toBeNull();
    expect((await kanban.card(target.id))?.blockedBy).toEqual([downstream.id]);
  });

  it("keeps a merged source frozen and the merged target protected", async () => {
    const kanban = makeKanban();
    const target = await todo(kanban, "主卡");
    const source = await todo(kanban, "从卡");
    await kanban.merge(target.id, [source.id], human, "cli");

    await expect(kanban.reopen(source.id, human, "cli")).rejects.toMatchObject({
      code: "invalid_state",
    });
    await expect(
      kanban.move(source.id, "doing", human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      kanban.edit(source.id, { body: "x" }, human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    await expect(kanban.remove(target.id, human, "cli")).rejects.toMatchObject({
      code: "invalid_state",
    });
    await expect(
      kanban.merge(target.id, [source.id], human, "cli"),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("merges several sources in one atomic operation and appends once", async () => {
    const kanban = makeKanban();
    const target = await todo(kanban, "主卡", { body: "主体验收" });
    const s1 = await todo(kanban, "从卡一", { body: "验收一" });
    const s2 = await todo(kanban, "从卡二", { body: "验收二" });

    const before = (await kanban.events()).length;
    await kanban.merge(target.id, [s1.id, s2.id], human, "cli");
    const events = await kanban.events();
    const added = events.slice(before);

    const mergedTarget = (await kanban.card(target.id))!;
    expect(mergedTarget.body).toContain("主体验收");
    expect(mergedTarget.body).toContain("验收一");
    expect(mergedTarget.body).toContain("验收二");
    expect((await kanban.card(s1.id))?.mergedInto).toBe(target.id);
    expect((await kanban.card(s2.id))?.mergedInto).toBe(target.id);
    // Every event of the operation landed under one atomic append; the merged
    // source histories carry their own card.merged marker.
    expect(added.filter((event) => event.type === "card.merged")).toHaveLength(
      2,
    );
  });

  it("re-checks the merge guard inside the append transaction", async () => {
    const log = new MemoryEventLog();
    const kanban = new Kanban({ log });
    const target = await todo(kanban, "主卡");
    const source = await todo(kanban, "从卡");

    // A concurrent writer claims the source after the caller read it but
    // before the append; the transaction-local guard must see the fresh replay
    // and refuse without writing anything.
    const racing = Object.create(log) as MemoryEventLog;
    racing.append = async (rows, options) => {
      await log.append(
        [
          {
            actor: other,
            source: "cli",
            type: "card.moved",
            cardId: source.id,
            payload: {
              from: "todo",
              to: "doing",
              action: "claim",
              patch: { assignee: other.name },
            },
          },
        ],
        {},
      );
      return log.append(rows, options);
    };
    const racingKanban = new Kanban({ log: racing });
    // Prime the racing board's projection with the cards.
    await racingKanban.cards();

    let error: unknown;
    try {
      await racingKanban.merge(target.id, [source.id], human, "cli");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(KanbanError);
    expect((error as KanbanError).code).toBe("invalid_state");
    // The racing claim is the only write that landed; none of the merge
    // events were appended.
    expect((await kanban.card(source.id))?.state).toBe("doing");
    expect((await kanban.card(source.id))?.mergedInto).toBeNull();
    expect(
      (await kanban.history(source.id)).some(
        (event) => event.type === "card.merged",
      ),
    ).toBe(false);
  });
});
