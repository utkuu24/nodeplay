import type { NextRequest } from "next/server";
import type { JfMediaSource } from "@/lib/jellyfin/types";
import { requireAdmin } from "@/lib/server/auth";
import { getDb, type MediaItemRow } from "@/lib/server/db";
import { AUDIO_LANGUAGES } from "@/lib/server/languages";
import { getItemRow, normalizeLanguage, parseJson } from "@/lib/server/scanner";
import { MAX_AUTH_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import { MediaError } from "@/lib/server/transcoder";

const CORRECTABLE = ["Movie", "Video", "MusicVideo", "Series", "Season", "Episode"];

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

type Row = Pick<
  MediaItemRow,
  "id" | "type" | "title" | "year" | "index_number" | "series_id" | "season_id" | "media_sources_json" | "audio_language"
>;

function statedLanguages(rows: Row[]): (string | null)[] {
  const languages = rows.flatMap((row) => {
    const [source] = parseJson<JfMediaSource[]>(row.media_sources_json, []);
    const audio = source?.MediaStreams?.filter((stream) => stream.Type === "Audio") ?? [];
    return audio.map((stream) => normalizeLanguage(stream.Language));
  });
  return [...new Set(languages)];
}

export async function GET(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  const rows = getDb()
    .prepare(
      `SELECT id, type, title, year, index_number, series_id, season_id, media_sources_json, audio_language
       FROM media_items WHERE type IN ('Movie', 'Video', 'MusicVideo', 'Series', 'Season', 'Episode')`,
    )
    .all() as unknown as Row[];
  const episodes = rows.filter((row) => row.type === "Episode");
  const entry = (row: Row, files: Row[]) => ({
    id: row.id,
    title: row.title,
    year: row.year,
    fileCount: files.length,
    stated: statedLanguages(files),
    corrected: row.audio_language,
  });

  const items = rows
    .filter((row) => row.type !== "Season" && row.type !== "Episode")
    .map((row) => {
      if (row.type !== "Series") return { ...entry(row, [row]), seasons: [] };
      const seasons = rows
        .filter((season) => season.type === "Season" && season.series_id === row.id)
        .sort((a, b) => (a.index_number ?? 0) - (b.index_number ?? 0))
        .map((season) => entry(season, episodes.filter((episode) => episode.season_id === season.id)));
      return { ...entry(row, episodes.filter((episode) => episode.series_id === row.id)), seasons };
    })
    .sort((a, b) => a.title.localeCompare(b.title, "tr", { numeric: true }));
  return reply({ items, languages: AUDIO_LANGUAGES });
}

export async function PUT(request: NextRequest): Promise<Response> {
  const guard = requireAdmin(request);
  if (!guard.ok) return guard.response;
  let body: { id?: unknown; language?: unknown };
  try {
    body = await readJsonBody<{ id?: unknown; language?: unknown }>(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    if (error instanceof MediaError) return reply({ error: error.message }, error.status);
    return reply({ error: "Geçersiz istek." }, 400);
  }
  const language = body.language ?? null;
  if (typeof body.id !== "string" || (language !== null && !AUDIO_LANGUAGES.includes(language as string))) {
    return reply({ error: "Geçersiz istek." }, 400);
  }
  const item = getItemRow(body.id);
  if (!item || !CORRECTABLE.includes(item.type)) return reply({ error: "İçerik bulunamadı." }, 404);

  const db = getDb();
  if (item.type === "Series" || item.type === "Season") {
    db.prepare(`UPDATE media_items SET audio_language = NULL WHERE ${item.type === "Series" ? "series_id" : "season_id"} = ?`).run(item.id);
  }
  db.prepare("UPDATE media_items SET audio_language = ? WHERE id = ?").run(language as string | null, item.id);
  return reply({ ok: true });
}
