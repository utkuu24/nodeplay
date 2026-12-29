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

type LibraryRouteContext = {
  params: Promise<{ id: string }>;
};

interface UpdateLibraryBody {
  name?: unknown;
  collectionType?: unknown;
  type?: unknown;
  paths?: unknown;
}

interface LibraryWithCountRow extends LibraryRow {
  item_count: number;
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

export async function PATCH(
  request: NextRequest,
  context: LibraryRouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  const db = getDb();

  const existing = db
    .prepare("SELECT * FROM libraries WHERE id = ? LIMIT 1")
    .get(id) as unknown as LibraryRow | undefined;

  if (!existing) {
    return NextResponse.json(
      { error: "Kütüphane bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  let body: UpdateLibraryBody;
  try {
    body = await readJsonBody<UpdateLibraryBody>(request, MAX_AUTH_BODY_BYTES);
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

  let nextName = existing.name;
  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      return NextResponse.json(
        { error: "Kütüphane adı metin olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const trimmed = body.name.trim();
    if (trimmed.length < 1 || trimmed.length > 120 || CONTROL_CHAR_RE.test(trimmed)) {
      return NextResponse.json(
        { error: "Kütüphane adı 1 ile 120 karakter arasında olmalıdır." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    nextName = trimmed;
  }

  let nextCollectionType: LibraryCollectionType = existing.collection_type;
  const rawCollectionType =
    body.collectionType !== undefined ? body.collectionType : body.type;
  if (rawCollectionType !== undefined) {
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
    nextCollectionType = rawCollectionType as LibraryCollectionType;
  }

  let nextPathsJson = existing.paths_json;
  if (body.paths !== undefined) {
    const pathsResult = normalizePaths(body.paths);
    if (!pathsResult.ok) {
      return NextResponse.json(
        { error: pathsResult.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    nextPathsJson = JSON.stringify(pathsResult.paths);
  }

  db.prepare(
    `UPDATE libraries
     SET name = ?,
         collection_type = ?,
         paths_json = ?
     WHERE id = ?`
  ).run(nextName, nextCollectionType, nextPathsJson, existing.id);

  syncWatchers();
  if (nextPathsJson !== existing.paths_json || nextCollectionType !== existing.collection_type) {
    startScan(existing.id);
  }

  const updated = db
    .prepare(
      `SELECT l.*, COUNT(m.id) AS item_count
       FROM libraries l
       LEFT JOIN media_items m ON m.library_id = l.id
       WHERE l.id = ?
       GROUP BY l.id
       LIMIT 1`
    )
    .get(existing.id) as unknown as LibraryWithCountRow;

  return NextResponse.json(
    {
      library: {
        id: updated.id,
        name: updated.name,
        collectionType: updated.collection_type,
        type: updated.collection_type,
        paths: parsePathsJson(updated.paths_json),
        itemCount: Number(updated.item_count ?? 0),
        lastScannedAt: updated.last_scanned_at,
        createdAt: updated.created_at,
      },
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function DELETE(
  request: NextRequest,
  context: LibraryRouteContext
): Promise<NextResponse> {
  const guard = requireAdmin(request);
  if (!guard.ok) {
    return guard.response;
  }

  const { id } = await context.params;
  const db = getDb();

  const existing = db
    .prepare("SELECT id, name FROM libraries WHERE id = ? LIMIT 1")
    .get(id) as unknown as { id: string; name: string } | undefined;

  if (!existing) {
    return NextResponse.json(
      { error: "Kütüphane bulunamadı." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  db.prepare("DELETE FROM libraries WHERE id = ?").run(id);
  recordAudit({
    request,
    actorId: guard.auth.user.id,
    actorUsername: guard.auth.user.username,
    action: "library.deleted",
    targetType: "library",
    targetId: id,
    targetLabel: existing.name,
  });
  syncWatchers();

  return NextResponse.json(
    { deleted: true, id },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
