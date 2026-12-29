import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { JfMediaSource } from "@/lib/jellyfin/types";
import { compareTracks, type AudioTrackRef, type SyncResult } from "@/lib/server/audio-sync";
import { getDb, type MediaItemRow } from "@/lib/server/db";
import { AUDIO_LANGUAGES, correctedLanguage } from "@/lib/server/languages";
import {
  FFMPEG_PATH,
  FFPROBE_PATH,
  getItemRow,
  normalizeLanguage,
  parseJson,
  runProcess,
  startScan,
  TEXT_SUBTITLE_CODECS,
} from "@/lib/server/scanner";
import { getActiveTranscodes, MediaError } from "@/lib/server/transcoder";

const FORMATS: Record<string, "mp4" | "matroska"> = {
  ".mp4": "mp4",
  ".m4v": "mp4",
  ".mov": "mp4",
  ".mkv": "matroska",
};
const LANGUAGE_TAGS: Record<string, string> = {
  tr: "tur", en: "eng", de: "ger", fr: "fre", es: "spa", it: "ita",
  ru: "rus", ar: "ara", ja: "jpn", ko: "kor", pt: "por", nl: "dut",
};
const MAX_MANUAL_SECONDS = 30;
const SPARE_BYTES = 500 * 1024 * 1024;

interface MergeRow {
  id: string;
  target_id: string;
  dub_id: string;
  title: string;
  target_path: string;
  dub_path: string;
  backup_path: string;
  state: "running" | "review";
  created_at: string;
}

interface Job {
  kind: "compare" | "merge";
  state: "running" | "done" | "failed";
  step: string;
  progress: number | null;
  error: string | null;
  targetId: string;
  dubId: string;
  result: SyncResult | null;
  cancelled: boolean;
}

const globalForMerge = globalThis as typeof globalThis & {
  __nodeplayMerge?: { job: Job | null; child: ChildProcess | null; recovered: Promise<void> | null; busy: boolean };
};
const store = (globalForMerge.__nodeplayMerge ??= { job: null, child: null, recovered: null, busy: false });

const temporaryPath = (row: Pick<MergeRow, "id" | "target_path">) =>
  path.join(path.dirname(row.target_path), `.nodeplay-birlesim-${row.id}${path.extname(row.target_path)}`);

const inodeOf = (file: string) => fs.stat(file).then((stat) => stat.ino, () => null);

export async function getMergeStatus() {
  await recover();
  const db = getDb();
  const films = (
    db.prepare("SELECT * FROM media_items WHERE type = 'Movie' AND file_path IS NOT NULL").all() as unknown as MediaItemRow[]
  )
    .map((item) => {
      const languages = audioLanguages(item);
      return {
        id: item.id,
        title: item.title,
        year: item.year,
        file: path.basename(item.file_path ?? ""),
        languages,
        minutes: Math.round(item.runtime_ticks / 600_000_000),
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title, "tr", { numeric: true }));
  const reviews = (
    db.prepare("SELECT * FROM merges WHERE state = 'review' ORDER BY created_at DESC").all() as unknown as MergeRow[]
  ).map((row) => ({
    id: row.id,
    targetId: row.target_id,
    title: row.title,
    dubFile: path.basename(row.dub_path),
  }));
  const job = store.job && {
    kind: store.job.kind,
    state: store.job.state,
    step: store.job.step,
    progress: store.job.progress,
    error: store.job.error,
    targetId: store.job.targetId,
    dubId: store.job.dubId,
    result: store.job.result && {
      verdict: store.job.result.verdict,
      offset: store.job.result.offset,
      speed: store.job.result.speed,
    },
  };
  return { films, reviews, job, languages: AUDIO_LANGUAGES };
}

function audioLanguages(item: MediaItemRow): (string | null)[] {
  const [source] = parseJson<JfMediaSource[]>(item.media_sources_json, []);
  const tracks = source?.MediaStreams?.filter((stream) => stream.Type === "Audio") ?? [];
  const main = tracks.find((track) => track.Index === source?.DefaultAudioStreamIndex) ?? tracks[0];
  const corrected = correctedLanguage(item);
  return tracks.map((track) => (track === main && corrected) || normalizeLanguage(track.Language));
}

interface ProbedStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  channels?: number;
  tags?: { language?: string };
}

