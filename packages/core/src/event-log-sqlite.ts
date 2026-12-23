import Database from "better-sqlite3";
import { EventRowSchema, StoredEventSchema } from "./schemas.js";
import type { Event, EventType, NewEvent } from "./types.js";
import {
  assertExpectedCardRevision,
  assertImportable,
  importBlockedByTarget,
  type AppendOptions,
  type EventLog,
  type ExpectedCardRevision,
  type ImportEventsOptions,
  type ImportSummary,
} from "./event-log.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT    NOT NULL,
  actor_type TEXT    NOT NULL,
  actor_name TEXT    NOT NULL,
  source     TEXT    NOT NULL,
  type       TEXT    NOT NULL,
  card_id    INTEGER NOT NULL,
  payload    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS events_card_id_idx ON events (card_id);
-- Card ids count cards; event ids count events. Before the split they were one
-- sequence (a card took its creation event's id), so a board's edit history
-- inflated the handle a human types. This table is the card sequence, seeded
-- lazily from whatever ids the events already carry.
CREATE TABLE IF NOT EXISTS card_seq (
  id         INTEGER PRIMARY KEY AUTOINCREMENT
);
`;

/**
 * SQLite-backed event log. WAL mode lets several processes (an MCP server per
 * agent session, a CLI call, the HTTP server) read and append concurrently.
 */
export class SqliteEventLog implements EventLog {
  private readonly db: Database.Database;
  private readonly insertStatement: Database.Statement;
  private readonly seedCardSeqStatement: Database.Statement;
  private readonly nextCardSeqStatement: Database.Statement;
  private readonly sinceStatement: Database.Statement;
  private readonly byCardStatement: Database.Statement;
  private readonly appendTransaction: Database.Transaction<
    (
      rows: readonly NewEvent[],
      expected: ExpectedCardRevision | undefined,
    ) => Event[]
  >;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(SCHEMA);

    this.insertStatement = this.db.prepare(
      `INSERT INTO events (ts, actor_type, actor_name, source, type, card_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.sinceStatement = this.db.prepare(
      `SELECT * FROM events WHERE id > ? ORDER BY id ASC`,
    );
    this.byCardStatement = this.db.prepare(
      `SELECT * FROM events WHERE card_id = ? ORDER BY id ASC`,
    );
    // Seeding is part of the append transaction, and it is a write statement so
    // SQLite serialises it: two processes creating a card at the same instant
    // cannot both read the same high-water mark. `HAVING`, not `WHERE`: the
    // guard has to be evaluated after the aggregate, or an empty events table
    // would seed 0 on every append and collide with itself.
    this.seedCardSeqStatement = this.db.prepare(
      `INSERT INTO card_seq (id)
       SELECT COALESCE(MAX(card_id), 0) FROM events
       HAVING NOT EXISTS (SELECT 1 FROM card_seq)`,
    );
    this.nextCardSeqStatement = this.db.prepare(
      `INSERT INTO card_seq DEFAULT VALUES`,
    );

    this.appendTransaction = this.db.transaction(
      (
        rows: readonly NewEvent[],
        expected: ExpectedCardRevision | undefined,
      ): Event[] => {
        if (expected !== undefined) {
          // Inside the write transaction (BEGIN IMMEDIATE below), another
          // process cannot commit an edit between this replay and our insert.
          assertExpectedCardRevision(
            this.sinceStatement.all(0).map((row) => this.toEvent(row)),
            expected,
          );
        }
        const stored: Event[] = [];
        for (const row of rows) {
          const ts = new Date().toISOString();
          const cardId = row.cardId ?? this.nextCardId();
          const info = this.insertStatement.run(
            ts,
            row.actor.type,
            row.actor.name,
            row.source,
            row.type,
            cardId,
            JSON.stringify(row.payload),
          );
          const id = Number(info.lastInsertRowid);
          stored.push({
            id,
            ts,
            actor: row.actor,
            source: row.source,
            type: row.type,
            cardId,
            payload: row.payload,
          });
        }
        return stored;
      },
    );
  }

  /**
   * The next card id: above every id the events already carry, and from this
   * sequence thereafter. `AUTOINCREMENT` keeps it monotonic, so a deleted
   * card's id is never handed out twice.
   */
  private nextCardId(): number {
    this.seedCardSeqStatement.run();
    return Number(this.nextCardSeqStatement.run().lastInsertRowid);
  }

  async append(
    rows: readonly NewEvent[],
    options: AppendOptions = {},
  ): Promise<Event[]> {
    if (rows.length === 0) return [];
    // `.immediate` is BEGIN IMMEDIATE: the write lock is taken before the
    // revision check, so a concurrent writer either commits before our check
    // or waits until after our append.
    return this.appendTransaction.immediate(rows, options.expectedCardRevision);
  }

  async since(id: number): Promise<Event[]> {
    return this.sinceStatement.all(id).map((row) => this.toEvent(row));
  }

  async byCard(cardId: number): Promise<Event[]> {
    return this.byCardStatement.all(cardId).map((row) => this.toEvent(row));
  }

  async importEvents(
    events: readonly Event[],
    options: ImportEventsOptions = {},
  ): Promise<ImportSummary> {
    assertImportable(events);
    const existing = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events`)
      .get() as { n: number };
    if (existing.n > 0 && options.force !== true) {
      importBlockedByTarget(existing.n);
    }
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO events (id, ts, actor_type, actor_name, source, type, card_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const importAll = this.db.transaction((list: readonly Event[]) => {
      for (const event of list) {
        insert.run(
          event.id,
          event.ts,
          event.actor.type,
          event.actor.name,
          event.source,
          event.type,
          event.cardId,
          JSON.stringify(event.payload),
        );
      }
      // Explicit ids do not advance AUTOINCREMENT on their own in every case;
      // pin both sequences to the imported maxima.
      this.db
        .prepare(
          `UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM events) WHERE name = 'events'`,
        )
        .run();
      this.db
        .prepare(
          `INSERT INTO card_seq (id)
           SELECT m.max_card FROM (SELECT COALESCE(MAX(card_id), 0) AS max_card FROM events) m
           WHERE NOT EXISTS (SELECT 1 FROM card_seq)
              OR (SELECT COALESCE(MAX(id), 0) FROM card_seq) < m.max_card`,
        )
        .run();
      this.db
        .prepare(
          `UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM card_seq) WHERE name = 'card_seq'`,
        )
        .run();
    });
    importAll(events);
    return this.importSummary();
  }

  private importSummary(): ImportSummary {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS max_event,
                COALESCE(MAX(card_id), 0) AS max_card FROM events`,
      )
      .get() as { n: number; max_event: number; max_card: number };
    return {
      events: row.n,
      maxEventId: row.max_event,
      maxCardId: row.max_card,
    };
  }

  async maxId(): Promise<number> {
    const row = this.db
      .prepare(`SELECT MAX(id) AS max_id FROM events`)
      .get() as { max_id: number | null } | undefined;
    return row?.max_id ?? 0;
  }

  close(): void {
    this.db.close();
  }

  private toEvent(row: unknown): Event {
    const parsed = EventRowSchema.parse(row);
    const payload = JSON.parse(parsed.payload) as unknown;
    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      throw new Error(`event ${parsed.id} has a non-object payload`);
    }
    const stored = StoredEventSchema.parse({
      id: parsed.id,
      ts: parsed.ts,
      actor: { type: parsed.actor_type, name: parsed.actor_name },
      source: parsed.source,
      type: parsed.type,
      cardId: parsed.card_id,
      payload,
    });
    return {
      id: stored.id,
      ts: stored.ts,
      actor: stored.actor,
      source: stored.source,
      type: stored.type as EventType,
      cardId: stored.cardId,
      payload: stored.payload,
    };
  }
}
