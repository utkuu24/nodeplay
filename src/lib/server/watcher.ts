import crypto from "node:crypto";
import fsSync, { type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  getDb,
  getSetting,
  setSetting,
  type LibraryCollectionType,
  type LibraryRow,
} from "@/lib/server/db";
import { libraryPaths, PROBE_VERSION, startScan } from "@/lib/server/scanner";
import { startKeyframeIndexing } from "@/lib/server/transcoder";

const DEBOUNCE_MS = 8_000;
const STABILITY_WAIT_MS = 2_000;
const PERIODIC_SYNC_MS = 10 * 60 * 1000;

const RELEVANT_EXTENSIONS = new Set([
  ".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v",
  ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".wav",
  ".srt", ".vtt", ".ass", ".ssa",
  ".jpg", ".jpeg", ".png", ".webp",
]);

const IGNORED_PATH_PART_RE = /(?:^|[\\/])(?:\.|@eadir|\$recycle\.bin|system volume information|lost\+found)/i;
const TEMP_FILE_RE = /\.(?:tmp|part|crdownload|download|swp|!ut)$/i;

const MEDIA_ROOT = process.env.NODEPLAY_MEDIA_ROOT || "/media";

const DEFAULT_DISK_LIBRARIES: ReadonlyArray<{
  name: string;
  collectionType: LibraryCollectionType;
  dirPath: string;
}> = [
  { name: "Diziler", collectionType: "tvshows", dirPath: path.join(MEDIA_ROOT, "Diziler") },
  { name: "Filmler", collectionType: "movies", dirPath: path.join(MEDIA_ROOT, "Filmler") },
];

interface WatcherState {
  started: boolean;
  watchers: Map<string, { libraryId: string; watcher: FSWatcher }>;
  pendingTimers: Map<string, ReturnType<typeof setTimeout>>;
  pendingFiles: Map<string, Set<string>>;
  interval: ReturnType<typeof setInterval> | null;
}

const globalForWatcher = globalThis as typeof globalThis & {
  __nodeplayWatcher?: WatcherState;
};

function watcherState(): WatcherState {
  globalForWatcher.__nodeplayWatcher ??= {
    started: false,
    watchers: new Map(),
    pendingTimers: new Map(),
    pendingFiles: new Map(),
    interval: null,
  };
  return globalForWatcher.__nodeplayWatcher;
}

function isRelevantEvent(filename: string | null): boolean {
  if (!filename) return true;
  if (IGNORED_PATH_PART_RE.test(filename) || TEMP_FILE_RE.test(filename)) return false;
  const ext = path.extname(filename).toLowerCase();
  return ext === "" || RELEVANT_EXTENSIONS.has(ext);
}

async function filesAreSettled(filePaths: Set<string>): Promise<boolean> {
  if (filePaths.size === 0) return true;
  const snapshot = new Map<string, number>();
  for (const filePath of filePaths) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) snapshot.set(filePath, stat.size);
    } catch {
      // Removed or moved before check.
    }
  }
  if (snapshot.size === 0) return true;

  await new Promise((resolve) => setTimeout(resolve, STABILITY_WAIT_MS));
  for (const [filePath, prevSize] of snapshot) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile() && stat.size !== prevSize) {
        return false;
      }
    } catch {
      // Ignore vanished files.
    }
  }
  return true;
}

function scheduleLibraryScan(libraryId: string, fullPath?: string): void {
  const state = watcherState();
  if (fullPath) {
    let set = state.pendingFiles.get(libraryId);
    if (!set) {
      set = new Set();
      state.pendingFiles.set(libraryId, set);
    }
    if (set.size < 100) set.add(fullPath);
  }

  const existingTimer = state.pendingTimers.get(libraryId);
  if (existingTimer) clearTimeout(existingTimer);

  const timer = setTimeout(() => {
    void (async () => {
      state.pendingTimers.delete(libraryId);
      const files = state.pendingFiles.get(libraryId) ?? new Set<string>();
      state.pendingFiles.delete(libraryId);

      const settled = await filesAreSettled(files);
      if (!settled) {
        scheduleLibraryScan(libraryId);
        return;
      }
      startScan(libraryId);
    })();
  }, DEBOUNCE_MS);

  timer.unref?.();
  state.pendingTimers.set(libraryId, timer);
}