interface Probed {
  duration: number;
  streams: ProbedStream[];
}

async function probe(file: string): Promise<Probed> {
  const output = await runProcess(
    FFPROBE_PATH,
    ["-v", "error", "-show_streams", "-show_entries", "format=duration", "-of", "json", file],
    { timeoutMs: 60_000 },
  );
  const parsed = JSON.parse(output) as { streams?: ProbedStream[]; format?: { duration?: string } };
  const duration = Number(parsed.format?.duration);
  if (!(duration > 0)) throw new MediaError(422, "Filmin süresi okunamadı.");
  return { duration, streams: parsed.streams ?? [] };
}

const audioOf = (file: Probed) => file.streams.filter((stream) => stream.codec_type === "audio");

function requireFilm(id: unknown): MediaItemRow & { file_path: string } {
  const item = typeof id === "string" ? getItemRow(id) : null;
  if (!item?.file_path || item.type !== "Movie") throw new MediaError(404, "Film bulunamadı.");
  return item as MediaItemRow & { file_path: string };
}

interface Pair {
  target: MediaItemRow & { file_path: string };
  dub: MediaItemRow & { file_path: string };
}

function requirePair(targetId: unknown, dubId: unknown): Pair {
  const target = requireFilm(targetId);
  const dub = requireFilm(dubId);
  if (target.id === dub.id) throw new MediaError(400, "İki farklı film dosyası seç.");
  const pending = getDb()
    .prepare("SELECT 1 FROM merges WHERE target_id IN (?1, ?2) OR dub_id IN (?1, ?2)")
    .get(target.id, dub.id);
  if (pending) throw new MediaError(409, "Bu film için onay bekleyen bir birleştirme var. Önce onu sonuçlandır.");
  if (!FORMATS[path.extname(target.file_path).toLowerCase()]) {
    throw new MediaError(400, "Orijinal film MP4, M4V, MOV veya MKV olmalı.");
  }
  if (audioLanguages(target).includes("tr")) {
    throw new MediaError(400, "Orijinal olarak seçtiğin filmde zaten Türkçe ses var. İki seçimi yer değiştirmeyi dene.");
  }
  const spoken = audioLanguages(dub);
  if (!spoken.includes("tr") && !spoken.includes(null)) {
    throw new MediaError(400, "Dublajlı olarak seçtiğin filmde Türkçe ses görünmüyor. Yanlışsa önce Ses Dili Düzeltme'den dilini Türkçe yap.");
  }
  return { target, dub };
}

function dubTrack({ dub }: Pair, probed: Probed): AudioTrackRef & { channels: number } {
  const tracks = audioOf(probed);
  const track = tracks.find((stream) => normalizeLanguage(stream.tags?.language) === "tr") ?? tracks[0];
  if (!track) throw new MediaError(422, "Dublajlı dosyada ses yok.");
  return { path: dub.file_path, stream: track.index, duration: probed.duration, channels: track.channels ?? 2 };
}

function originalTrack(file: string, probed: Probed): AudioTrackRef {
  const track = audioOf(probed)[0];
  if (!track) throw new MediaError(422, "Orijinal filmde ses yok.");
  return { path: file, stream: track.index, duration: probed.duration };
}

function startJob(kind: Job["kind"], pair: Pair, step: string, result: SyncResult | null, run: (job: Job) => Promise<void>) {
  if (store.busy || store.job?.state === "running") throw new MediaError(409, "Başka bir işlem sürüyor, bitmesini bekle.");
  const job: Job = {
    kind, state: "running", step, progress: null, error: null,
    targetId: pair.target.id, dubId: pair.dub.id, result, cancelled: false,
  };
  store.job = job;
  void run(job)
    .then(() => {
      job.state = "done";
    })
    .catch((error: unknown) => {
      job.state = "failed";
      if (!job.cancelled && !(error instanceof MediaError)) console.error("[merge]", error);
      job.error = job.cancelled
        ? "İptal edildi. Dosyalarına dokunulmadı."
        : error instanceof MediaError
          ? error.message
          : "İşlem tamamlanamadı. Dosyalarına dokunulmadı.";
    })
    .finally(() => {
      store.child = null;
    });
}

