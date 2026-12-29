import { getDb, type MediaItemRow } from "@/lib/server/db";

export const HISTORY_DAYS = 90;
const SAME_VIEWING_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 300;

export interface WatchEntry {
  id: number;
  title: string;
  startedAt: string;
  endedAt: string;
  positionTicks: number;
  runtimeTicks: number;
  device: string | null;
}

type TitleSource = Pick<
  MediaItemRow,
  "type" | "title" | "year" | "series_id" | "index_number" | "parent_index_number"
>;

const oldestKept = () => new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();

function historyTitle(item: TitleSource): string {
  if (item.type !== "Episode") return item.year ? `${item.title} (${item.year})` : item.title;
  const series = item.series_id
    ? (getDb().prepare("SELECT title FROM media_items WHERE id = ?").get(item.series_id) as
        | { title: string }
        | undefined)
    : undefined;
  const number =
    item.parent_index_number !== null && item.index_number !== null
      ? `${item.parent_index_number}. Sezon ${item.index_number}. Bölüm`
      : null;
  return [series?.title, number, item.title].filter(Boolean).join(" · ");
}

function importEarlierViewings(): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const first = db
      .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('watch_history_imported', '1')")
      .run();
    if (Number(first.changes) > 0) {
      const rows = db
        .prepare(
          `SELECT p.user_id, p.item_id, p.position_ticks, p.is_played, p.last_played_at,
                  m.type, m.title, m.year, m.series_id, m.index_number, m.parent_index_number, m.runtime_ticks
           FROM playback_progress p JOIN media_items m ON m.id = p.item_id
           WHERE p.last_played_at IS NOT NULL AND m.type != 'Audio'`,
        )
        .all() as unknown as (TitleSource & {
        user_id: string;
        item_id: string;
        position_ticks: number;
        is_played: number;
        last_played_at: string;
        runtime_ticks: number;
      })[];
      const insert = db.prepare(
        `INSERT INTO watch_history (user_id, item_id, title, started_at, ended_at, position_ticks, runtime_ticks)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        const position = row.is_played ? row.runtime_ticks : row.position_ticks;
        insert.run(
          row.user_id, row.item_id, historyTitle(row), row.last_played_at, row.last_played_at,
          position, row.runtime_ticks,
        );
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

let imported = false;
function ensureImported(): void {
  if (imported) return;
  importEarlierViewings();
  imported = true;
}

export function recordViewing(
  userId: string,
  item: MediaItemRow,
  event: "start" | "progress" | "stopped",
  positionTicks: number | null,
  device: string,
): void {
  ensureImported();
  if (item.type === "Audio" || event === "start" || positionTicks === null) return;
  const db = getDb();
  const now = new Date();
  const updated = db
    .prepare(
      `UPDATE watch_history SET position_ticks = ?, runtime_ticks = ?, ended_at = ?
       WHERE id = (SELECT id FROM watch_history
                   WHERE user_id = ? AND item_id = ? AND device = ? AND ended_at > ?
                   ORDER BY ended_at DESC LIMIT 1)`,
    )
    .run(
      positionTicks, item.runtime_ticks, now.toISOString(),
      userId, item.id, device, new Date(now.getTime() - SAME_VIEWING_MS).toISOString(),
    );
  if (Number(updated.changes) > 0 || event === "stopped") return;
  db.prepare(
    `INSERT INTO watch_history (user_id, item_id, title, started_at, ended_at, position_ticks, runtime_ticks, device)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    userId, item.id, historyTitle(item), now.toISOString(), now.toISOString(),
    positionTicks, item.runtime_ticks, device,
  );
  db.prepare("DELETE FROM watch_history WHERE ended_at < ?").run(oldestKept());
}

export function listViewings(userId: string): WatchEntry[] {
  ensureImported();
  return getDb()
    .prepare(
      `SELECT id, title, started_at AS startedAt, ended_at AS endedAt,
              position_ticks AS positionTicks, runtime_ticks AS runtimeTicks, device
       FROM watch_history WHERE user_id = ? AND ended_at >= ?
       ORDER BY ended_at DESC LIMIT ?`,
    )
    .all(userId, oldestKept(), MAX_ENTRIES) as unknown as WatchEntry[];
}
