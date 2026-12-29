import crypto from "node:crypto";
import path from "node:path";
import { getDb, getDbPath, type LibraryRow, type MediaItemRow } from "@/lib/server/db";
import { cacheRemoteImage } from "@/lib/server/metadata";
import { MediaError } from "@/lib/server/transcoder";

export type OnlineSourceKind = "youtube" | "archive";

export interface ResolvedOnlineMedia {
  kind: OnlineSourceKind;
  externalId: string;
  embedOrStreamUrl: string;
  title: string;
  year: number | null;
  overview: string | null;
  runtimeTicks: number;
  posterUrl: string | null;
}

export interface OnlineMediaDto {
  id: string;
  title: string;
  year: number | null;
  sourceKind: OnlineSourceKind;
  sourceUrl: string;
  externalId: string;
  createdAt: string;
}

const USER_AGENT = process.env.NODEPLAY_USER_AGENT || "NodePlay/1.0";
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "music.youtube.com",
  "www.youtube-nocookie.com",
]);
const ARCHIVE_HOSTS = new Set(["archive.org", "www.archive.org"]);
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ARCHIVE_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const TICKS_PER_SECOND = 10_000_000;

async function fetchJson<T>(url: string, timeoutMs = 15_000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function parseYouTubeId(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) return null;

  let candidate: string | null = null;
  if (host === "youtu.be") {
    candidate = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
  } else {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] === "watch") {
      candidate = parsed.searchParams.get("v");
    } else if (parts[0] === "embed" || parts[0] === "shorts" || parts[0] === "live") {
      candidate = parts[1] ?? null;
    } else if (parsed.searchParams.has("v")) {
      candidate = parsed.searchParams.get("v");
    }
  }
  return candidate && YOUTUBE_ID_RE.test(candidate) ? candidate : null;
}

function parseArchiveId(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase();
  if (!ARCHIVE_HOSTS.has(host)) return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] !== "details" && parts[0] !== "embed" && parts[0] !== "download") return null;
  const candidate = decodeURIComponent(parts[1] ?? "").trim();
  if (!candidate || candidate === "." || candidate === ".." || !ARCHIVE_ID_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

interface ArchiveMetadataResponse {
  metadata?: {
    identifier?: string;
    title?: string | string[];
    year?: string | number | string[];
    date?: string | string[];
    description?: string | string[];
    mediatype?: string;
  };
  files?: {
    name?: string;
    format?: string;
    length?: string | number;
    size?: string | number;
  }[];
}

function firstText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const s = firstText(item);
      if (s) return s;
    }
  }
  return null;
}

function stripTags(raw: string | null): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+\n/g, "\n")
    .trim();
  return text.slice(0, 1500) || null;
}

function parseDurationSeconds(raw: string | number | undefined): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const parts = trimmed.split(":").map(Number);
  if (parts.every((n) => Number.isFinite(n) && n >= 0)) {
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  return 0;
}

export async function resolveArchiveItem(identifier: string): Promise<ResolvedOnlineMedia | null> {
  if (!ARCHIVE_ID_RE.test(identifier)) return null;
  const data = await fetchJson<ArchiveMetadataResponse>(
    `https://archive.org/metadata/${encodeURIComponent(identifier)}`,
    12_000
  );
  if (!data?.metadata || !Array.isArray(data.files)) return null;

  const candidates = data.files
    .filter((f) => {
      if (!f.name || f.name.includes("..") || /[\x00-\x1f]/.test(f.name)) return false;
      const lower = f.name.toLowerCase();
      return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".m4v");
    })
    .map((f) => {
      const name = f.name as string;
      const lower = name.toLowerCase();
      const format = (f.format ?? "").toLowerCase();
      const size = Number(f.size ?? 0) || 0;
      const duration = parseDurationSeconds(f.length);
      let score = 0;
      if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) score += 40;
      else if (lower.endsWith(".webm")) score += 20;
      if (format.includes("h.264") || format.includes("mpeg4")) score += 30;
      if (lower.includes("_512kb")) score -= 25;
      if (lower.includes("trailer") || lower.includes("sample") || lower.includes("preview")) score -= 60;
      if (duration >= 1800) score += 25;
      else if (duration >= 300) score += 10;
      if (size > 50_000_000) score += 10;
      return { name, duration, score };
    })
    .sort((a, b) => b.score - a.score);

  const chosen = candidates[0];
  if (!chosen) return null;

  const encodedPath = chosen.name
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodedPath}`;
  const rawYear = firstText(data.metadata.year) ?? firstText(data.metadata.date);
  const yearMatch = rawYear?.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  const title = firstText(data.metadata.title) ?? identifier;
  const overview = stripTags(firstText(data.metadata.description));

  return {
    kind: "archive",
    externalId: identifier,
    embedOrStreamUrl: streamUrl,
    title,
    year,
    overview,
    runtimeTicks: Math.round(chosen.duration * TICKS_PER_SECOND),
    posterUrl: `https://archive.org/services/img/${encodeURIComponent(identifier)}`,
  };
}