const checkCancelled = (job: Job) => {
  if (job.cancelled) throw new MediaError(499, "İptal edildi.");
};

export function cancelJob(): void {
  if (store.job?.state !== "running") return;
  store.job.cancelled = true;
  store.child?.kill("SIGKILL");
}

export async function startComparison(targetId: unknown, dubId: unknown): Promise<void> {
  await recover();
  const pair = requirePair(targetId, dubId);
  startJob("compare", pair, "Sesler karşılaştırılıyor", null, async (job) => {
    const [film, dub] = await Promise.all([probe(pair.target.file_path), probe(pair.dub.file_path)]);
    if (Math.min(film.duration, dub.duration) < 600) throw new MediaError(422, "Dosyalar karşılaştırmak için çok kısa.");
    job.result = await compareTracks(originalTrack(pair.target.file_path, film), dubTrack(pair, dub), (share) => {
      checkCancelled(job);
      job.progress = Math.round(share * 100);
    });
  });
}

export async function startMerge(input: {
  targetId: unknown;
  dubId: unknown;
  originalLanguage: unknown;
  shift: unknown;
}): Promise<void> {
  await recover();
  const pair = requirePair(input.targetId, input.dubId);
  const shift = input.shift ?? 0;
  if (typeof shift !== "number" || !Number.isFinite(shift) || Math.abs(shift) > MAX_MANUAL_SECONDS) {
    throw new MediaError(400, `Elle düzeltme en fazla ${MAX_MANUAL_SECONDS} saniye olabilir.`);
  }
  const language = input.originalLanguage;
  if (typeof language !== "string" || language === "tr" || !AUDIO_LANGUAGES.includes(language)) {
    throw new MediaError(400, "Orijinal sesin dilini seç.");
  }
  const last = store.job;
  const sync = last?.targetId === pair.target.id && last.dubId === pair.dub.id ? last.result : null;
  if (!sync) throw new MediaError(409, "Önce iki dosyayı karşılaştır.");
  if (sync.verdict === "different") throw new MediaError(422, "Bu iki dosyanın kurgusu farklı, sesi uymaz.");
  const watched = new Set(getActiveTranscodes().map((session) => session.itemId));
  if (watched.has(pair.target.id) || watched.has(pair.dub.id)) {
    throw new MediaError(409, "Bu film şu an izleniyor. Bitince tekrar dene.");
  }
  startJob("merge", pair, "Hazırlanıyor", sync, (job) => merge(job, pair, sync, language, shift));
}

