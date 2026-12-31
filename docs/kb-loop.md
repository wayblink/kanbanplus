# `/kb-loop` — Continuous Multi-Model Delivery Loop

`/kb-loop` turns a **single project's** KanbanPlus board into a self-driving, slot-based engineering pipeline inside DeepSeek Harness (or any agent runtime with subagent model routing).

Instead of asking one agent session to remember a 20-step plan — or waiting for an entire batch of cards to finish before starting the next wave — `/kb-loop` coordinates **per-stage models** over isolated `git worktree` checkouts, refills freed slots immediately, and enforces an **independent read-only review gate** before any card is marked `done`.

![KanbanPlus architecture and /kb-loop pipeline](kb-loop-architecture.png)

---

## Why a board-backed loop instead of a single chat?

1. **Dependencies survive crashes and context resets.** The source of truth is KanbanPlus (`kb board --project <p>`), not an agent's ephemeral memory.
2. **No straggler bottleneck.** Traditional wave/batch loops sit idle while one slow card finishes. `/kb-loop` uses a **sliding concurrency window** (`min–max`, e.g. `2–6`): the moment any subagent returns, its freed slot claims the next ready, non-conflicting card.
3. **Separation of powers across models.** A model reviewing its own code often misses its own blind spots. `/kb-loop` lets you assign different models to `orchestrator`, `dev`, `fix`, and `review` — for example: **Gemini** as lead orchestrator, **DeepSeek** for parallel dev & post-review fixes, and **GPT** as an independent read-only reviewer.
4. **Strict single-project blast radius.** `/kb-loop` locks onto exactly one `<project>` (or `<project>/<subproject>` / `#<umbrella>`) and refuses to scan or touch cards from other projects.

---

## Quick Start

### 1. Link the skill (once per machine)

```bash
mkdir -p ~/.agents/skills
ln -sfn /path/to/kanbanplus/packages/pi/skills/kb-loop ~/.agents/skills/kb-loop
```

### 2. Configure machine defaults (optional, recommended)

Add a `loop` block to `~/.config/ukb/config.json` (KanbanPlus ignores unknown keys in older front doors, so existing CLI/Web/DSH configs remain compatible):

```json
{
  "owner": "your-name",
  "loop": {
    "models": {
      "orchestrator": "<gemini-provider>/<gemini-model>",
      "dev": "<deepseek-provider>/<deepseek-model>",
      "fix": "<deepseek-provider>/<deepseek-model>",
      "review": "<gpt-provider>/<gpt-model>"
    },
    "concurrency": {
      "min": 2,
      "max": 6,
      "reserveReview": 1
    },
    "projects": {
      "my-repo": {
        "models": {
          "review": "<gpt-provider>/<gpt-model>:xhigh"
        },
        "concurrency": {
          "min": 2,
          "max": 4,
          "reserveReview": 1
        }
      }
    }
  }
}
```

You can also place project-specific overrides in `.kb-loop.json` at the repository root.

**Resolution priority (highest wins, merged per field):**

1. CLI flags (`--orchestrator-model`, `--dev-model`, `--fix-model`, `--review-model`, `--concurrency`, `--reserve-review`)
2. Repository `.kb-loop.json` (or legacy `.ukb-loop.json`)
3. Machine config `loop.projects.<project>`
4. Machine config `loop.models` & `loop.concurrency`
5. Built-in fallbacks (`concurrency: 1–6, reserveReview: 1`; independent model for `review`)

### 3. Prepare cards with target files & acceptance criteria

Every card you want `/kb-loop` to pick up should carry:

- `--project <slug>` matching the repository;
- `--body` listing **target files** (used for dynamic write-scope conflict avoidance) and **acceptance criteria** (verified by the independent reviewer);
- `kb block <id> --by <upstream>` for ordering and `kb parent <id> --of <umbrella>` for grouping.

```bash
kb add "Add token refresh middleware" \
  --project web-api \
  --body "Target: src/auth/refresh.ts, tests/auth/refresh.test.ts. AC: rotates refresh token once, rejects reuse with 401."
```

