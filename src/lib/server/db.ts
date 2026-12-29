import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { JfPublicSystemInfo, JfUser } from "@/lib/jellyfin/types";

export type SQLInputValue =
  | null
  | number
  | bigint
  | string
  | NodeJS.ArrayBufferView;

export type SQLOutputValue = null | number | bigint | string | Uint8Array;
export type SQLNamedParameters = Record<string, SQLInputValue>;

export interface StatementResultingChanges {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface StatementSync {
  all(...anonymousParameters: SQLInputValue[]): Record<string, SQLOutputValue>[];
  all(
    namedParameters: SQLNamedParameters,
    ...anonymousParameters: SQLInputValue[]
  ): Record<string, SQLOutputValue>[];
  get(
    ...anonymousParameters: SQLInputValue[]
  ): Record<string, SQLOutputValue> | undefined;
  get(
    namedParameters: SQLNamedParameters,
    ...anonymousParameters: SQLInputValue[]
  ): Record<string, SQLOutputValue> | undefined;
  run(...anonymousParameters: SQLInputValue[]): StatementResultingChanges;
  run(
    namedParameters: SQLNamedParameters,
    ...anonymousParameters: SQLInputValue[]
  ): StatementResultingChanges;
  iterate(
    ...anonymousParameters: SQLInputValue[]
  ): IterableIterator<Record<string, SQLOutputValue>>;
  iterate(
    namedParameters: SQLNamedParameters,
    ...anonymousParameters: SQLInputValue[]
  ): IterableIterator<Record<string, SQLOutputValue>>;
  setAllowBareNamedParameters(enabled: boolean): void;
  setAllowUnknownNamedParameters(enabled: boolean): void;
  setReadBigInts(enabled: boolean): void;
  setReturnArrays?(enabled: boolean): void;
  readonly sourceSQL: string;
  readonly expandedSQL: string;
}

export interface DatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): StatementSync;
  close(): void;
  open(): void;
  location?(dbName?: string): string | null;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => DatabaseSync;
}

type NodeProcessWithBuiltin = NodeJS.Process & {
  getBuiltinModule?: (id: string) => unknown;
};

export type UserRole = "admin" | "user";
export type LibraryCollectionType = "movies" | "tvshows" | "music";

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: UserRole;
  is_disabled: number;
  expires_at: string | null;
  note: string | null;
  avatar_tag: string | null;
  language_mode: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  awaiting_approval: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  token: string;
  token_hash: string;
  user_id: string;
  device_id: string;
  device_name: string | null;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
}

export interface LibraryRow {
  id: string;
  name: string;
  collection_type: LibraryCollectionType;
  paths_json: string;
  last_scanned_at: string | null;
  created_at: string;
}