async function merge(job: Job, pair: Pair, sync: SyncResult, language: string, shift: number): Promise<void> {
  const target = pair.target.file_path;
  const folder = path.dirname(target);
  const [film, dub, before, space] = await Promise.all([
    probe(target),
    probe(pair.dub.file_path),
    fs.stat(target),
    fs.statfs(folder),
  ]);
  if (space.bavail * space.bsize < before.size * 1.15 + SPARE_BYTES) {
    throw new MediaError(507, "Diskte yeterli boş yer yok.");
  }
  const format = FORMATS[path.extname(target).toLowerCase()];
  const bitmaps = film.streams.some(
    (stream) => stream.codec_type === "subtitle" && !TEXT_SUBTITLE_CODECS.has(stream.codec_name ?? ""),
  );
  if (format === "mp4" && bitmaps) {
    throw new MediaError(422, "Orijinal filmin içindeki resim tabanlı altyazı MP4'e konamıyor.");
  }

  const id = crypto.randomUUID();
  const row: MergeRow = {
    id,
    target_id: pair.target.id,
    dub_id: pair.dub.id,
    title: pair.target.title,
    target_path: target,
    dub_path: pair.dub.file_path,
    backup_path: path.join(folder, `.nodeplay-yedek-${id}${path.extname(target)}`),
    state: "running",
    created_at: new Date().toISOString(),
  };
  const db = getDb();
  db.prepare(
    `INSERT INTO merges (id, target_id, dub_id, title, target_path, dub_path, backup_path, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.target_id, row.dub_id, row.title, row.target_path, row.dub_path, row.backup_path, row.state, row.created_at,
  );

  const output = temporaryPath(row);
  try {
    const track = dubTrack(pair, dub);
    const measured = sync.verdict === "match";
    const speed = measured ? sync.speed : 1;
    const late = (measured ? sync.offset : 0) - shift;
    job.step = "Türkçe ses ekleniyor";
    await runMerge(job, { film, format, target, track, output, language, speed, late });
    checkCancelled(job);

    job.step = "Sonuç denetleniyor";
    job.progress = null;
    await verify(job, { film, output, before: before.size, checkSync: measured && shift === 0 });
    checkCancelled(job);
    const now = await fs.stat(target);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
      throw new MediaError(409, "Orijinal dosya bu sırada değişti, birleştirme uygulanmadı.");
    }
    const handle = await fs.open(output, "r+");
    await handle.sync().finally(() => handle.close());
    await swapIn(row, output);
  } catch (error) {
    await settle(row);
    throw error;
  }
  db.prepare("UPDATE merges SET state = 'review' WHERE id = ?").run(id);
  startScan(pair.target.library_id);
}

async function swapIn(row: MergeRow, output: string): Promise<void> {
  try {
    await fs.link(row.target_path, row.backup_path);
  } catch {
    await fs.rename(row.target_path, row.backup_path);
  }
  await fs.rename(output, row.target_path);
}

function runMerge(
  job: Job,
  options: {
    film: Probed;
    format: "mp4" | "matroska";
    target: string;
    track: AudioTrackRef & { channels: number };
    output: string;
    language: string;
    speed: number;
    late: number;
  },
): Promise<void> {
  const { film, format, target, track, output, language, speed, late } = options;
  const originals = audioOf(film);
  const added = originals.length;
  const filters = ["aresample=async=1:first_pts=0"];
  if (speed !== 1) filters.push("aresample=192000", `asetrate=${Math.round(192_000 * speed)}`);
  filters.push("aresample=48000");
  if (late > 0) filters.push(`atrim=start=${late.toFixed(4)}`, "asetpts=PTS-STARTPTS");
  else if (late < 0) filters.push(`adelay=${Math.round(-late * 1000)}:all=1`);
  filters.push("apad", `atrim=end=${film.duration.toFixed(3)}`);

  const isHevc = film.streams.some((stream) => stream.codec_type === "video" && stream.codec_name === "hevc");
  const args = [
    "-c", "3", "nice", "-n", "15", FFMPEG_PATH,
    "-nostdin", "-v", "error", "-y", "-progress", "pipe:1",
    "-i", target, "-i", track.path,
    "-filter_complex", `[1:${track.stream}]${filters.join(",")}[dub]`,
    "-map", "0:v:0", "-map", "0:a", "-map", "[dub]", "-map", "0:s?",
    ...(format === "matroska" ? ["-map", "0:t?"] : []),
    "-c", "copy",
    ...(format === "mp4" ? ["-c:s", "mov_text", "-movflags", "+faststart", ...(isHevc ? ["-tag:v", "hvc1"] : [])] : []),
    `-c:a:${added}`, "aac", `-b:a:${added}`, track.channels > 2 ? "384k" : "192k",
    ...originals.flatMap((stream, position) =>
      position === 0 || !normalizeLanguage(stream.tags?.language)
        ? [`-metadata:s:a:${position}`, `language=${LANGUAGE_TAGS[language]}`]
        : [],
    ),
    `-metadata:s:a:${added}`, "language=tur",
    `-disposition:a:${added}`, "0",
    "-disposition:a:0", "default",
    "-threads", "2", "-f", format, output,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("ionice", args, { stdio: ["ignore", "pipe", "pipe"] });
    store.child = child;
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const match = [...chunk.toString().matchAll(/out_time_us=(\d+)/g)].at(-1);
      if (match) job.progress = Math.min(99, Math.round(Number(match[1]) / 10_000 / film.duration));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errors.length < 4000) errors += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      store.child = null;
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg ${code}: ${errors.trim().slice(-500)}`));
    });
  });
}