### 4. Launch `/kb-loop`

```text
/kb-loop web-api
```

At startup, `/kb-loop` automatically:

1. Locks the single target project (`web-api`);
2. Discovers authorized models on your machine;
3. Opens a **single 5-question interactive picker** pre-filled with your defaults (`(Recommended)`) so you can confirm or adjust `orchestrator`, `dev`, `fix`, `review`, and overall subagent concurrency (pass `--yes` / `-y` to skip the prompt);
4. Validates all selected routes and begins filling slots immediately.

**Browser capability & model-change rules.** When a project's acceptance needs real e2e, `dev` / `fix` must be browser-capable non-step models; a step-series `review` model (e.g. `step-sys-anthropic/step-5-working`) does static read-only review only and must not run browsers/e2e — dispatch a separate browser-capable non-step subagent for e2e. **Changing any stage's model requires explicit user confirmation.** Before `--yes` startup, verify/sync the project-level default model config (`loop.projects.<project>.models`) so the project does not fall back to global `loop.models` (on this machine the global defaults for `dev` / `fix` / `review` remain `step-sys-anthropic/step-5-working`); civil-forest relies on project overrides for `dev` / `fix` = `deepseek-official/deepseek-flash` and `review` = `step-sys-anthropic/step-5-working`.

---

## Runtime Commands