export function ensureDefaultLibraries(): boolean {
  const db = getDb();
  const countRow = db.prepare("SELECT COUNT(*) AS n FROM libraries").get() as
    | { n: number | bigint }
    | undefined;
  const count = Number(countRow?.n ?? 0);
  if (count > 0 || getSetting("default_libraries_seeded") === "1") {
    return false;
  }

  let addedAny = false;
  const nowIso = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO libraries (id, name, collection_type, paths_json, last_scanned_at, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`,
  );

  for (const candidate of DEFAULT_DISK_LIBRARIES) {
    try {
      if (!fsSync.statSync(/*turbopackIgnore: true*/ candidate.dirPath).isDirectory()) continue;
      insert.run(
        crypto.randomUUID(),
        candidate.name,
        candidate.collectionType,
        JSON.stringify([candidate.dirPath]),
        nowIso,
      );
      addedAny = true;
    } catch {
      // Directory missing or disk not mounted yet.
    }
  }

  if (addedAny) {
    setSetting("default_libraries_seeded", "1");
  }
  return addedAny;
}

export function syncWatchers(): void {
  const state = watcherState();
  const db = getDb();
  const libraries = db
    .prepare("SELECT * FROM libraries ORDER BY created_at ASC")
    .all() as unknown as LibraryRow[];

  const desired = new Map<string, string>();
  for (const lib of libraries) {
    for (const dirPath of libraryPaths(lib)) {
      desired.set(`${lib.id}\u0000${dirPath}`, lib.id);
    }
  }

  for (const [key, entry] of state.watchers) {
    if (!desired.has(key)) {
      entry.watcher.close();
      state.watchers.delete(key);
    }
  }

  for (const [key, libraryId] of desired) {
    if (state.watchers.has(key)) continue;
    const dirPath = key.slice(key.indexOf("\u0000") + 1);
    try {
      if (!fsSync.statSync(/*turbopackIgnore: true*/ dirPath).isDirectory()) continue;
      const watcher = fsSync.watch(
        /*turbopackIgnore: true*/ dirPath,
        { recursive: true },
        (_eventType, filename) => {
        const rel = typeof filename === "string" ? filename : null;
        if (!isRelevantEvent(rel)) return;
        const full = rel ? path.join(dirPath, rel) : undefined;
        scheduleLibraryScan(libraryId, full);
      });
      watcher.on("error", () => {
        watcher.close();
        state.watchers.delete(key);
      });
      state.watchers.set(key, { libraryId, watcher });
    } catch {
      // Disk might be unmounted or recursive watch unsupported on this target.
    }
  }
}

export function ensureWatcherStarted(): void {
  const state = watcherState();
  if (state.started) return;
  state.started = true;

  ensureDefaultLibraries();
  syncWatchers();

  const unscanned = getDb()
    .prepare("SELECT id FROM libraries WHERE last_scanned_at IS NULL")
    .all() as unknown as { id: string }[];
  for (const row of unscanned) {
    startScan(row.id);
  }
  const outdated = getDb()
    .prepare(
      `SELECT DISTINCT library_id AS id FROM media_items
       WHERE file_path IS NOT NULL AND json_extract(media_sources_json, '$[0].ETag') NOT LIKE ?`,
    )
    .all(`${PROBE_VERSION}-%`) as unknown as { id: string }[];
  for (const row of outdated) startScan(row.id);
  startKeyframeIndexing();

  state.interval = setInterval(() => {
    ensureDefaultLibraries();
    syncWatchers();
    const pending = getDb()
      .prepare("SELECT id FROM libraries WHERE last_scanned_at IS NULL")
      .all() as unknown as { id: string }[];
    for (const row of pending) {
      startScan(row.id);
    }
  }, PERIODIC_SYNC_MS);
  state.interval.unref?.();
}
