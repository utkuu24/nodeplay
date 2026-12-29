import crypto from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/server/audit";
import { requireAdmin } from "@/lib/server/auth";
import {
  getDb,
  type LibraryCollectionType,
  type LibraryRow,
} from "@/lib/server/db";
import { startScan } from "@/lib/server/scanner";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";
import { syncWatchers } from "@/lib/server/watcher";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_COLLECTION_TYPES: ReadonlySet<string> = new Set([
  "movies",
  "tvshows",
  "music",
]);

interface LibraryWithCountRow extends LibraryRow {
  item_count: number;
}

interface CreateLibraryBody {
  name?: unknown;
  collectionType?: unknown;
  type?: unknown;
  paths?: unknown;
}

export interface AdminLibraryDto {
  id: string;
  name: string;
  collectionType: LibraryCollectionType;
  type: LibraryCollectionType;
  paths: string[];
  itemCount: number;
  lastScannedAt: string | null;
  createdAt: string;
}

function parsePathsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function normalizePaths(
  rawPaths: unknown
): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    return { ok: false, error: "En az bir klasör yolu belirtilmelidir." };
  }

  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const entry of rawPaths) {
    if (typeof entry !== "string") {
      return { ok: false, error: "Tüm klasör yolları metin olmalıdır." };
    }
    const trimmed = entry.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, error: "Geçersiz klasör yolu." };
    }
    const cleaned =
      trimmed.length > 1 ? trimmed.replace(/\/+$/, "") || "/" : trimmed;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }

  if (normalized.length === 0) {
    return { ok: false, error: "En az bir geçerli klasör yolu gereklidir." };
  }

  return { ok: true, paths: normalized };
}

function toAdminLibraryDto(row: LibraryWithCountRow): AdminLibraryDto {
  return {
    id: row.id,
    name: row.name,
    collectionType: row.collection_type,
    type: row.collection_type,
    paths: parsePathsJson(row.paths_json),
    itemCount: Number(row.item_count ?? 0),
    lastScannedAt: row.last_scanned_at,
    createdAt: row.created_at,
  };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT l.*, COUNT(m.id) AS item_count
       FROM libraries l
       LEFT JOIN media_items m ON m.library_id = l.id
       GROUP BY l.id
       ORDER BY l.created_at ASC`
    )
    .all() as unknown as LibraryWithCountRow[];

  return NextResponse.json(
    { libraries: rows.map(toAdminLibraryDto) },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  let body: CreateLibraryBody;
  try {
    body = await readJsonBody<CreateLibraryBody>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "Geçersiz JSON istek gövdesi." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 1 || name.length > 120 || CONTROL_CHAR_RE.test(name)) {
    return NextResponse.json(
      { error: "Kütüphane adı 1 ile 120 karakter arasında olmalıdır." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const rawCollectionType =
    body.collectionType !== undefined ? body.collectionType : body.type;
  if (
    typeof rawCollectionType !== "string" ||
    !VALID_COLLECTION_TYPES.has(rawCollectionType)
  ) {
    return NextResponse.json(
      {
        error:
          "Kütüphane türü yalnızca 'movies', 'tvshows' veya 'music' olabilir.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
  const collectionType = rawCollectionType as LibraryCollectionType;

  const pathsResult = normalizePaths(body.paths);
  if (!pathsResult.ok) {
    return NextResponse.json(
      { error: pathsResult.error },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const db = getDb();
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  db.prepare(
    `INSERT INTO libraries (id, name, collection_type, paths_json, last_scanned_at, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`
  ).run(id, name, collectionType, JSON.stringify(pathsResult.paths), nowIso);

  const created = db
    .prepare("SELECT * FROM libraries WHERE id = ? LIMIT 1")
    .get(id) as unknown as LibraryRow;

  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "library.created",
    targetType: "library",
    targetId: id,
    targetLabel: name,
    details: `${collectionType}: ${pathsResult.paths.join(", ")}`,
  });

  syncWatchers();
  startScan(id);

  return NextResponse.json(
    {
      library: toAdminLibraryDto({
        ...created,
        item_count: 0,
      }),
    },
    { status: 201, headers: NO_STORE_HEADERS }
  );
}