export interface MediaItemRow {
  id: string;
  library_id: string;
  parent_id: string | null;
  series_id: string | null;
  season_id: string | null;
  type: string;
  title: string;
  original_title: string | null;
  overview: string | null;
  year: number | null;
  premiere_date: string | null;
  index_number: number | null;
  parent_index_number: number | null;
  runtime_ticks: number;
  genres_json: string | null;
  people_json: string | null;
  community_rating: number | null;
  official_rating: string | null;
  file_path: string | null;
  container: string | null;
  poster_path: string | null;
  backdrop_path: string | null;
  media_sources_json: string | null;
  audio_language: string | null;
  source_kind: string | null;
  source_url: string | null;
  external_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlaybackProgressRow {
  user_id: string;
  item_id: string;
  position_ticks: number;
  is_played: number;
  is_favorite: number;
  play_count: number;
  last_played_at: string | null;
}

export interface SettingRow {
  key: string;
  value: string;
}

export const DEFAULT_SERVER_NAME = "NodePlay";
export const NODEPLAY_VERSION = "1.0.0";
export const NODEPLAY_PRODUCT_NAME = "NodePlay Media Server";
export const NODEPLAY_SERVER_ID = "nodeplay-standalone";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  is_disabled INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  note TEXT,
  avatar_tag TEXT,
  language_mode TEXT,
  last_ip TEXT,
  last_device TEXT,
  last_connected_at TEXT,
  first_name TEXT,
  last_name TEXT,
  email TEXT,
  awaiting_approval TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  id TEXT,
  token_hash TEXT,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS libraries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  collection_type TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  last_scanned_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_items (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL,
  parent_id TEXT,
  series_id TEXT,
  season_id TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  original_title TEXT,
  overview TEXT,
  year INTEGER,
  premiere_date TEXT,
  index_number INTEGER,
  parent_index_number INTEGER,
  runtime_ticks INTEGER DEFAULT 0,
  genres_json TEXT,
  people_json TEXT,
  community_rating REAL,
  official_rating TEXT,
  file_path TEXT,
  container TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  media_sources_json TEXT,
  audio_language TEXT,
  source_kind TEXT,
  source_url TEXT,
  external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(library_id) REFERENCES libraries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS playback_progress (
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  position_ticks INTEGER NOT NULL DEFAULT 0,
  is_played INTEGER NOT NULL DEFAULT 0,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  play_count INTEGER NOT NULL DEFAULT 0,
  last_played_at TEXT,
  PRIMARY KEY(user_id, item_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(item_id) REFERENCES media_items(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS watch_history (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  position_ticks INTEGER NOT NULL DEFAULT 0,
  runtime_ticks INTEGER NOT NULL DEFAULT 0,
  device TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS signups (
  id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  username TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  code_expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sends INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merges (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  dub_id TEXT NOT NULL,
  title TEXT NOT NULL,
  target_path TEXT NOT NULL,
  dub_path TEXT NOT NULL,
  backup_path TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS downloaded_subtitles (
  path TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  actor_id TEXT,
  actor_username TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  target_label TEXT,
  ip TEXT,
  details TEXT
);

CREATE TABLE IF NOT EXISTS media_requests (
  id TEXT PRIMARY KEY,
  external_key TEXT UNIQUE NOT NULL,
  media_type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  poster_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_request_votes (
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(request_id, user_id),
  FOREIGN KEY(request_id) REFERENCES media_requests(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_media_items_library_id ON media_items(library_id);
CREATE INDEX IF NOT EXISTS idx_media_items_parent_id ON media_items(parent_id);
CREATE INDEX IF NOT EXISTS idx_media_items_series_id ON media_items(series_id);
CREATE INDEX IF NOT EXISTS idx_media_items_season_id ON media_items(season_id);
CREATE INDEX IF NOT EXISTS idx_media_items_type ON media_items(type);
CREATE INDEX IF NOT EXISTS idx_media_items_file_path ON media_items(file_path);
CREATE INDEX IF NOT EXISTS idx_playback_progress_user_last_played ON playback_progress(user_id, last_played_at);
CREATE INDEX IF NOT EXISTS idx_watch_history_user_ended ON watch_history(user_id, ended_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_requests_status ON media_requests(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset_at ON rate_limits(reset_at);
`;

const globalForDb = globalThis as typeof globalThis & {
  __nodeplayDb?: DatabaseSync;
};

function loadNodeSqlite(): NodeSqliteModule {
  const proc = process as NodeProcessWithBuiltin;
  if (typeof proc.getBuiltinModule === "function") {
    const builtin = proc.getBuiltinModule("node:sqlite") as
      | NodeSqliteModule
      | undefined;
    if (builtin?.DatabaseSync) {
      return builtin;
    }
  }

  const req = createRequire(path.join(process.cwd(), "package.json"));
  const moduleName = "node:sqlite";
  return req(moduleName) as NodeSqliteModule;
}

export function getDbPath(): string {
  return path.join(process.cwd(), "data", "nodeplay.db");
}

function addMissingColumns(db: DatabaseSync): void {
  const columns = [
    ["users", "avatar_tag"],
    ["users", "language_mode"],
    ["users", "last_ip"],
    ["users", "last_device"],
    ["users", "last_connected_at"],
    ["users", "first_name"],
    ["users", "last_name"],
    ["users", "email"],
    ["users", "awaiting_approval"],
    ["sessions", "id"],
    ["sessions", "token_hash"],
    ["media_items", "audio_language"],
    ["media_items", "source_kind"],
    ["media_items", "source_url"],
    ["media_items", "external_id"],
  ];
  for (const [table, column] of columns) {
    const exists = () =>
      db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
    if (exists()) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    } catch (error) {
      if (!exists()) throw error;
    }
  }
}

function migrateLegacySessions(db: DatabaseSync): void {
  const legacy = db
    .prepare("SELECT token, id FROM sessions WHERE token_hash IS NULL")
    .all() as unknown as { token: string; id: string | null }[];
  if (legacy.length === 0) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    const update = db.prepare(
      "UPDATE sessions SET token = ?, token_hash = ?, id = ? WHERE token = ?"
    );
    for (const row of legacy) {
      const hash = crypto.createHash("sha256").update(row.token).digest("hex");
      const id = row.id || crypto.randomUUID();
      update.run(hash, hash, id, row.token);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction already closed.
    }
    throw error;
  }
}

export function getDb(): DatabaseSync {
  if (globalForDb.__nodeplayDb) {
    return globalForDb.__nodeplayDb;
  }

  const dbPath = getDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const { DatabaseSync: NodeDatabaseSync } = loadNodeSqlite();
  const db = new NodeDatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  addMissingColumns(db);
  migrateLegacySessions(db);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id ON sessions(id)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)");

  globalForDb.__nodeplayDb = db;
  return db;
}

export function getSetting(key: string): string | null {
  const db = getDb();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = ? LIMIT 1")
    .get(key) as unknown as Pick<SettingRow, "value"> | undefined;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings (key, value)
     VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

export function hasAnyAdmin(): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT 1 AS found FROM users WHERE role = 'admin' LIMIT 1")
    .get();
  return row !== undefined;
}

export function isUserExpired(row: Pick<UserRow, "expires_at">): boolean {
  if (!row.expires_at) {
    return false;
  }
  const expiresAtMs = Date.parse(row.expires_at);
  if (Number.isNaN(expiresAtMs)) {
    return false;
  }
  return expiresAtMs <= Date.now();
}

export function getServerInfo(): JfPublicSystemInfo {
  const serverName = getSetting("server_name")?.trim() || DEFAULT_SERVER_NAME;
  return {
    ServerName: serverName,
    Version: NODEPLAY_VERSION,
    ProductName: NODEPLAY_PRODUCT_NAME,
    Id: NODEPLAY_SERVER_ID,
    StartupWizardCompleted: true,
  };
}

export function getPublicServerInfo(): JfPublicSystemInfo {
  const serverName = getSetting("server_name")?.trim() || DEFAULT_SERVER_NAME;
  return {
    ServerName: serverName,
    Id: NODEPLAY_SERVER_ID,
    StartupWizardCompleted: true,
  };
}

export function toJfUser(row: UserRow, lastSeenAt?: string | null): JfUser {
  const isAdmin = row.role === "admin";
  const isDisabled = Boolean(row.is_disabled) || isUserExpired(row);
  const serverName = getSetting("server_name")?.trim() || DEFAULT_SERVER_NAME;

  return {
    Id: row.id,
    Name: row.username,
    ServerId: NODEPLAY_SERVER_ID,
    ServerName: serverName,
    PrimaryImageTag: row.avatar_tag,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: lastSeenAt ?? row.updated_at,
    LastActivityDate: lastSeenAt ?? row.updated_at,
    Configuration: {
      PlayDefaultAudioTrack: true,
      DisplayMissingEpisodes: false,
      SubtitleMode: "Default",
      EnableLocalPassword: true,
      HidePlayedInLatest: true,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
      LanguageMode: row.language_mode === "dub" || row.language_mode === "original" ? row.language_mode : "auto",
    },
    Policy: {
      IsAdministrator: isAdmin,
      IsHidden: false,
      IsDisabled: isDisabled,
      EnableCollectionManagement: isAdmin,
      EnableSubtitleManagement: isAdmin,
      EnableMediaPlayback: !isDisabled && !row.awaiting_approval,
      EnableAudioPlaybackTranscoding: true,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: true,
      EnableContentDeletion: isAdmin,
      EnableContentDownloading: true,
      EnableAllFolders: true,
      EnableAllDevices: true,
    },
  };
}