async function verify(
  job: Job,
  options: { film: Probed; output: string; before: number; checkSync: boolean },
): Promise<void> {
  const { film, output, before, checkSync } = options;
  const [result, { size }] = await Promise.all([probe(output), fs.stat(output)]);
  const video = (file: Probed) => file.streams.find((stream) => stream.codec_type === "video")?.codec_name;
  const tracks = audioOf(result);
  const subtitles = (file: Probed) => file.streams.filter((stream) => stream.codec_type === "subtitle").length;
  if (
    Math.abs(result.duration - film.duration) > 2 ||
    video(result) !== video(film) ||
    tracks.length !== audioOf(film).length + 1 ||
    subtitles(result) !== subtitles(film) ||
    size < before * 0.8
  ) {
    throw new MediaError(422, "Birleşen dosya denetimden geçmedi. Orijinal film değiştirilmedi.");
  }
  if (!checkSync) return;
  const check = await compareTracks(
    originalTrack(output, result),
    { path: output, stream: tracks[tracks.length - 1].index, duration: result.duration },
    () => checkCancelled(job),
    [0.05, 0.3, 0.6, 0.86],
  );
  if (check.verdict !== "match" || check.points.some((point) => Math.abs(point.offset) > 0.08)) {
    throw new MediaError(422, "Birleşen filmde ses görüntüyle uyuşmadı. Orijinal film değiştirilmedi.");
  }
}

async function settle(row: MergeRow): Promise<void> {
  await fs.rm(temporaryPath(row), { force: true });
  const [film, backup] = await Promise.all([inodeOf(row.target_path), inodeOf(row.backup_path)]);
  if (film !== null && backup !== null && film !== backup) {
    getDb().prepare("UPDATE merges SET state = 'review' WHERE id = ?").run(row.id);
    return;
  }
  if (film === null && backup !== null) await fs.rename(row.backup_path, row.target_path);
  else if (backup !== null) await fs.rm(row.backup_path);
  getDb().prepare("DELETE FROM merges WHERE id = ?").run(row.id);
}

function recover(): Promise<void> {
  store.recovered ??= (async () => {
    const rows = getDb().prepare("SELECT * FROM merges WHERE state = 'running'").all() as unknown as MergeRow[];
    for (const row of rows) {
      if ((await inodeOf(path.dirname(row.target_path))) === null) continue;
      await settle(row);
    }
  })().catch((error: unknown) => {
    store.recovered = null;
    throw error;
  });
  return store.recovered;
}

async function finishReview(id: unknown, action: (row: MergeRow, target: MediaItemRow | null) => Promise<void>): Promise<void> {
  await recover();
  const row = (typeof id === "string"
    ? getDb().prepare("SELECT * FROM merges WHERE id = ? AND state = 'review'").get(id)
    : undefined) as unknown as MergeRow | undefined;
  if (!row) throw new MediaError(404, "Birleştirme bulunamadı.");
  if (store.busy || store.job?.state === "running") throw new MediaError(409, "Başka bir işlem sürüyor, bitmesini bekle.");
  store.busy = true;
  try {
    const target = getItemRow(row.target_id);
    await action(row, target);
    getDb().prepare("DELETE FROM merges WHERE id = ?").run(row.id);
    if (target) startScan(target.library_id);
  } finally {
    store.busy = false;
  }
}

export function undoMerge(id: unknown): Promise<void> {
  return finishReview(id, async (row) => {
    if ((await inodeOf(row.backup_path)) === null) {
      throw new MediaError(409, "Yedek dosyaya ulaşılamıyor. Disk bağlı mı?");
    }
    await fs.rename(row.backup_path, row.target_path);
  });
}

export function confirmMerge(id: unknown): Promise<void> {
  return finishReview(id, async (row, target) => {
    const merged = await probe(row.target_path).catch(() => null);
    if (!merged || !audioOf(merged).some((stream) => normalizeLanguage(stream.tags?.language) === "tr")) {
      throw new MediaError(409, "Birleşen film okunamadı, hiçbir dosya silinmedi.");
    }
    if (target) {
      getDb()
        .prepare(
          `INSERT OR IGNORE INTO playback_progress
             (user_id, item_id, position_ticks, is_played, is_favorite, play_count, last_played_at)
           SELECT user_id, ?, position_ticks, is_played, is_favorite, play_count, last_played_at
           FROM playback_progress WHERE item_id = ?`,
        )
        .run(target.id, row.dub_id);
    }
    await fs.rm(row.backup_path, { force: true });
    await fs.rm(row.dub_path, { force: true });
  });
}