export async function resolveOnlineMediaUrl(rawUrl: string): Promise<ResolvedOnlineMedia> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MediaError(400, "Geçerli bir bağlantı (https://...) yaz.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new MediaError(400, "Yalnızca https:// bağlantıları desteklenir.");
  }

  const ytId = parseYouTubeId(parsed);
  if (ytId) {
    const oembed = await fetchJson<{ title?: string; author_name?: string; thumbnail_url?: string }>(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}&format=json`,
      10_000
    );
    const title = oembed?.title?.trim() || `YouTube (${ytId})`;
    return {
      kind: "youtube",
      externalId: ytId,
      embedOrStreamUrl: `https://www.youtube-nocookie.com/embed/${ytId}?rel=0&modestbranding=1&playsinline=1`,
      title,
      year: null,
      overview: oembed?.author_name ? `YouTube · ${oembed.author_name}` : null,
      runtimeTicks: 0,
      posterUrl: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
    };
  }

  const archiveId = parseArchiveId(parsed);
  if (archiveId) {
    const resolved = await resolveArchiveItem(archiveId);
    if (!resolved) {
      throw new MediaError(
        404,
        "Bu Internet Archive sayfasında tarayıcıda oynatılabilecek bir MP4/WebM video bulunamadı."
      );
    }
    return resolved;
  }

  throw new MediaError(
    400,
    "Yalnızca yasal kaynaklar (YouTube veya Internet Archive bağlantıları) eklenebilir."
  );
}

function ensureMoviesLibrary(): LibraryRow {
  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM libraries WHERE collection_type = 'movies' ORDER BY created_at ASC LIMIT 1")
    .get() as unknown as LibraryRow | undefined;
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO libraries (id, name, collection_type, paths_json, last_scanned_at, created_at)
     VALUES (?, 'Filmler', 'movies', '[]', NULL, ?)`
  ).run(id, now);
  return db.prepare("SELECT * FROM libraries WHERE id = ?").get(id) as unknown as LibraryRow;
}

export async function addOnlineMovie(input: {
  url: string;
  title?: string | null;
  year?: number | null;
  overview?: string | null;
}): Promise<OnlineMediaDto> {
  const resolved = await resolveOnlineMediaUrl(input.url);
  const db = getDb();

  const existing = db
    .prepare(
      "SELECT id, title FROM media_items WHERE source_kind = ? AND external_id = ? LIMIT 1"
    )
    .get(resolved.kind, resolved.externalId) as unknown as { id: string; title: string } | undefined;
  if (existing) {
    throw new MediaError(409, `Bu bağlantı zaten kütüphanede kayıtlı: ${existing.title}`);
  }

  const library = ensureMoviesLibrary();
  const title = input.title?.trim().slice(0, 200) || resolved.title;
  const year =
    typeof input.year === "number" && Number.isInteger(input.year) && input.year >= 1880 && input.year <= 2100
      ? input.year
      : resolved.year;
  const overview = input.overview?.trim().slice(0, 2000) || resolved.overview;

  let posterRel: string | null = null;
  if (resolved.posterUrl) {
    const cached = await cacheRemoteImage(resolved.posterUrl, "online");
    if (cached) {
      posterRel = path.relative(path.dirname(getDbPath()), cached);
    }
  }

  const id = crypto.randomUUID().replaceAll("-", "");
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO media_items (
       id, library_id, parent_id, series_id, season_id, type, title, original_title,
       overview, year, premiere_date, index_number, parent_index_number, runtime_ticks,
       genres_json, people_json, community_rating, official_rating, file_path, container,
       poster_path, backdrop_path, media_sources_json, audio_language,
       source_kind, source_url, external_id, created_at, updated_at
     )
     VALUES (?, ?, NULL, NULL, NULL, 'Movie', ?, ?, ?, ?, ?, NULL, NULL, ?,
             '[]', '[]', NULL, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`
  ).run(
    id,
    library.id,
    title,
    resolved.title,
    overview,
    year,
    year ? `${year}-01-01` : null,
    resolved.runtimeTicks,
    resolved.kind,
    posterRel,
    posterRel,
    resolved.kind,
    resolved.embedOrStreamUrl,
    resolved.externalId,
    now,
    now
  );

  return {
    id,
    title,
    year,
    sourceKind: resolved.kind,
    sourceUrl: resolved.embedOrStreamUrl,
    externalId: resolved.externalId,
    createdAt: now,
  };
}

export function listOnlineMedia(): OnlineMediaDto[] {
  const rows = getDb()
    .prepare(
      `SELECT id, title, year, source_kind, source_url, external_id, created_at
       FROM media_items
       WHERE source_kind IS NOT NULL
       ORDER BY created_at DESC`
    )
    .all() as unknown as Pick<
      MediaItemRow,
      "id" | "title" | "year" | "source_kind" | "source_url" | "external_id" | "created_at"
    >[];

  return rows
    .filter((r) => r.source_kind === "youtube" || r.source_kind === "archive")
    .map((r) => ({
      id: r.id,
      title: r.title,
      year: r.year,
      sourceKind: r.source_kind as OnlineSourceKind,
      sourceUrl: r.source_url ?? "",
      externalId: r.external_id ?? "",
      createdAt: r.created_at,
    }));
}

export function deleteOnlineMedia(id: string): { deleted: boolean; title?: string } {
  const db = getDb();
  const row = db
    .prepare("SELECT title FROM media_items WHERE id = ? AND source_kind IS NOT NULL LIMIT 1")
    .get(id) as unknown as { title: string } | undefined;
  if (!row) return { deleted: false };
  const result = db
    .prepare("DELETE FROM media_items WHERE id = ? AND source_kind IS NOT NULL")
    .run(id);
  return { deleted: Number(result.changes) > 0, title: row.title };
}
