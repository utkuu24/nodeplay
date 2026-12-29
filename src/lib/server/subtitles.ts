import fs from "node:fs/promises";
import path from "node:path";
import type { JfMediaSource, JfMediaStream } from "@/lib/jellyfin/types";
import { getDb, type MediaItemRow, type UserRow } from "@/lib/server/db";
import { downloadSubtitle, searchSubtitles, type SubtitleResult } from "@/lib/server/opensubtitles";
import { getItemRow, parseJson, refreshSidecars } from "@/lib/server/scanner";
import { MediaError } from "@/lib/server/transcoder";

export const SUBTITLE_LANGUAGES = ["tr", "en"];

interface DownloadRow {
  path: string;
  file_id: number;
  user_id: string | null;
}

function requireVideo(itemId: string): MediaItemRow & { file_path: string } {
  const item = getItemRow(itemId);
  if (!item?.file_path || item.type === "Audio") throw new MediaError(404, "İçerik bulunamadı.");
  return { ...item, file_path: item.file_path };
}

export function downloadedSubtitles(itemId: string): DownloadRow[] {
  return getDb()
    .prepare("SELECT path, file_id, user_id FROM downloaded_subtitles WHERE item_id = ? ORDER BY created_at DESC")
    .all(itemId) as unknown as DownloadRow[];
}

function mayRemove(download: DownloadRow | undefined, user: UserRow): boolean {
  return download !== undefined && (user.role === "admin" || download.user_id === user.id);
}

export function withRemovable(itemId: string, source: JfMediaSource, user: UserRow): JfMediaSource {
  const downloads = new Map(downloadedSubtitles(itemId).map((row) => [row.path, row]));
  if (!downloads.size) return source;
  return {
    ...source,
    MediaStreams: source.MediaStreams?.map((stream) =>
      stream.Path && mayRemove(downloads.get(stream.Path), user) ? { ...stream, CanDelete: true } : stream,
    ),
  };
}

function streamsOf(itemId: string): JfMediaStream[] {
  const [source] = parseJson<JfMediaSource[]>(getItemRow(itemId)?.media_sources_json, []);
  return source?.MediaStreams ?? [];
}

export function publicSubtitles(itemId: string, user: UserRow): JfMediaStream[] {
  const source = withRemovable(itemId, { MediaStreams: streamsOf(itemId) } as JfMediaSource, user);
  return (source.MediaStreams ?? [])
    .filter((stream) => stream.Type === "Subtitle")
    .map((stream) => ({ ...stream, Path: undefined }));
}

export async function findSubtitles(
  itemId: string,
  language: string,
  customQuery: string | null,
): Promise<{ query: string; results: SubtitleResult[] }> {
  const item = requireVideo(itemId);
  const series = item.series_id ? getItemRow(item.series_id) : null;
  const named = series ?? item;
  const query = customQuery ?? named.original_title ?? named.title;
  const episode =
    item.type === "Episode" && item.index_number !== null
      ? { season: item.parent_index_number ?? 1, number: item.index_number }
      : null;
  const year = customQuery || episode ? null : item.year;
  let results = await searchSubtitles({ query, language, episode, year });
  if (!results.length && year) results = await searchSubtitles({ query, language, episode });
  return { query, results };
}

async function writeNew(video: string, suffix: string, data: Buffer): Promise<string> {
  const stem = path.join(path.dirname(video), path.basename(video, path.extname(video)));
  for (let number = 1; number < 100; number += 1) {
    const target = `${stem}.${suffix}${number > 1 ? `.${number}` : ""}.srt`;
    try {
      await fs.writeFile(target, data, { flag: "wx" });
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      console.error("[NodePlay] subtitle:", error);
      throw new MediaError(500, "Altyazı videonun yanına kaydedilemedi. Disk bağlı ve yazılabilir mi?");
    }
  }
  throw new MediaError(409, "Bu içerik için zaten çok fazla altyazı var.");
}

export async function addSubtitle(
  itemId: string,
  user: UserRow,
  choice: { fileId: number; language: string; forced: boolean; hearingImpaired: boolean },
): Promise<{ index: number; remaining: number | null }> {
  const item = requireVideo(itemId);
  const indexOf = (file: string) => streamsOf(itemId).find((stream) => stream.Path === file)?.Index;

  const known = downloadedSubtitles(itemId).find((row) => row.file_id === choice.fileId);
  const knownIndex = known && indexOf(known.path);
  if (knownIndex !== undefined) return { index: knownIndex, remaining: null };

  await fs.access(item.file_path).catch(() => {
    throw new MediaError(409, "Video dosyasına ulaşılamıyor. Disk bağlı mı?");
  });
  const { data, remaining } = await downloadSubtitle(choice.fileId);
  const suffix = [choice.language, choice.forced && "forced", choice.hearingImpaired && "sdh"].filter(Boolean).join(".");
  const target = await writeNew(item.file_path, suffix, data);
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO downloaded_subtitles (path, item_id, file_id, user_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(target, itemId, choice.fileId, user.id, new Date().toISOString());
  await refreshSidecars(itemId);
  const index = indexOf(target);
  if (index === undefined) throw new MediaError(500, "Altyazı kaydedildi ama listeye eklenemedi.");
  return { index, remaining };
}

export async function removeSubtitle(itemId: string, user: UserRow, index: number): Promise<void> {
  requireVideo(itemId);
  const file = streamsOf(itemId).find((stream) => stream.Type === "Subtitle" && stream.Index === index)?.Path;
  const download = downloadedSubtitles(itemId).find((row) => row.path === file);
  if (!download) throw new MediaError(404, "Bu altyazı uygulamadan eklenmemiş, buradan silinemez.");
  if (!mayRemove(download, user)) throw new MediaError(403, "Yalnızca kendi eklediğin altyazıyı kaldırabilirsin.");
  await fs.rm(download.path, { force: true });
  getDb().prepare("DELETE FROM downloaded_subtitles WHERE path = ?").run(download.path);
  await refreshSidecars(itemId);
}
