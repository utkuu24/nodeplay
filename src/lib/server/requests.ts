import crypto from "node:crypto";
import { getDb } from "@/lib/server/db";
import { isAllowedRemoteImageUrl } from "@/lib/server/metadata";
import { MediaError } from "@/lib/server/transcoder";

export type RequestStatus = "pending" | "added" | "rejected";

export interface MediaRequestDto {
  id: string;
  externalKey: string;
  mediaType: "movie" | "tv";
  title: string;
  year: number | null;
  posterUrl: string | null;
  status: RequestStatus;
  adminNote: string | null;
  voteCount: number;
  requesters: string[];
  createdAt: string;
  updatedAt: string;
}

function normalizeTitle(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function buildRequestKey(mediaType: "movie" | "tv", title: string, year: number | null): string {
  return `${mediaType}:${normalizeTitle(title).slice(0, 120)}:${year ?? ""}`;
}

export function submitMediaRequest(input: {
  userId: string;
  title: unknown;
  year?: unknown;
  mediaType?: unknown;
  posterUrl?: unknown;
  note?: unknown;
}): MediaRequestDto {
  const title = typeof input.title === "string" ? input.title.trim().replace(/[\x00-\x1f\x7f]/g, "") : "";
  if (title.length < 1 || title.length > 160) {
    throw new MediaError(400, "Film veya dizi adı 1–160 karakter arasında olmalı.");
  }

  const mediaType: "movie" | "tv" = input.mediaType === "tv" ? "tv" : "movie";
  let year: number | null = null;
  if (input.year !== undefined && input.year !== null && input.year !== "") {
    const num = Number(input.year);
    if (Number.isInteger(num) && num >= 1880 && num <= 2100) year = num;
  }

  const rawPoster = typeof input.posterUrl === "string" ? input.posterUrl.trim() : "";
  const posterUrl = rawPoster && isAllowedRemoteImageUrl(rawPoster) ? rawPoster : null;
  const note =
    typeof input.note === "string"
      ? input.note.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300) || null
      : null;

  const externalKey = buildRequestKey(mediaType, title, year);
  const db = getDb();
  const now = new Date().toISOString();

  const existing = db
    .prepare("SELECT id, status FROM media_requests WHERE external_key = ? LIMIT 1")
    .get(externalKey) as unknown as { id: string; status: RequestStatus } | undefined;

  let requestId: string;
  if (existing) {
    requestId = existing.id;
    db.prepare(
      `INSERT INTO media_request_votes (request_id, user_id, note, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(request_id, user_id) DO UPDATE SET note = COALESCE(excluded.note, note)`
    ).run(requestId, input.userId, note, now);

    db.prepare(
      `UPDATE media_requests
       SET poster_url = COALESCE(poster_url, ?),
           updated_at = ?
       WHERE id = ?`
    ).run(posterUrl, now, requestId);
  } else {
    requestId = crypto.randomUUID();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO media_requests (id, external_key, media_type, title, year, poster_url, status, admin_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
      ).run(requestId, externalKey, mediaType, title, year, posterUrl, now, now);
      db.prepare(
        `INSERT INTO media_request_votes (request_id, user_id, note, created_at)
         VALUES (?, ?, ?, ?)`
      ).run(requestId, input.userId, note, now);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore.
      }
      throw error;
    }
  }

  const created = getRequestById(requestId);
  if (!created) throw new MediaError(500, "İstek kaydedilemedi.");
  return created;
}

interface RawRequestRow {
  id: string;
  external_key: string;
  media_type: string;
  title: string;
  year: number | null;
  poster_url: string | null;
  status: string;
  admin_note: string | null;
  created_at: string;
  updated_at: string;
  vote_count: number;
  requesters: string | null;
}

function toDto(row: RawRequestRow): MediaRequestDto {
  return {
    id: row.id,
    externalKey: row.external_key,
    mediaType: row.media_type === "tv" ? "tv" : "movie",
    title: row.title,
    year: row.year,
    posterUrl: row.poster_url,
    status: row.status === "added" || row.status === "rejected" ? row.status : "pending",
    adminNote: row.admin_note,
    voteCount: Number(row.vote_count ?? 0),
    requesters: row.requesters ? row.requesters.split("\u001f").filter(Boolean) : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getRequestById(id: string): MediaRequestDto | null {
  const row = getDb()
    .prepare(
      `SELECT r.*,
              COUNT(v.user_id) AS vote_count,
              GROUP_CONCAT(u.username, char(31)) AS requesters
       FROM media_requests r
       LEFT JOIN media_request_votes v ON v.request_id = r.id
       LEFT JOIN users u ON u.id = v.user_id
       WHERE r.id = ?
       GROUP BY r.id
       LIMIT 1`
    )
    .get(id) as unknown as RawRequestRow | undefined;
  return row ? toDto(row) : null;
}

export function listUserRequests(userId: string): MediaRequestDto[] {
  const rows = getDb()
    .prepare(
      `SELECT r.*,
              (SELECT COUNT(*) FROM media_request_votes v2 WHERE v2.request_id = r.id) AS vote_count,
              NULL AS requesters
       FROM media_requests r
       INNER JOIN media_request_votes v ON v.request_id = r.id
       WHERE v.user_id = ?
       ORDER BY r.updated_at DESC
       LIMIT 50`
    )
    .all(userId) as unknown as RawRequestRow[];
  return rows.map(toDto);
}

export function listAdminRequests(): MediaRequestDto[] {
  const rows = getDb()
    .prepare(
      `SELECT r.*,
              COUNT(v.user_id) AS vote_count,
              GROUP_CONCAT(u.username, char(31)) AS requesters
       FROM media_requests r
       LEFT JOIN media_request_votes v ON v.request_id = r.id
       LEFT JOIN users u ON u.id = v.user_id
       GROUP BY r.id
       ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'added' THEN 1 ELSE 2 END,
                vote_count DESC,
                r.updated_at DESC
       LIMIT 200`
    )
    .all() as unknown as RawRequestRow[];
  return rows.map(toDto);
}

export function updateRequestStatus(
  id: string,
  status: RequestStatus,
  adminNote?: string | null
): MediaRequestDto | null {
  const db = getDb();
  const exists = db.prepare("SELECT id FROM media_requests WHERE id = ? LIMIT 1").get(id);
  if (!exists) return null;
  const cleanNote =
    typeof adminNote === "string"
      ? adminNote.trim().replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300) || null
      : null;
  db.prepare(
    `UPDATE media_requests
     SET status = ?,
         admin_note = COALESCE(?, admin_note),
         updated_at = ?
     WHERE id = ?`
  ).run(status, cleanNote, new Date().toISOString(), id);
  return getRequestById(id);
}

export function deleteRequest(id: string): { deleted: boolean; title?: string } {
  const db = getDb();
  const row = db
    .prepare("SELECT title FROM media_requests WHERE id = ? LIMIT 1")
    .get(id) as unknown as { title: string } | undefined;
  if (!row) return { deleted: false };
  const result = db.prepare("DELETE FROM media_requests WHERE id = ?").run(id);
  return { deleted: Number(result.changes) > 0, title: row.title };
}