| Command                                                     | Effect                                                                                                    |
| :---------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `/kb-loop <project>`                                        | Lock `<project>`, confirm models & concurrency, start continuous loop                                     |
| `/kb-loop <project>/<subproject>`                           | Narrow to one workstream inside `<project>`                                                               |
| `/kb-loop #<umbrella_id>`                                   | Drive one umbrella and its nested children (locked to the umbrella's project)                             |
| `/kb-loop <project> --yes`                                  | Skip startup picker and run with resolved config/flags                                                    |
| `/kb-loop <project> --concurrency 2-6`                      | Override subagent slot range (`min-max`, hard cap `8`)                                                    |
| `/kb-loop <project> --review-model <provider>/<model>:high` | Override review model and optional reasoning effort                                                       |
| `/kb-loop status`                                           | Read-only snapshot: locked project, active models, slot usage (`running / max`), queued & remaining cards |
| `/kb-loop stop`                                             | Graceful pause: stops claiming new cards, waits for in-flight subagents to finish cleanly                 |

---

## How Sliding-Window Scheduling Works

Whenever any subagent completes, the orchestrator runs two immediate steps:

### Mandatory lightweight scheduling tick

On every wakeup (subagent completion, user message), before any long operation (>30s command/e2e/build), and before ending a turn/idle, the orchestrator runs a ≤1-minute tick: refresh `kb board --project <p> --brief`, compute the slot numbers below, dispatch every ready conflict-free card immediately, then record one line: `tick @time: running=x/max free=y protected=z dispatched=[...] / skipped=[card:reason...]`. It never skips a tick, never idles a free slot while a ready card exists, and never blocks the whole loop for one resource-heavy card (only that card waits).

**Slot rules (conditional review reservation).** `running_total = dev + fix + review`; `free = max - running_total`; `protected = reserveReview` only when no review/fix is running AND (a review/fix queue exists or some dev is running); otherwise `protected = 0`; `devFree = max(0, free - protected)`. Example: `max=6, reserveReview=1` with 4 dev + 1 review running → `free=1, protected=0, devFree=1` → dispatch one more dev (5 dev + 1 review = 6). The reserve is only kept when no review/fix occupies a slot yet.

1. **Harvest**:
   - `dev` / `fix` finished → tests (unit/lint/typecheck and the card's real e2e) were already run by the subagent inside its own worktree with evidence; the orchestrator does the lightweight integration only — `git rebase main`, `git merge --ff-only`, remove the temporary worktree, **move the card to `review` first, then start the `review` subagent**. If the model pair cannot run e2e (e.g. step-series `dev` / `fix` are forbidden from browser automation), after moving the card to `review` the orchestrator **also dispatches a browser-capable non-step e2e subagent in parallel with static review** and records the current-round commit in a `kb note`. It does **not** re-run e2e or restart local services per card.
   - **Supplementary e2e subagent returned**:
     - **`PASS`** → verify that the reported command, passed/failed/flaky/skipped, duration, log path and evidence directory correspond to the current code-round commit; write the result and evidence path into `kb note` / `umem` as a `kb done` precondition. Only when the same round's static review is also `PASS` may the card proceed to the separate `kb done`; otherwise the card stays in `review` waiting for the other gate.
     - **Failure / needs fix** (failed, unresolved flaky, missing evidence, wrong command) → **the card stays in `review`** (never back to `doing`, never early `done`); record the failed command, passed/failed/flaky/skipped, duration, logs and evidence paths, turn them into a Must Fix list and enqueue into the `fix` queue; run the `Must Fix → fix → merge → re-review + e2e re-run` loop; in the supplementary-e2e scenario (step / browser-incapable `dev` / `fix`) after a fix is merged the affected e2e must be re-dispatched (old-round `PASS` may not be reused); when a browser-capable non-step `fix` already ran e2e itself, no duplicate supplementary run is normally needed, and any extra post-merge verification must state its reason. Known baselines or flakes must be re-run and distinguished per project rules with evidence kept.
   - `review` returned **`PASS`** (**static conclusion for the current code round only**) → the card is already in `review`; **if supplementary e2e applies to this card, `kb done <id>` must wait until the same-round supplementary e2e is also `PASS` with its evidence verified and recorded in `kb note` / `umem`; while e2e is running, failed, or evidence is missing the card must not be done**. Run `kb done <id>` **separately** (never the same command/moment as `kb review`, which would leave `review` for 0 seconds), check umbrella completion, log milestone, immediately unlock downstream `blocked-by` cards.
   - `review` returned **`CHANGES_REQUESTED`** → enqueue Must-Fix list into `fix` queue; **the card stays in `review`** through the fix round(s) and re-review until an explicit `PASS` **and (when supplementary e2e applies) the new round's e2e `PASS`**; in the supplementary-e2e scenario re-dispatch affected e2e after each fix merge and never reuse old-round evidence; then gets its own separate `kb done <id>`.
   - **No gate bypass on long-running cards.** Early decoupling of a bottleneck card or the 3-round review/fix escalation may only narrow the card's acceptance scope (moving remaining non-blocking items into `[follow-up #<original id>]` cards) or upgrade the `fix` model for one more attempt; neither lets the original card skip the gates. The original card may transition to `kb done` only after a re-review on the (possibly narrowed) scope returns a current-round static `PASS` plus, when supplementary e2e applies, that round's e2e `PASS`. Residual e2e failures must be recorded in follow-up cards, but supplementary e2e that is unfinished or not passing still blocks `kb done` — it is never a reason to skip the gate.
2. **Refill freed slots immediately** (`free = max - running`), in strict priority order:
   - **P1 · `review` queue**: verify merged work first to shorten cycle time and unblock dependencies;
   - **P2 · `fix` queue**: open `card/<id>-fix*` worktree for conflict-free fix cards;
   - **P3 · `dev` ready queue**: respecting `reserveReview`, claim the next ready `todo` leaf card whose target files do not overlap with any currently in-flight `dev`/`fix` card.

### Test ownership & batch verification

- **Tests live in subagent worktrees.** `dev`/`fix` agents own all tests for the card: they run the unit/lint/typecheck and the real e2e for the changed scope (desktop+mobile by project default), use isolated ports/test databases, clean up their own test data/stacks, and report commands, passed/failed/skipped, duration and log paths. The real e2e is **moved forward and decoupled from static review**: it runs in the dev/fix self-test phase when the model pair can run it; when the model pair cannot run e2e (e.g. step-series models are forbidden from browser automation), after the card is merged and moved to `review` a separate browser-capable non-step subagent runs the card's e2e in parallel with static review. **When supplementary e2e applies, `kb done` requires both the current-round static review `PASS` and that round's e2e `PASS`; the card must not be done while e2e is running.** The supplementary e2e subagent reports commands, passed/failed/flaky/skipped, duration, log paths and evidence directory; the orchestrator records them in `kb note` / `umem` and uses them as the done precondition. `review` is a genuine read-only code review: it reads the commit, source, test evidence and whole-repo context, raises change requests, does not duplicate dev/fix tests by default, but **may re-run key e2e checks when needed** (read-only, isolated ports/test DB, cleaned up after) — only with a browser-capable non-step model. A **step-series review model (e.g. `step-sys-anthropic/step-5-working`) does static review only and must not run browsers or e2e**; if a re-run is needed, dispatch a separate browser-capable non-step subagent. The lead never runs per-card e2e.
- **Only meaningful tests; no mechanical repetition.** Before running anything, check whether the code state, coverage and existing evidence are equivalent. Test what adds value: key regressions affected by newly merged changes and not yet covered, the changed point after a fix, or a failed case being re-run to separate flake from a real regression. Do not re-run identical suites just to hit a count; if a batch run fails, re-run only the failed specs/cases. Reports should say why a test was worth running or why equivalent evidence meant it was skipped.
- **Lead stays light.** The orchestrator only rebases, resolves conflicts, ff-merges to `main`, removes worktrees, writes `kb note`, and transitions `kb review` / `kb done`.
- **Global verification every N cards.** After every **5 cards merged to main** by default (configurable per project; counted by the first ff-only merge per card — later fix merges do not recount) or before closing a stage, a dedicated `verify` subagent (a browser-capable non-step model) runs the project's global e2e (desktop+mobile) in an integration worktree on latest `main` and records the command, passed/failed/flaky/skipped, duration, log paths and evidence directory (e.g. `<parent>/cf-kbloop-verify-batchN-evidence/FINAL-REPORT.md`); the orchestrator records the batch result and evidence path in a `kb note` / `umem`. New e2e dispatch (including dev/fix self-test e2e) pauses during global verification; dev/fix e2e already running must drain or queue before verify starts, to avoid port/load conflicts. At that checkpoint the orchestrator restarts local services and does a read-only smoke check. Failures become `follow-up` cards or return the affected card to the `fix` queue. Per-card e2e remains available when a project spec or the user explicitly requires it.

### Measured rollout (2026-12-31, civil-forest)

New flow in practice: `dev`/`fix` use a browser-capable non-step model (`deepseek-official/deepseek-flash`), run unit/lint/typecheck plus the card's real e2e in their own worktree (desktop+mobile, isolated ports/test DB, self-cleanup); the orchestrator only rebases, ff-merges, removes worktrees, transitions state and writes notes; `review` (`step-sys-anthropic/step-5-working`) does static read-only review only and never runs browsers/e2e; a separate `verify` subagent runs global e2e every 5 cards on latest `main`. State order: dev/fix returns → merge + cleanup → move card to `review` → start review subagent (and, when supplementary e2e applies, a non-step e2e subagent in parallel) → `kb done` as its own step after the current round's static `PASS` **and** (when applicable) the same-round e2e `PASS`; the card stays in `review` through supplementary e2e and fix/re-review rounds.

Source: civil-forest board `kb show` history timestamps, lead acceptance notes on the cards, `/Users/jyxc-dz-0101035/yard/cf-kbloop-{4317,4312,4294}-evidence/`, `/Users/jyxc-dz-0101035/yard/cf-kbloop-verify-batch2-evidence/FINAL-REPORT-verify-batch2.md`; the old-flow #4220 "pure e2e ≈ 1h" comes from its card body (not re-measured here). Card sizes differ, so this is an order-of-magnitude reference, not a controlled comparison.

| Metric                  | Old flow #4220 (step dev, e2e after review)                                                                | New flow #4317 (test)                                                                                                                                                                             | New flow #4312 (test)                                                                                                      | New flow #4294 (follow-up)                                                           |
| :---------------------- | :--------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| created → done          | 4h13m17s                                                                                                   | 16m11s                                                                                                                                                                                            | 32m58s                                                                                                                     | 7m34s                                                                                |
| claim → done            | 3h46m12s                                                                                                   | 14m38s                                                                                                                                                                                            | 26m52s                                                                                                                     | 7m04s                                                                                |
| claim → review (merged) | 1h27m35s                                                                                                   | 13m28s                                                                                                                                                                                            | 26m10s                                                                                                                     | 7m04s                                                                                |
| review → done           | 2h18m37s (3 × CHANGES_REQUESTED→fix + round-4 test-assertion correction)                                   | 1m09s (1 static PASS)                                                                                                                                                                             | 42s (initial PASS + post-integration r2 PASS)                                                                              | 0.33s (⚠ review and done in the same instant; flagged by the user and now forbidden) |
| review rounds           | 4 (3 CHANGES_REQUESTED + 1 PASS)                                                                           | 1 (PASS, static)                                                                                                                                                                                  | 2 (both PASS)                                                                                                              | 1 (PASS, static)                                                                     |
| e2e placement / waiting | step model cannot run browsers; separate non-step subagent ran e2e after review; pure e2e ≈ 1h (card body) | dev self-ran: baseline 2 failed (desktop 35.3s / mobile 32.4s) → after fix 2 passed (desktop 31.3s / mobile 17.9s) → full spec 87 passed / 1 skipped (4.0m) → 2 workers 39.5s; review runs no e2e | dev self-ran: affected batch 73 passed / 2 failed (flake passed alone in 13.3s); unit 24 files / 219 passed; review static | dev self-ran: combobox grep desktop+mobile 10 passed (26.2s); review static          |

Conclusions: the countable test cards took 14m38s (#4317) and 26m52s (#4312) from claim to done vs 3h46m12s for old-flow #4220. Observable differences center on less e2e-after-review waiting and fewer review/fix round-trips — e2e itself still runs, moved into dev self-test. Card sizes and difficulty differ and the comparison is not controlled, so it does not establish causation. New-flow `review → done` is 1m09s / 42s with 1–2 review rounds instead of 4, and no post-PASS non-step e2e wait remains; in the supplementary-e2e scenario the parallel e2e still gates `kb done` on the same-round `PASS`. Board timestamps also show five 2026-12-31 cards (#4294 0.33s, #4297 0.40s, #4300 0.55s, #4288 0.62s, #4299 0.56s) with `review` and `done` at the same instant: the ordering rule is now an explicit hard constraint, and later cards must move to `review` first, keep it there through review/fix, and run `kb done` separately after `PASS` (#4295 11m34s, #4312 42s, #4317 1m09s show the stay taking effect). Batch verify-batch2 (2026-12-31 16:14–16:30, main `11e2ae1a`, 2 shards, isolated ports) covered 8 key specs / 192 selected cases: 188 passed, 3 failed, 1 skipped in 711.0s; the 3 failures were 2 known-baseline cases (#4278 in fixing) + 1 parallel-load timeout flake that passed alone in 18.4s — no new regression.

---

## Guardrails & When `/kb-loop` Pauses for a Human

`/kb-loop` never guesses past real boundaries. It pauses and asks you when:

- No single `<project>` can be unambiguously identified;
- Any configured model is unauthorized, or the current session model does not match `orchestrator` (unless `--orchestrator-model current` is chosen);
- A card requires creating an external repository, paid/production approval, or lacks target files / acceptance criteria;
- The same card still cannot reach a static review `PASS` after **3 consecutive review/fix rounds** and a stronger `fix` model (and/or narrowing scope into follow-up cards) still leaves a fatal blocker (other independent cards keep moving; once only blocked cards remain, it stops and surfaces the exact disagreement).

Full agent-executable protocol: [packages/pi/skills/kb-loop/SKILL.md](../packages/pi/skills/kb-loop/SKILL.md).
