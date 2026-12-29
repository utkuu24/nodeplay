import type { JfMediaSource, JfMediaStream, LanguageMode } from "@/lib/jellyfin/types";
import { getDb, type MediaItemRow } from "@/lib/server/db";
import { buildDisplayTitle, normalizeLanguage, parseJson } from "@/lib/server/scanner";

export const AUDIO_LANGUAGES = ["tr", "en", "de", "fr", "es", "it", "ru", "ar", "ja", "ko", "pt", "nl"];

export interface TurkishTracks {
  audio: boolean;
  subtitles: boolean;
}

export function correctedLanguage(item: Pick<MediaItemRow, "audio_language" | "season_id" | "series_id">): string | null {
  if (item.audio_language) return item.audio_language;
  for (const id of [item.season_id, item.series_id]) {
    if (!id) continue;
    const row = getDb().prepare("SELECT audio_language FROM media_items WHERE id = ?").get(id);
    if (typeof row?.audio_language === "string") return row.audio_language;
  }
  return null;
}

export function withAudioLanguage(source: JfMediaSource, language: string | null): JfMediaSource {
  if (!language) return source;
  const tracks = (source.MediaStreams ?? []).filter((stream) => stream.Type === "Audio");
  const target = tracks.find((track) => track.Index === source.DefaultAudioStreamIndex) ?? tracks[0];
  return {
    ...source,
    MediaStreams: source.MediaStreams?.map((stream) => {
      if (stream !== target) return stream;
      const corrected = { ...stream, Language: language };
      return { ...corrected, DisplayTitle: buildDisplayTitle(corrected) };
    }),
  };
}

const isTurkish = (stream: JfMediaStream) => normalizeLanguage(stream.Language) === "tr";

export function turkishTracks(source: JfMediaSource | undefined, language: string | null): TurkishTracks {
  const streams = source ? (withAudioLanguage(source, language).MediaStreams ?? []) : [];
  return {
    audio: streams.some((stream) => stream.Type === "Audio" && isTurkish(stream)),
    subtitles: streams.some((stream) => stream.Type === "Subtitle" && !stream.IsForced && isTurkish(stream)),
  };
}

export function folderTurkishTracks(rows: readonly MediaItemRow[]): Map<string, TurkishTracks> {
  const found = new Map<string, TurkishTracks>();
  const ids = rows.filter((row) => row.type === "Series" || row.type === "Season").map((row) => row.id);
  if (!ids.length) return found;
  const episodes = getDb()
    .prepare(
      `SELECT e.series_id, e.season_id, e.media_sources_json,
              COALESCE(e.audio_language, season.audio_language, series.audio_language) AS audio_language
       FROM media_items e
       LEFT JOIN media_items season ON season.id = e.season_id
       LEFT JOIN media_items series ON series.id = e.series_id
       WHERE e.type = 'Episode'
         AND (e.series_id IN (SELECT value FROM json_each(?1)) OR e.season_id IN (SELECT value FROM json_each(?1)))`,
    )
    .all(JSON.stringify(ids)) as unknown as Pick<
    MediaItemRow,
    "series_id" | "season_id" | "media_sources_json" | "audio_language"
  >[];
  for (const episode of episodes) {
    const [source] = parseJson<JfMediaSource[]>(episode.media_sources_json, []);
    const tracks = turkishTracks(source, episode.audio_language);
    for (const id of [episode.series_id, episode.season_id]) {
      if (!id) continue;
      const all = found.get(id) ?? { audio: true, subtitles: true };
      found.set(id, { audio: all.audio && tracks.audio, subtitles: all.subtitles && tracks.subtitles });
    }
  }
  return found;
}

export function chooseTracks(
  source: JfMediaSource,
  mode: LanguageMode,
  options: { audioIndex?: number;  downloadedPaths?: string[] } = {},
): { audioIndex: number | null; subtitleIndex: number } {
  const streams = source.MediaStreams ?? [];
  const audios = streams.filter((stream) => stream.Type === "Audio");
  const texts = streams.filter((stream) => stream.Type === "Subtitle" && stream.IsTextSubtitleStream);

  const standard = audios.find((track) => track.Index === source.DefaultAudioStreamIndex) ?? audios[0];
  const isCommentary = (track: JfMediaStream) => /comment|yorum/i.test(track.Title ?? "");
  const preferred =
    mode === "auto"
      ? undefined
      : audios.find((track) => !isCommentary(track) && isTurkish(track) === (mode === "dub"));
  const audio = audios.find((track) => track.Index === options.audioIndex) ?? preferred ?? standard;

  const downloaded = options.downloadedPaths ?? [];
  const rank = (stream: JfMediaStream) => {
    const position = stream.Path ? downloaded.indexOf(stream.Path) : -1;
    return position < 0 ? downloaded.length : position;
  };
  const turkish = texts.filter(isTurkish).sort((a, b) => rank(a) - rank(b));
  const forced = turkish.find((stream) => stream.IsForced);
  const subtitle =
    mode === "auto"
      ? texts.find((stream) => stream.IsForced || stream.IsDefault)
      : audio && isTurkish(audio)
        ? forced
        : (turkish.find((stream) => !stream.IsForced) ?? forced);

  return { audioIndex: audio?.Index ?? null, subtitleIndex: subtitle?.Index ?? -1 };
}
