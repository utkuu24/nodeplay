import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { JfMediaSource, JfMediaStream, JfPerson } from "@/lib/jellyfin/types";
import {
  getDb,
  getDbPath,
  type LibraryRow,
  type MediaItemRow,
} from "@/lib/server/db";
import { getSecretSetting } from "@/lib/server/secrets";
import { decodeSubtitle, detectSubtitleLanguage } from "@/lib/server/subtitle-text";
import {
  cacheRemoteImage,
  fetchFreeMovieMetadata,
  fetchFreeShowMetadata,
  type OnlineMetadata,
} from "@/lib/server/metadata";

export const FFPROBE_PATH = process.env.FFPROBE_PATH || "/usr/bin/ffprobe";
export const FFMPEG_PATH = process.env.FFMPEG_PATH || "/usr/bin/ffmpeg";

const TICKS_PER_SECOND = 10_000_000;
const PROBE_CONCURRENCY = 3;
const MAX_REPORTED_ERRORS = 50;
const MAX_CAST = 20;

const VIDEO_EXTENSIONS = new Set([".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".m4a", ".aac", ".ogg", ".wav"]);
const SUBTITLE_EXTENSIONS = new Set([".srt", ".vtt", ".ass", ".ssa"]);
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];

const IGNORED_DIRS = new Set(["@eadir", "lost+found", "$recycle.bin", "system volume information"]);
const EXTRAS_DIRS = new Set([
  "extras",
  "featurettes",
  "trailers",
  "behind the scenes",
  "deleted scenes",
  "interviews",
  "sample",
  "samples",
]);
const EXTRAS_FILE_RE = /(?:^sample$|[-.\s_](?:sample|trailer|featurette|behindthescenes|deleted)$)/i;
const SUBTITLE_DIRS = new Set(["subs", "subtitles", "sub", "altyazi", "altyazı"]);

const FRAME_SUFFIX = "-frame.jpg";

export const TEXT_SUBTITLE_CODECS = new Set([
  "srt",
  "subrip",
  "ass",
  "ssa",
  "vtt",
  "webvtt",
  "mov_text",
  "text",
]);

export function getCacheDir(...segments: string[]): string {
  return path.join(path.dirname(getDbPath()), "cache", ...segments);
}

export function stableId(...parts: (string | number)[]): string {
  return crypto.createHash("md5").update(parts.join("\u0000")).digest("hex");
}

export function normalizeText(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function runProcess(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs,
      killSignal: "SIGKILL",
      signal: options.signal,
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_000) stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8"));
        return;
      }
      const reason = signal ? `stopped (${signal})` : `exited with ${code}`;
      const detail = stderr.trim().split("\n").at(-1) ?? "";
      reject(new Error(`${path.basename(command)} ${reason}${detail ? `: ${detail}` : ""}`));
    });
  });
}

async function mapConcurrent<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

export interface ScanStatus {
  isScanning: boolean;
  state: "idle" | "running" | "completed" | "failed";
  libraryId: string | null;
  libraryName: string | null;
  currentFile: string | null;
  totalFiles: number;
  processedFiles: number;
  progress: number;
  added: number;
  updated: number;
  removed: number;
  queued: number;
  errors: string[];
  startedAt: string | null;
  finishedAt: string | null;
}

interface ScannerState {
  status: ScanStatus;
  queue: Set<string>;
  running: Promise<void> | null;
}

const globalForScanner = globalThis as typeof globalThis & {
  __nodeplayScanner?: ScannerState;
};

function scannerState(): ScannerState {
  globalForScanner.__nodeplayScanner ??= {
    status: {
      isScanning: false,
      state: "idle",
      libraryId: null,
      libraryName: null,
      currentFile: null,
      totalFiles: 0,
      processedFiles: 0,
      progress: 0,
      added: 0,
      updated: 0,
      removed: 0,
      queued: 0,
      errors: [],
      startedAt: null,
      finishedAt: null,
    },
    queue: new Set(),
    running: null,
  };
  return globalForScanner.__nodeplayScanner;
}

export function getScanStatus(): ScanStatus {
  const { status, queue } = scannerState();
  const progress = status.totalFiles
    ? Math.min(100, Math.round((status.processedFiles / status.totalFiles) * 100))
    : status.state === "completed"
      ? 100
      : 0;
  return { ...status, progress, queued: queue.size, errors: [...status.errors] };
}

function reportError(message: string): void {
  const { status } = scannerState();
  console.warn("[NodePlay] scan:", message);
  if (status.errors.length < MAX_REPORTED_ERRORS) status.errors.push(message);
}

const RELEASE_TAG_RE =
  /[\s([{-]+(?:2160p|1440p|1080[pi]|720p|576p|480p|4k|uhd|blu-?ray|b[dr]rip|web-?(?:dl|rip)|web|hdtv|hdrip|dvd-?(?:rip|scr)?|x26[45]|h ?26[45]|hevc|xvid|divx|remux|hdr(?:10)?|10bit|aac\d?|e?ac3|ddp?5|dts(?:-hd)?|truehd|atmos|nf|amzn)(?=$|[\s)\]}.,-]).*$/i;

function latestYear(): number {
  return new Date().getFullYear() + 2;
}

export interface ParsedTitle {
  title: string;
  year: number | null;
}

export function parseTitle(rawName: string): ParsedTitle {
  let name = rawName.replace(/_/g, " ");
  if (!name.includes(" ")) {
    name = name
      .replace(/\b(?:[A-Za-z]\.){2,}[A-Za-z]?/g, (match) => match.replace(/\./g, "\u0001"))
      .replace(/\.+/g, " ")
      .replace(/\u0001/g, ".");
  }
  name = name.replace(/\s+/g, " ").trim();
  let year: number | null = null;

  const bracketed = [...name.matchAll(/[([{]((?:19|20)\d{2})[)\]}]/g)].at(-1);
  if (bracketed) {
    year = Number(bracketed[1]);
    if (bracketed.index > 0) name = name.slice(0, bracketed.index);
    else name = name.slice(bracketed[0].length);
  } else {
    const bare = [...name.matchAll(/(?<=\s)(?:19|20)\d{2}(?=$|\s)/g)]
      .filter((match) => Number(match[0]) <= latestYear())
      .at(-1);
    if (bare) {
      year = Number(bare[0]);
      name = name.slice(0, bare.index);
    }
  }

  const title = name
    .replace(RELEASE_TAG_RE, "")
    .replace(/\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–.]+|[\s\-–([{]+$/g, "")
    .trim();
  return { title: title || rawName, year };
}

export function parseSeasonFolder(name: string): number | null {
  const clean = name.replace(/[._]/g, " ").trim();
  if (/^(?:specials?|özel(?: bölümler)?)$/i.test(clean)) return 0;
  const match =
    clean.match(/^(?:season|sezon|series|staffel)\s*(\d{1,4})\b/i) ??
    clean.match(/^(\d{1,3})\s*(?:season|sezon)\b/i) ??
    clean.match(/^s(\d{1,3})$/i);
  return match ? Number(match[1]) : null;
}

export interface ParsedEpisode {
  season: number | null;
  episode: number | null;
  showName: string;
  title: string | null;
}

export function parseEpisode(baseName: string): ParsedEpisode {
  const patterns: { re: RegExp; hasSeason: boolean }[] = [
    { re: /(?<![a-z\d])s(\d{1,4})[\s._-]*e(\d{1,4})(?:[\s._-]*e\d{1,4})*(?!\d)/i, hasSeason: true },
    { re: /(?<![\dx])(\d{1,2})x(\d{2,3})(?!\d)/i, hasSeason: true },
    {
      re: /(?:season|sezon)[\s._-]*(\d{1,3})[\s._-]*(?:episode|b[öo]l[üu]m|ep)[\s._-]*(\d{1,4})/i,
      hasSeason: true,
    },
    { re: /(\d{1,3})\.?[\s._-]*sezon[\s._-]*(\d{1,4})\.?[\s._-]*b[öo]l[üu]m/i, hasSeason: true },
    { re: /(?:\bepisode|\bb[öo]l[üu]m|\bep?)[\s._-]*(\d{1,4})\b/i, hasSeason: false },
    { re: /(\d{1,4})\.?[\s._-]*b[öo]l[üu]m/i, hasSeason: false },
    { re: /^(\d{1,3})(?=$|[\s._-])/, hasSeason: false },
    { re: /[\s_]-[\s_](\d{1,3})(?=$|[\s._[(-])/, hasSeason: false },
  ];

  for (const { re, hasSeason } of patterns) {
    const match = re.exec(baseName);
    if (!match) continue;
    const before = baseName.slice(0, match.index).replace(/[\s._-]+$/, "");
    const after = baseName.slice(match.index + match[0].length).replace(/^[\s._-]+/, "");
    const cleaned = after ? ` ${after.includes(" ") ? after : after.replace(/[._]+/g, " ")}` : "";
    const title = cleaned.replace(RELEASE_TAG_RE, "").replace(/\s*[[({].*$/, "").trim();
    return {
      season: hasSeason ? Number(match[1]) : null,
      episode: Number(hasSeason ? match[2] : match[1]),
      showName: before ? parseTitle(before).title : "",
      title: title || null,
    };
  }
  return { season: null, episode: null, showName: "", title: null };
}

interface FoundFile {
  path: string;
  dir: string;
  base: string;
  ext: string;
  kind: "video" | "audio";
  root: string;
  size: number;
  mtimeMs: number;
}

interface WalkResult {
  files: FoundFile[];
  listings: Map<string, string[]>;
  unreadable: string[];
}

async function walk(root: string, wanted: "video" | "audio" | "both"): Promise<WalkResult> {
  const result: WalkResult = { files: [], listings: new Map(), unreadable: [] };
  const visited = new Set<string>();

  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      const real = await fs.realpath(dir);
      if (visited.has(real)) return;
      visited.add(real);
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      result.unreadable.push(dir);
      reportError(`${dir}: ${errorText(error)}`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "tr", { numeric: true }));
    result.listings.set(
      dir,
      entries.map((entry) => entry.name),
    );

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      const lower = entry.name.toLowerCase();
      const ext = path.extname(lower);
      const kind = VIDEO_EXTENSIONS.has(ext) ? "video" : AUDIO_EXTENSIONS.has(ext) ? "audio" : null;
      if (entry.isFile() && !kind) continue;

      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch (error) {
        result.unreadable.push(fullPath);
        reportError(`${fullPath}: ${errorText(error)}`);
        continue;
      }

      if (stat.isDirectory()) {
        if (IGNORED_DIRS.has(lower)) continue;
        if (wanted !== "audio" && dir !== root && EXTRAS_DIRS.has(lower)) continue;
        await visit(fullPath);
      } else if (stat.isFile() && kind && (wanted === "both" || wanted === kind)) {
        const base = path.basename(entry.name, path.extname(entry.name));
        if (kind === "video" && EXTRAS_FILE_RE.test(base)) continue;
        result.files.push({
          path: fullPath,
          dir,
          base,
          ext,
          kind,
          root,
          size: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
        });
      }
    }
  };

  await visit(root);
  return result;
}

interface ProbeSideData {
  side_data_type?: string;
  rotation?: number;
  dv_profile?: number;
  dv_level?: number;
  dv_bl_signal_compatibility_id?: number;
}

interface ProbeStream {
  index: number;
  codec_name?: string;
  codec_type?: string;
  codec_tag_string?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
  pix_fmt?: string;
  field_order?: string;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
  color_range?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  bit_rate?: string;
  bits_per_raw_sample?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
  side_data_list?: ProbeSideData[];
}

interface ProbeResult {
  streams?: ProbeStream[];
  format?: { format_name?: string; duration?: string; bit_rate?: string; tags?: Record<string, string> };
}

async function probe(filePath: string): Promise<ProbeResult> {
  const raw = await runProcess(
    FFPROBE_PATH,
    ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "-i", `file:${filePath}`],
    { timeoutMs: 60_000 },
  );
  return JSON.parse(raw) as ProbeResult;
}

function toNumber(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRate(rate: string | undefined): number | null {
  if (!rate) return null;
  const [num, den = "1"] = rate.split("/");
  const value = Number(num) / Number(den);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null;
}

function readTag(tags: Record<string, string> | undefined, ...names: string[]): string | null {
  if (!tags) return null;
  for (const name of names) {
    const key = Object.keys(tags).find((candidate) => candidate.toLowerCase() === name);
    const value = key ? tags[key].trim() : "";
    if (value) return value;
  }
  return null;
}

const BIBLIOGRAPHIC_LANGUAGES: Record<string, string> = {
  ger: "de",
  fre: "fr",
  dut: "nl",
  gre: "el",
  chi: "zh",
  cze: "cs",
  per: "fa",
  rum: "ro",
  slo: "sk",
  alb: "sq",
  arm: "hy",
  geo: "ka",
  ice: "is",
  mac: "mk",
  may: "ms",
};

const languageNames = new Intl.DisplayNames(["tr"], { type: "language", fallback: "none" });

function languageName(code: string | null | undefined): string | null {
  if (!code || code === "und") return null;
  try {
    const name = languageNames.of(BIBLIOGRAPHIC_LANGUAGES[code] ?? code);
    return name ? name.charAt(0).toLocaleUpperCase("tr") + name.slice(1) : null;
  } catch {
    return null;
  }
}

function videoRange(stream: ProbeStream): { range: string; type: string } {
  const dovi = stream.side_data_list?.find((data) => data.dv_profile !== undefined);
  const base =
    stream.color_transfer === "smpte2084"
      ? "HDR10"
      : stream.color_transfer === "arib-std-b67"
        ? "HLG"
        : "SDR";
  if (dovi) {
    const layer: Record<number, string> = { 1: "HDR10", 2: "SDR", 4: "HLG", 6: "HDR10" };
    const compatible = layer[dovi.dv_bl_signal_compatibility_id ?? 0];
    return { range: "HDR", type: compatible ? `DOVIWith${compatible}` : "DOVI" };
  }
  return { range: base === "SDR" ? "SDR" : "HDR", type: base };
}

const CHANNEL_NAMES: Record<number, string> = { 1: "Mono", 2: "Stereo", 6: "5.1", 8: "7.1" };

export function buildDisplayTitle(stream: JfMediaStream): string {
  const codec = (stream.Codec ?? "").toUpperCase();
  const flags = [
    stream.IsForced && "Zorunlu",
    stream.IsHearingImpaired && "İşitme engelli",
    stream.IsExternal && "Harici",
  ];
  const parts: (string | false | null | undefined)[] =
    stream.Type === "Video"
      ? [stream.Height ? `${stream.Height}p` : null, codec, stream.VideoRange]
      : stream.Type === "Audio"
        ? [
            languageName(stream.Language),
            stream.Title,
            codec,
            stream.Channels ? (CHANNEL_NAMES[stream.Channels] ?? `${stream.Channels} kanal`) : null,
          ]
        : [languageName(stream.Language) ?? (stream.Title ? null : "Bilinmeyen"), stream.Title, codec, ...flags];
  return [...new Set(parts.filter((part): part is string => Boolean(part)))].join(" · ");
}

function toMediaStream(stream: ProbeStream): JfMediaStream | null {
  const codec = stream.codec_name ?? null;
  const disposition = stream.disposition ?? {};
  const common = {
    Index: stream.index,
    Codec: codec,
    CodecTag: stream.codec_tag_string?.startsWith("[") ? null : (stream.codec_tag_string ?? null),
    Language: readTag(stream.tags, "language"),
    Title: readTag(stream.tags, "title"),
    IsDefault: disposition.default === 1,
    IsForced: disposition.forced === 1,
    IsHearingImpaired: disposition.hearing_impaired === 1,
    IsExternal: false,
    BitRate: toNumber(stream.bit_rate) ?? toNumber(readTag(stream.tags, "bps", "bps-eng") ?? undefined),
  };

  let result: JfMediaStream;
  if (stream.codec_type === "video") {
    if (disposition.attached_pic === 1) return { ...common, Type: "EmbeddedImage" };
    const { range, type } = videoRange(stream);
    const sar = stream.sample_aspect_ratio;
    const dovi = stream.side_data_list?.find((data) => data.dv_profile !== undefined);
    result = {
      ...common,
      Type: "Video",
      Width: stream.width ?? null,
      Height: stream.height ?? null,
      AspectRatio: stream.display_aspect_ratio ?? null,
      IsAnamorphic: Boolean(sar && sar !== "1:1" && sar !== "0:1"),
      IsInterlaced: Boolean(
        stream.field_order && !["progressive", "unknown"].includes(stream.field_order),
      ),
      IsAVC: codec === "h264",
      Profile: stream.profile ?? null,
      Level: stream.level ?? null,
      PixelFormat: stream.pix_fmt ?? null,
      BitDepth:
        toNumber(stream.bits_per_raw_sample) ?? (/10(?:le|be)$/.test(stream.pix_fmt ?? "") ? 10 : 8),
      AverageFrameRate: parseRate(stream.avg_frame_rate),
      RealFrameRate: parseRate(stream.r_frame_rate),
      ColorRange: stream.color_range ?? null,
      ColorSpace: stream.color_space ?? null,
      ColorTransfer: stream.color_transfer ?? null,
      ColorPrimaries: stream.color_primaries ?? null,
      VideoRange: range,
      VideoRangeType: type,
      DvProfile: dovi?.dv_profile ?? null,
      DvLevel: dovi?.dv_level ?? null,
      Rotation: stream.side_data_list?.find((data) => data.rotation !== undefined)?.rotation ?? null,
    };
  } else if (stream.codec_type === "audio") {
    result = {
      ...common,
      Type: "Audio",
      Profile: stream.profile ?? null,
      Channels: stream.channels ?? null,
      ChannelLayout: stream.channel_layout ?? null,
      SampleRate: toNumber(stream.sample_rate),
    };
  } else if (stream.codec_type === "subtitle") {
    const isText = TEXT_SUBTITLE_CODECS.has(codec ?? "");
    result = {
      ...common,
      Type: "Subtitle",
      IsTextSubtitleStream: isText,
      SupportsExternalStream: isText,
      DeliveryMethod: isText ? "External" : "Encode",
    };
  } else {
    return null;
  }
  result.DisplayTitle = buildDisplayTitle(result);
  return result;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  tr: "tr", tur: "tr", turkish: "tr", turkce: "tr", trk: "tr",
  en: "en", eng: "en", english: "en", ingilizce: "en",
  de: "de", ger: "de", deu: "de", german: "de", almanca: "de",
  fr: "fr", fre: "fr", fra: "fr", french: "fr",
  es: "es", spa: "es", spanish: "es",
  it: "it", ita: "it", italian: "it",
  ru: "ru", rus: "ru", russian: "ru",
  ar: "ar", ara: "ar", arabic: "ar",
  ja: "ja", jpn: "ja", japanese: "ja",
  pt: "pt", por: "pt", portuguese: "pt",
  nl: "nl", dut: "nl", nld: "nl", dutch: "nl",
};

export function normalizeLanguage(code: string | null | undefined): string | null {
  const clean = code?.trim().toLowerCase().split("-")[0];
  if (!clean || clean === "und") return null;
  return LANGUAGE_ALIASES[clean] ?? clean;
}

async function readSubtitleLanguage(file: string): Promise<string | null> {
  try {
    if ((await fs.stat(file)).size > MAX_SUBTITLE_BYTES) return null;
    return detectSubtitleLanguage(decodeSubtitle(await fs.readFile(file)));
  } catch {
    return null;
  }
}

async function sidecarSubtitles(
  file: Pick<FoundFile, "dir" | "base">,
  listings: WalkResult["listings"],
): Promise<JfMediaStream[]> {
  const isSubtitle = (name: string) => SUBTITLE_EXTENSIONS.has(path.extname(name).toLowerCase());
  const siblings = listings.get(file.dir) ?? [];
  const isOnlyVideo =
    siblings.filter((name) => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase())).length === 1;

  const candidates: { dir: string; name: string; suffix: string }[] = [];
  const collect = (dir: string, names: string[], ownsAll: boolean) => {
    for (const name of names) {
      if (name.startsWith(".") || !isSubtitle(name)) continue;
      const stem = path.basename(name, path.extname(name));
      const matches =
        stem.toLowerCase().startsWith(file.base.toLowerCase()) &&
        /^(?:$|[.\s_-])/.test(stem.slice(file.base.length));
      if (matches) candidates.push({ dir, name, suffix: stem.slice(file.base.length) });
      else if (ownsAll) candidates.push({ dir, name, suffix: stem });
    }
  };

  collect(file.dir, siblings, isOnlyVideo);
  for (const name of siblings) {
    if (!SUBTITLE_DIRS.has(name.toLowerCase())) continue;
    const dir = path.join(file.dir, name);
    collect(dir, listings.get(dir) ?? [], isOnlyVideo);
    const own = path.join(dir, file.base);
    collect(own, listings.get(own) ?? [], true);
  }

  const streams = candidates.map(async ({ dir, name, suffix }) => {
    const tokens = normalizeText(suffix).split(" ").reverse();
    const language =
      tokens.map((token) => LANGUAGE_ALIASES[token]).find(Boolean) ??
      (await readSubtitleLanguage(path.join(dir, name)));
    const codec = path.extname(name).slice(1).toLowerCase();
    const stream: JfMediaStream = {
      Type: "Subtitle",
      Index: -1,
      Codec: codec === "vtt" ? "webvtt" : codec === "srt" ? "subrip" : codec,
      Language: language,
      Title: language && /^\d{1,2}$/.test(tokens[0] ?? "") ? tokens[0] : null,
      IsDefault: tokens.includes("default"),
      IsForced: tokens.includes("forced"),
      IsHearingImpaired: tokens.includes("sdh") || tokens.includes("cc"),
      IsExternal: true,
      IsTextSubtitleStream: true,
      SupportsExternalStream: true,
      DeliveryMethod: "External",
      Path: path.join(dir, name),
    };
    stream.DisplayTitle = buildDisplayTitle(stream);
    return stream;
  });
  return Promise.all(streams);
}

function detectContainer(file: FoundFile, probed: ProbeResult): string {
  const extension = file.ext.slice(1);
  const formats = probed.format?.format_name?.split(",") ?? [];
  if (formats.includes("mpegts")) return "ts";
  if (formats.includes("matroska")) return extension === "webm" ? "webm" : "mkv";
  if (formats.includes("avi")) return "avi";
  if (formats.includes("mp4")) return /^(?:mp4|m4v|mov|m4a|m4b)$/.test(extension) ? extension : "mp4";
  return extension;
}

function buildMediaSource(
  id: string,
  file: FoundFile,
  probed: ProbeResult,
  subtitles: JfMediaStream[],
): JfMediaSource {
  const streams = (probed.streams ?? [])
    .map(toMediaStream)
    .filter((stream): stream is JfMediaStream => stream !== null);
  const bitrate = toNumber(probed.format?.bit_rate);
  const video = streams.find((stream) => stream.Type === "Video");
  if (video && !video.BitRate && bitrate) {
    const audio = streams.reduce((sum, s) => sum + (s.Type === "Audio" ? (s.BitRate ?? 0) : 0), 0);
    video.BitRate = Math.max(bitrate - audio, Math.round(bitrate / 2));
  }
  const audioStreams = streams.filter((stream) => stream.Type === "Audio");
  const source: JfMediaSource = {
    Id: id,
    Protocol: "File",
    Type: "Default",
    Name: file.base,
    Container: detectContainer(file, probed),
    Size: file.size,
    ETag: fileTag(file),
    Bitrate: bitrate,
    RunTimeTicks: Math.round((toNumber(probed.format?.duration) ?? 0) * TICKS_PER_SECOND),
    IsRemote: false,
    MediaStreams: streams,
    DefaultAudioStreamIndex:
      (audioStreams.find((stream) => stream.IsDefault) ?? audioStreams[0])?.Index ?? null,
  };
  applySidecars(source, subtitles);
  return source;
}

function applySidecars(source: JfMediaSource, subtitles: JfMediaStream[]): boolean {
  const internal = (source.MediaStreams ?? []).filter((stream) => !stream.IsExternal);
  let index = internal.reduce((max, stream) => Math.max(max, stream.Index), -1);
  const next = [
    ...internal,
    ...subtitles.map((stream) => {
      index += 1;
      return { ...stream, Index: index };
    }),
  ];
  const changed = JSON.stringify(next) !== JSON.stringify(source.MediaStreams);
  source.MediaStreams = next;
  return changed;
}

export async function refreshSidecars(itemId: string): Promise<void> {
  const row = getItemRow(itemId);
  if (!row?.file_path) return;
  const dir = path.dirname(row.file_path);
  const base = path.basename(row.file_path, path.extname(row.file_path));
  const listings: WalkResult["listings"] = new Map();
  const list = async (target: string) => {
    const names: string[] = await fs.readdir(target).catch(() => []);
    names.sort((a, b) => a.localeCompare(b, "tr", { numeric: true }));
    listings.set(target, names);
    return names;
  };
  for (const name of await list(dir)) {
    if (!SUBTITLE_DIRS.has(name.toLowerCase())) continue;
    await list(path.join(dir, name));
    await list(path.join(dir, name, base));
  }
  const subtitles = await sidecarSubtitles({ dir, base }, listings);
  const current = getItemRow(itemId);
  const [source] = parseJson<JfMediaSource[]>(current?.media_sources_json, []);
  if (current && source && applySidecars(source, subtitles)) {
    updateItem(current, { media_sources_json: JSON.stringify([source]) });
  }
}

export const PROBE_VERSION = 2;

function fileTag(file: FoundFile): string {
  return `${PROBE_VERSION}-${file.size.toString(16)}-${file.mtimeMs.toString(16)}`;
}

function findImage(
  listings: WalkResult["listings"],
  dir: string,
  names: readonly string[],
): string | null {
  const entries = listings.get(dir);
  if (!entries) return null;
  for (const name of names) {
    const match = entries.find((entry) => {
      const lower = entry.toLowerCase();
      return IMAGE_EXTENSIONS.some((ext) => lower === `${name.toLowerCase()}${ext}`);
    });
    if (match) return path.join(dir, match);
  }
  return null;
}

const POSTER_NAMES = ["poster", "folder", "cover", "movie"] as const;
const BACKDROP_NAMES = ["backdrop", "fanart", "background", "art"] as const;

function isGeneratedFrame(imagePath: string | null): boolean {
  return !imagePath || imagePath.endsWith(FRAME_SUFFIX);
}

async function exists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false,
  );
}

async function renderImage(target: string, buildArgs: (output: string) => string[]): Promise<string | null> {
  if (await exists(target)) return target;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await runProcess(FFMPEG_PATH, buildArgs(temporary), { timeoutMs: 60_000 });
    if ((await fs.stat(temporary)).size === 0) return null;
    await fs.rename(temporary, target);
    return target;
  } catch {
    return null;
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function extractFrame(id: string, filePath: string, runtimeTicks: number): Promise<string | null> {
  const seconds = runtimeTicks / TICKS_PER_SECOND;
  const position = Math.min(seconds * 0.15, 600).toFixed(2);
  return renderImage(getCacheDir("images", `${id}${FRAME_SUFFIX}`), (output) => [
    "-nostdin", "-v", "error", "-y",
    "-ss", position,
    "-i", `file:${filePath}`,
    "-map", "0:V:0", "-frames:v", "1",
    "-vf", "scale='min(1280,iw*sar)':-2,setsar=1",
    "-q:v", "3", "-f", "mjpeg", output,
  ]);
}

function extractCover(id: string, filePath: string): Promise<string | null> {
  return renderImage(getCacheDir("images", `${id}-cover.jpg`), (output) => [
    "-nostdin", "-v", "error", "-y",
    "-i", `file:${filePath}`,
    "-map", "0:v:0", "-frames:v", "1",
    "-vf", "scale='min(1000,iw)':-1",
    "-q:v", "3", "-f", "mjpeg", output,
  ]);
}

interface TmdbPerson {
  id: number;
  name: string;
  character?: string;
  job?: string;
  profile_path?: string | null;
}

interface TmdbDetails {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  poster_path?: string | null;
  backdrop_path?: string | null;
  genres?: { name: string }[];
  credits?: { cast?: TmdbPerson[]; crew?: TmdbPerson[] };
  created_by?: TmdbPerson[];
  release_dates?: {
    results?: { iso_3166_1: string; release_dates: { certification: string }[] }[];
  };
  content_ratings?: { results?: { iso_3166_1: string; rating: string }[] };
}

interface TmdbSeason {
  overview?: string;
  poster_path?: string | null;
  air_date?: string | null;
  episodes?: {
    episode_number: number;
    name?: string;
    overview?: string;
    still_path?: string | null;
    air_date?: string | null;
    vote_average?: number;
  }[];
}

export type StoredPerson = JfPerson & { ProfilePath?: string | null };

const TMDB_IMAGE_PATH_RE = /^\/[\w-]+\.(?:jpg|jpeg|png)$/i;

export async function cacheTmdbImage(
  imagePath: string | null | undefined,
  size: "w185" | "w500" | "w780" | "w1280",
): Promise<string | null> {
  if (!imagePath) return null;
  if (imagePath.startsWith("https://")) {
    return cacheRemoteImage(imagePath, "people");
  }
  if (!TMDB_IMAGE_PATH_RE.test(imagePath)) return null;
  const target = getCacheDir("images", "tmdb", `${size}-${imagePath.slice(1)}`);
  if (await exists(target)) return target;
  try {
    const response = await fetch(`https://image.tmdb.org/t/p/${size}${imagePath}`, {
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    if (!response.ok) return null;
    const data = Buffer.from(await response.arrayBuffer());
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, data);
    await fs.rename(temporary, target);
    return target;
  } catch {
    return null;
  }
}

class TmdbClient {
  private disabled = false;

  constructor(private readonly key: string) {}

  static fromSettings(): TmdbClient | null {
    const key = getSecretSetting("tmdb_api_key").trim();
    return key ? new TmdbClient(key) : null;
  }

  private async get<T>(resource: string, params: Record<string, string> = {}): Promise<T | null> {
    if (this.disabled) return null;
    const url = new URL(`https://api.themoviedb.org/3/${resource}`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    if (!url.searchParams.has("language")) url.searchParams.set("language", "tr-TR");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.key.startsWith("ey")) headers.Authorization = `Bearer ${this.key}`;
    else url.searchParams.set("api_key", this.key);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, {
          headers,
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) return (await response.json()) as T;
        if (response.status === 401) {
          this.disabled = true;
          reportError("TMDB anahtarı geçersiz; bu taramada çevrimiçi bilgi alınmayacak.");
          return null;
        }
        if (response.status !== 429 && response.status < 500) return null;
      } catch {
        // Timeout or no connection: retried below. The URL holds the key, so
        // the error itself is not logged.
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
    this.disabled = true;
    reportError("TMDB'ye ulaşılamadı; bu taramada çevrimiçi bilgi alınmayacak.");
    return null;
  }

  async find(kind: "movie" | "tv", title: string, year: number | null): Promise<TmdbDetails | null> {
    const yearParam = kind === "movie" ? "year" : "first_air_date_year";
    const search = async (withYear: boolean) =>
      (
        await this.get<{ results?: TmdbDetails[] }>(`search/${kind}`, {
          query: title,
          ...(withYear && year ? { [yearParam]: String(year) } : {}),
        })
      )?.results ?? [];

    let results = await search(true);
    if (!results.length && year) {
      results = (await search(false)).filter((result) => {
        const found = Number((result.release_date ?? result.first_air_date ?? "").slice(0, 4));
        return found && Math.abs(found - year) <= 1;
      });
    }
    const wanted = normalizeText(title);
    const exact = results.find((result) =>
      [result.title, result.name, result.original_title, result.original_name].some(
        (name) => name && normalizeText(name) === wanted,
      ),
    );
    const match = exact ?? results[0];
    if (!match) return null;

    const details = await this.get<TmdbDetails>(`${kind}/${match.id}`, {
      append_to_response: kind === "movie" ? "credits,release_dates" : "credits,content_ratings",
    });
    if (details && !details.overview) {
      const english = await this.get<TmdbDetails>(`${kind}/${match.id}`, { language: "en-US" });
      details.overview = english?.overview;
    }
    return details;
  }

  season(showId: number, season: number): Promise<TmdbSeason | null> {
    return this.get<TmdbSeason>(`tv/${showId}/season/${season}`);
  }
}

function tmdbPeople(details: TmdbDetails): StoredPerson[] {
  const toPerson = (person: TmdbPerson, type: string, role?: string): StoredPerson => ({
    Id: stableId("person", person.id),
    Name: person.name,
    Type: type,
    Role: role || null,
    ProfilePath: person.profile_path ?? null,
  });
  const crew = details.credits?.crew ?? [];
  const writers = new Set(["Writer", "Screenplay", "Story"]);
  return [
    ...(details.credits?.cast ?? []).slice(0, MAX_CAST).map((p) => toPerson(p, "Actor", p.character)),
    ...crew.filter((p) => p.job === "Director").map((p) => toPerson(p, "Director")),
    ...[...(details.created_by ?? []), ...crew.filter((p) => writers.has(p.job ?? ""))].map((p) =>
      toPerson(p, "Writer"),
    ),
  ];
}

function tmdbCertification(details: TmdbDetails): string | null {
  for (const country of ["TR", "US"]) {
    const movie = details.release_dates?.results
      ?.find((entry) => entry.iso_3166_1 === country)
      ?.release_dates.find((entry) => entry.certification)?.certification;
    const show = details.content_ratings?.results?.find(
      (entry) => entry.iso_3166_1 === country,
    )?.rating;
    if (movie || show) return movie || show || null;
  }
  return null;
}

type ItemFields = Partial<Omit<MediaItemRow, "id" | "library_id" | "created_at" | "updated_at">>;

const ITEM_COLUMNS = [
  "parent_id", "series_id", "season_id", "type", "title", "original_title", "overview", "year",
  "premiere_date", "index_number", "parent_index_number", "runtime_ticks", "genres_json",
  "people_json", "community_rating", "official_rating", "file_path", "container", "poster_path",
  "backdrop_path", "media_sources_json",
] as const satisfies readonly (keyof ItemFields)[];

export function getItemRow(id: string): MediaItemRow | null {
  const row = getDb().prepare("SELECT * FROM media_items WHERE id = ?").get(id);
  return (row as unknown as MediaItemRow | undefined) ?? null;
}

function updateItem(current: MediaItemRow, fields: ItemFields): boolean {
  const changed = ITEM_COLUMNS.filter(
    (column) => fields[column] !== undefined && fields[column] !== current[column],
  );
  if (!changed.length) return false;
  getDb()
    .prepare(
      `UPDATE media_items SET ${changed.map((column) => `${column} = ?`).join(", ")}, updated_at = ? WHERE id = ?`,
    )
    .run(...changed.map((column) => fields[column] ?? null), new Date().toISOString(), current.id);
  return true;
}

function insertItem(
  id: string,
  libraryId: string,
  fields: ItemFields & { type: string; title: string },
  createdAtMs: number,
): void {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO media_items (id, library_id, ${ITEM_COLUMNS.join(", ")}, created_at, updated_at)
       VALUES (?, ?, ${ITEM_COLUMNS.map(() => "?").join(", ")}, ?, ?)`,
    )
    .run(
      id,
      libraryId,
      ...ITEM_COLUMNS.map((column) => fields[column] ?? (column === "runtime_ticks" ? 0 : null)),
      new Date(Math.min(createdAtMs, now)).toISOString(),
      new Date(now).toISOString(),
    );
}

interface ScanContext {
  library: LibraryRow;
  listings: WalkResult["listings"];
  tmdb: TmdbClient | null;
  seen: Set<string>;
  folders: Map<string, Promise<void>>;
  shows: Map<string, Promise<TmdbDetails | null>>;
  seasons: Map<string, Promise<TmdbSeason | null>>;
  freeShows: Map<string, Promise<OnlineMetadata | null>>;
}

function memo<T>(cache: Map<string, Promise<T>>, key: string, create: () => Promise<T>): Promise<T> {
  let pending = cache.get(key);
  if (!pending) {
    pending = create();
    cache.set(key, pending);
  }
  return pending;
}

interface Technical {
  fields: ItemFields;
  probed: ProbeResult | null;
}

async function readTechnical(
  ctx: ScanContext,
  id: string,
  file: FoundFile,
  current: MediaItemRow | null,
): Promise<Technical> {
  const subtitles = file.kind === "video" ? await sidecarSubtitles(file, ctx.listings) : [];
  const [known] = parseJson<JfMediaSource[]>(current?.media_sources_json, []);
  if (known && known.ETag === fileTag(file)) {
    const changed = applySidecars(known, subtitles);
    return { probed: null, fields: changed ? { media_sources_json: JSON.stringify([known]) } : {} };
  }

  const probed = await probe(file.path);
  if (!probed.streams?.some((stream) => stream.codec_type === file.kind)) {
    throw new Error("oynatılabilir bir akış bulunamadı");
  }
  const source = buildMediaSource(id, file, probed, subtitles);
  return {
    probed,
    fields: {
      runtime_ticks: source.RunTimeTicks ?? 0,
      container: source.Container ?? null,
      media_sources_json: JSON.stringify([source]),
    },
  };
}

function mergeArtwork(
  current: MediaItemRow | null,
  local: { poster: string | null; backdrop: string | null },
): { poster: string | null; backdrop: string | null } {
  return {
    poster: local.poster ?? current?.poster_path ?? null,
    backdrop: local.backdrop ?? current?.backdrop_path ?? null,
  };
}

function save(
  ctx: ScanContext,
  id: string,
  current: MediaItemRow | null,
  fields: ItemFields & { type: string; title: string },
  createdAtMs: number,
): void {
  const { status } = scannerState();
  if (!current) {
    insertItem(id, ctx.library.id, fields, createdAtMs);
    status.added += 1;
  } else if (updateItem(current, fields)) {
    status.updated += 1;
  }
  ctx.seen.add(id);
}

function describe(details: TmdbDetails | null, current: MediaItemRow | null): ItemFields {
  if (!details) return {};
  const date = details.release_date || details.first_air_date || null;
  return {
    title: details.title ?? details.name,
    original_title: details.original_title ?? details.original_name ?? null,
    overview: current?.overview ?? details.overview ?? null,
    ...(date ? { year: Number(date.slice(0, 4)), premiere_date: date } : {}),
    genres_json: JSON.stringify((details.genres ?? []).map((genre) => genre.name)),
    people_json: JSON.stringify(tmdbPeople(details)),
    community_rating: details.vote_average || null,
    official_rating: tmdbCertification(details),
  };
}

function describeFree(meta: OnlineMetadata | null, current: MediaItemRow | null): ItemFields {
  if (!meta) return {};
  return {
    ...(meta.title ? { title: meta.title } : {}),
    original_title: current?.original_title ?? meta.originalTitle ?? null,
    overview: current?.overview ?? meta.overview ?? null,
    ...(meta.year ? { year: meta.year } : {}),
    ...(meta.premiereDate ? { premiere_date: meta.premiereDate } : {}),
    ...(meta.genres.length ? { genres_json: JSON.stringify(meta.genres) } : {}),
    ...(meta.people.length ? { people_json: JSON.stringify(meta.people) } : {}),
    ...(meta.rating ? { community_rating: meta.rating } : {}),
    ...(meta.officialRating ? { official_rating: meta.officialRating } : {}),
  };
}

function needsMetadata(current: MediaItemRow | null): boolean {
  if (!current) return true;
  const hasPeople = Boolean(current.people_json && current.people_json !== "[]");
  return !current.overview && !hasPeople;
}

async function scanMovie(ctx: ScanContext, file: FoundFile): Promise<void> {
  const id = stableId(ctx.library.id, "movie", file.path);
  const current = getItemRow(id);
  const technical = await readTechnical(ctx, id, file, current);

  const videosInFolder = (ctx.listings.get(file.dir) ?? []).filter((name) =>
    VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()),
  ).length;
  const ownsFolder = file.dir !== file.root && videosInFolder === 1;
  let parsed = parseTitle(file.base);
  if (ownsFolder) {
    const folder = parseTitle(path.basename(file.dir));
    if (folder.year || !parsed.year) parsed = folder;
  }

  const own = [`${file.base}-poster`, file.base];
  const art = mergeArtwork(current, {
    poster: findImage(ctx.listings, file.dir, ownsFolder ? [...own, ...POSTER_NAMES] : own),
    backdrop: findImage(ctx.listings, file.dir, [
      `${file.base}-fanart`,
      `${file.base}-backdrop`,
      ...(ownsFolder ? BACKDROP_NAMES : []),
    ]),
  });

  const wantsOnline = needsMetadata(current) || isGeneratedFrame(art.poster);
  const details =
    ctx.tmdb && wantsOnline ? await ctx.tmdb.find("movie", parsed.title, parsed.year) : null;
  const free =
    !details && wantsOnline ? await fetchFreeMovieMetadata(parsed.title, parsed.year) : null;

  if (details) {
    if (isGeneratedFrame(art.poster)) {
      art.poster = (await cacheTmdbImage(details.poster_path, "w500")) ?? art.poster;
    }
    if (isGeneratedFrame(art.backdrop)) {
      art.backdrop = (await cacheTmdbImage(details.backdrop_path, "w1280")) ?? art.backdrop;
    }
  } else if (free) {
    if (isGeneratedFrame(art.poster) && free.posterUrl) {
      art.poster = (await cacheRemoteImage(free.posterUrl, "movies")) ?? art.poster;
    }
    if (isGeneratedFrame(art.backdrop) && free.backdropUrl) {
      art.backdrop = (await cacheRemoteImage(free.backdropUrl, "movies")) ?? art.backdrop;
    }
  }

  if (!art.poster || !art.backdrop) {
    const runtime = technical.fields.runtime_ticks ?? current?.runtime_ticks ?? 0;
    const frame = await extractFrame(id, file.path, runtime);
    art.poster ??= frame;
    art.backdrop ??= frame;
  }

  save(
    ctx,
    id,
    current,
    {
      ...(current ? {} : { year: parsed.year }),
      ...(details ? describe(details, current) : describeFree(free, current)),
      ...technical.fields,
      type: "Movie",
      title: details?.title ?? free?.title ?? current?.title ?? parsed.title,
      file_path: file.path,
      poster_path: art.poster,
      backdrop_path: art.backdrop,
    },
    file.mtimeMs,
  );
}

interface EpisodePlacement extends ParsedEpisode {
  show: ParsedTitle;
  showDir: string | null;
  seasonDir: string | null;
}

export function placeEpisode(file: Pick<FoundFile, "root" | "dir" | "base">): EpisodePlacement {
  const parsed = parseEpisode(file.base);
  const relative = path.relative(file.root, file.dir);
  const folders = relative ? relative.split(path.sep) : [];

  let seasonAt = -1;
  let season: number | null = null;
  for (let i = folders.length - 1; i >= 0 && season === null; i -= 1) {
    season = parseSeasonFolder(folders[i]);
    if (season !== null) seasonAt = i;
  }
  const seasonDir = seasonAt >= 0 ? path.join(file.root, ...folders.slice(0, seasonAt + 1)) : null;
  const showAt = seasonAt >= 0 ? seasonAt - 1 : 0;
  const showFolder = folders[showAt];
  const showDir = showFolder ? path.join(file.root, ...folders.slice(0, showAt + 1)) : null;

  let show: ParsedTitle;
  if (showFolder) {
    show = parseTitle(showFolder.replace(/[\s._-]+s\d{1,3}(?:e\d+)?(?=$|[\s._-]).*$/i, ""));
  } else {
    show = { title: parsed.showName || parseTitle(file.base).title, year: null };
  }
  return {
    ...parsed,
    season: parsed.season ?? season ?? 1,
    show,
    showDir,
    seasonDir,
  };
}

async function scanEpisode(ctx: ScanContext, file: FoundFile): Promise<void> {
  const placement = placeEpisode(file);
  const { show, showDir, seasonDir, episode } = placement;
  const seasonNumber = placement.season ?? 1;
  const libraryId = ctx.library.id;
  const seriesId = stableId(libraryId, "series", normalizeText(show.title), show.year ?? "");
  const seasonId = stableId(seriesId, "season", seasonNumber);
  const id = stableId(libraryId, "episode", file.path);

  const current = getItemRow(id);
  const technical = await readTechnical(ctx, id, file, current);
  const runtime = technical.fields.runtime_ticks ?? current?.runtime_ticks ?? 0;

  const seriesRow = getItemRow(seriesId);
  const needsShow = needsMetadata(seriesRow) || isGeneratedFrame(seriesRow?.poster_path ?? null);
  const isUnnamed = !current || !current.overview;
  const loadShow = () =>
    memo(ctx.shows, seriesId, async () =>
      ctx.tmdb ? ctx.tmdb.find("tv", show.title, show.year) : null,
    );
  const details = ctx.tmdb && (needsShow || isUnnamed) ? await loadShow() : null;
  const seasonDetails =
    ctx.tmdb && details
      ? await memo(ctx.seasons, seasonId, async () => ctx.tmdb?.season(details.id, seasonNumber) ?? null)
      : null;
  const online = seasonDetails?.episodes?.find((entry) => entry.episode_number === episode);

  const freeShow =
    !details && (needsShow || isUnnamed)
      ? await memo(ctx.freeShows, seriesId, async () => fetchFreeShowMetadata(show.title, show.year))
      : null;
  const freeEp = freeShow?.episodes?.find(
    (entry) => entry.seasonNumber === seasonNumber && entry.episodeNumber === episode,
  );

  const art = mergeArtwork(current, {
    poster: findImage(ctx.listings, file.dir, [`${file.base}-thumb`, file.base]),
    backdrop: null,
  });
  if (isGeneratedFrame(art.poster) && online?.still_path) {
    art.poster = (await cacheTmdbImage(online.still_path, "w780")) ?? art.poster;
  } else if (isGeneratedFrame(art.poster) && freeEp?.stillUrl) {
    art.poster = (await cacheRemoteImage(freeEp.stillUrl, "episodes")) ?? art.poster;
  }
  art.poster ??= await extractFrame(id, file.path, runtime);

  await memo(ctx.folders, seriesId, async () => {
    const row = getItemRow(seriesId);
    const seriesArt = mergeArtwork(row, {
      poster: showDir ? findImage(ctx.listings, showDir, POSTER_NAMES) : null,
      backdrop: showDir ? findImage(ctx.listings, showDir, BACKDROP_NAMES) : null,
    });
    if (details && isGeneratedFrame(seriesArt.poster)) {
      seriesArt.poster = (await cacheTmdbImage(details.poster_path, "w500")) ?? seriesArt.poster;
    } else if (freeShow && isGeneratedFrame(seriesArt.poster) && freeShow.posterUrl) {
      seriesArt.poster = (await cacheRemoteImage(freeShow.posterUrl, "shows")) ?? seriesArt.poster;
    }
    if (details && isGeneratedFrame(seriesArt.backdrop)) {
      seriesArt.backdrop = (await cacheTmdbImage(details.backdrop_path, "w1280")) ?? seriesArt.backdrop;
    } else if (freeShow && isGeneratedFrame(seriesArt.backdrop) && freeShow.backdropUrl) {
      seriesArt.backdrop = (await cacheRemoteImage(freeShow.backdropUrl, "shows")) ?? seriesArt.backdrop;
    }
    save(
      ctx,
      seriesId,
      row,
      {
        ...(row ? {} : { year: show.year }),
        ...(needsMetadata(row)
          ? details
            ? describe(details, row)
            : describeFree(freeShow, row)
          : {}),
        type: "Series",
        title:
          (needsMetadata(row) ? (details?.name ?? freeShow?.title) : null) ??
          row?.title ??
          show.title,
        poster_path: seriesArt.poster ?? art.poster,
        backdrop_path: seriesArt.backdrop ?? art.poster,
      },
      file.mtimeMs,
    );
  });

  await memo(ctx.folders, seasonId, async () => {
    const row = getItemRow(seasonId);
    const code = String(seasonNumber).padStart(2, "0");
    const poster =
      (showDir ? findImage(ctx.listings, showDir, [`season${code}-poster`, `season${code}`]) : null) ??
      (seasonDir ? findImage(ctx.listings, seasonDir, POSTER_NAMES) : null) ??
      row?.poster_path ??
      (await cacheTmdbImage(seasonDetails?.poster_path, "w500")) ??
      (freeShow?.posterUrl ? await cacheRemoteImage(freeShow.posterUrl, "shows") : null);
    save(
      ctx,
      seasonId,
      row,
      {
        type: "Season",
        title: row?.title ?? (seasonNumber === 0 ? "Özel Bölümler" : `${seasonNumber}. Sezon`),
        overview: row?.overview ?? (seasonDetails?.overview || null),
        premiere_date: row?.premiere_date ?? seasonDetails?.air_date ?? null,
        parent_id: seriesId,
        series_id: seriesId,
        index_number: seasonNumber,
        poster_path: poster,
      },
      file.mtimeMs,
    );
  });

  const fallbackTitle =
    placement.title ?? (episode !== null ? `${episode}. Bölüm` : parseTitle(file.base).title);
  save(
    ctx,
    id,
    current,
    {
      ...technical.fields,
      type: "Episode",
      title: (isUnnamed ? (online?.name ?? freeEp?.title) : null) ?? current?.title ?? fallbackTitle,
      overview: current?.overview ?? (online?.overview || freeEp?.overview || null),
      premiere_date: current?.premiere_date ?? online?.air_date ?? freeEp?.premiereDate ?? null,
      community_rating: current?.community_rating ?? (online?.vote_average || freeEp?.rating || null),
      parent_id: seasonId,
      series_id: seriesId,
      season_id: seasonId,
      index_number: episode,
      parent_index_number: seasonNumber,
      file_path: file.path,
      poster_path: art.poster,
    },
    file.mtimeMs,
  );
}

async function scanTrack(ctx: ScanContext, file: FoundFile): Promise<void> {
  const libraryId = ctx.library.id;
  const id = stableId(libraryId, "audio", file.path);
  const current = getItemRow(id);
  const technical = await readTechnical(ctx, id, file, current);

  if (!technical.probed && current?.parent_id) {
    const album = getItemRow(current.parent_id);
    const artist = album?.parent_id ? getItemRow(album.parent_id) : null;
    if (album && artist) {
      for (const itemId of [id, album.id, artist.id]) ctx.seen.add(itemId);
      const cover = findImage(ctx.listings, file.dir, ["cover", "folder", "front", "album"]);
      if (cover && cover !== album.poster_path) updateItem(album, { poster_path: cover });
      return;
    }
  }

  const probed = technical.probed ?? (await probe(file.path));
  const tags = {
    ...probed.streams?.find((stream) => stream.codec_type === "audio")?.tags,
    ...probed.format?.tags,
  };
  const folders = path.relative(file.root, file.dir).split(path.sep).filter(Boolean);
  const discFolder = /^(?:cd|disc|disk)\s*(\d+)$/i.exec(folders.at(-1) ?? "");
  if (discFolder) folders.pop();

  const trackArtist = readTag(tags, "artist");
  const artistName =
    readTag(tags, "album_artist", "albumartist", "album artist") ??
    (folders.length > 1 ? folders[0] : null) ??
    trackArtist ??
    folders[0] ??
    "Bilinmeyen Sanatçı";
  const albumFolder = folders.at(-1);
  const albumName =
    readTag(tags, "album") ?? (albumFolder ? parseTitle(albumFolder).title : "Bilinmeyen Albüm");
  const year =
    Number(/\d{4}/.exec(readTag(tags, "date", "year", "originaldate") ?? "")?.[0]) ||
    (albumFolder ? parseTitle(albumFolder).year : null) ||
    null;
  const numbered = /^(?:(\d)-)?(\d{1,3})(?:[\s._-]+(.+))?$/.exec(file.base);
  const trackNumber = parseInt(readTag(tags, "track") ?? numbered?.[2] ?? "", 10) || null;
  const discNumber =
    parseInt(readTag(tags, "disc", "discnumber") ?? numbered?.[1] ?? discFolder?.[1] ?? "", 10) || 1;
  const genres = (readTag(tags, "genre") ?? "")
    .split(/[;/,]/)
    .map((genre) => genre.trim())
    .filter(Boolean);

  const artistId = stableId(libraryId, "artist", normalizeText(artistName) || artistName);
  const albumId = stableId(artistId, "album", normalizeText(albumName) || albumName);
  const albumDir = discFolder ? path.dirname(file.dir) : file.dir;

  await memo(ctx.folders, artistId, async () => {
    const row = getItemRow(artistId);
    const artistDir = folders.length > 1 ? path.join(file.root, folders[0]) : null;
    save(
      ctx,
      artistId,
      row,
      {
        type: "MusicArtist",
        title: row?.title ?? artistName,
        poster_path:
          (artistDir ? findImage(ctx.listings, artistDir, ["artist", "folder", "poster"]) : null) ??
          row?.poster_path ??
          null,
      },
      file.mtimeMs,
    );
  });

  await memo(ctx.folders, albumId, async () => {
    const row = getItemRow(albumId);
    const covers = ["cover", "folder", "front", "album", "poster"];
    save(
      ctx,
      albumId,
      row,
      {
        type: "MusicAlbum",
        title: row?.title ?? albumName,
        parent_id: artistId,
        year: row?.year ?? year,
        genres_json: row?.genres_json ?? JSON.stringify(genres),
        poster_path:
          findImage(ctx.listings, albumDir, covers) ??
          findImage(ctx.listings, file.dir, covers) ??
          row?.poster_path ??
          (await extractCover(albumId, file.path)),
      },
      file.mtimeMs,
    );
  });

  const performer = trackArtist ?? artistName;
  save(
    ctx,
    id,
    current,
    {
      ...technical.fields,
      type: "Audio",
      title: readTag(tags, "title") ?? numbered?.[3]?.trim() ?? file.base,
      parent_id: albumId,
      year,
      index_number: trackNumber,
      parent_index_number: discNumber,
      genres_json: JSON.stringify(genres),
      people_json: JSON.stringify([
        {
          Id: stableId(libraryId, "artist", normalizeText(performer) || performer),
          Name: performer,
          Type: "Artist",
        },
      ] satisfies StoredPerson[]),
      file_path: file.path,
    },
    file.mtimeMs,
  );
}

function isInside(filePath: string, dir: string): boolean {
  return filePath === dir || filePath.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

function removeMissing(library: LibraryRow, seen: Set<string>, keepBelow: string[]): number {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, file_path FROM media_items WHERE library_id = ? AND file_path IS NOT NULL AND source_kind IS NULL")
    .all(library.id) as unknown as Pick<MediaItemRow, "id" | "file_path">[];
  const remove = db.prepare("DELETE FROM media_items WHERE id = ?");
  let removed = 0;
  for (const { id, file_path } of rows) {
    if (seen.has(id) || !file_path || keepBelow.some((dir) => isInside(file_path, dir))) continue;
    remove.run(id);
    removed += 1;
  }
  for (const type of ["Season", "Series", "MusicAlbum", "MusicArtist"]) {
    const column = type === "Series" ? "series_id" : type === "Season" ? "season_id" : "parent_id";
    removed += Number(
      db
        .prepare(
          `DELETE FROM media_items WHERE library_id = ? AND type = ?
             AND NOT EXISTS (SELECT 1 FROM media_items child WHERE child.${column} = media_items.id)`,
        )
        .run(library.id, type).changes,
    );
  }
  return removed;
}

export function libraryPaths(library: Pick<LibraryRow, "paths_json">): string[] {
  const parsed = parseJson<unknown>(library.paths_json, []);
  return Array.isArray(parsed)
    ? parsed
        .filter((entry): entry is string => typeof entry === "string" && path.isAbsolute(entry))
        .map((entry) => path.resolve(entry))
    : [];
}

async function scanOneLibrary(library: LibraryRow): Promise<void> {
  const { status } = scannerState();
  status.libraryId = library.id;
  status.libraryName = library.name;
  const wanted =
    library.collection_type === "music"
      ? "audio"
      : library.collection_type === "movies" || library.collection_type === "tvshows"
        ? "video"
        : "both";

  const files: FoundFile[] = [];
  const listings: WalkResult["listings"] = new Map();
  const keepBelow: string[] = [];
  const countKnown = getDb().prepare(
    "SELECT COUNT(*) AS n FROM media_items WHERE library_id = ? AND substr(file_path, 1, ?) = ?",
  );
  const paths = [...new Set(libraryPaths(library))];
  const roots = paths.filter((dir) => !paths.some((other) => other !== dir && isInside(dir, other)));
  for (const root of roots) {
    const result = await walk(root, wanted);
    files.push(...result.files);
    for (const [dir, names] of result.listings) listings.set(dir, names);
    keepBelow.push(...result.unreadable);
    if (result.files.length === 0 && !result.unreadable.length) {
      const prefix = root + path.sep;
      const known = Number(countKnown.get(library.id, prefix.length, prefix)?.n ?? 0);
      if (known > 0) {
        keepBelow.push(root);
        reportError(`${root} boş görünüyor; disk bağlı olmayabilir, kayıtlar silinmedi.`);
      }
    }
  }
  status.totalFiles += files.length;

  const ctx: ScanContext = {
    library,
    listings,
    tmdb: TmdbClient.fromSettings(),
    seen: new Set(),
    folders: new Map(),
    shows: new Map(),
    seasons: new Map(),
    freeShows: new Map(),
  };
  await mapConcurrent(files, PROBE_CONCURRENCY, async (file) => {
    status.currentFile = path.basename(file.path);
    try {
      if (file.kind === "audio") await scanTrack(ctx, file);
      else if (library.collection_type === "movies") await scanMovie(ctx, file);
      else if (library.collection_type === "tvshows" || /\bs\d{1,3}[\s._-]*e\d{1,4}/i.test(file.base)) {
        await scanEpisode(ctx, file);
      } else await scanMovie(ctx, file);
    } catch (error) {
      keepBelow.push(file.path);
      reportError(`${path.basename(file.path)}: ${errorText(error)}`);
    }
    status.processedFiles += 1;
  });

  const db = getDb();
  if (!db.prepare("SELECT 1 FROM libraries WHERE id = ?").get(library.id)) return;
  status.removed += removeMissing(library, ctx.seen, keepBelow);
  db.prepare("UPDATE libraries SET last_scanned_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    library.id,
  );
}

async function drainQueue(state: ScannerState): Promise<void> {
  const { status, queue } = state;
  try {
    while (queue.size) {
      const [libraryId] = queue;
      queue.delete(libraryId);
      const library = getDb().prepare("SELECT * FROM libraries WHERE id = ?").get(libraryId);
      if (!library) continue;
      try {
        await scanOneLibrary(library as unknown as LibraryRow);
      } catch (error) {
        reportError(errorText(error));
        status.state = "failed";
      }
    }
  } finally {
    if (status.state === "running") status.state = "completed";
    status.isScanning = false;
    status.currentFile = null;
    status.finishedAt = new Date().toISOString();
    state.running = null;
  }
}

export function startScan(libraryId?: string): ScanStatus {
  const state = scannerState();
  const ids = libraryId
    ? [libraryId]
    : (getDb().prepare("SELECT id FROM libraries ORDER BY created_at").all() as unknown as { id: string }[]).map(
        (row) => row.id,
      );
  for (const id of ids) state.queue.add(id);

  if (!state.running) {
    Object.assign(state.status, {
      isScanning: true,
      state: "running",
      libraryId: null,
      libraryName: null,
      currentFile: null,
      totalFiles: 0,
      processedFiles: 0,
      added: 0,
      updated: 0,
      removed: 0,
      errors: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    } satisfies Partial<ScanStatus>);
    state.running = Promise.resolve().then(() => drainQueue(state));
  }
  return getScanStatus();
}

async function scanAndWait(libraryId?: string): Promise<ScanStatus> {
  startScan(libraryId);
  await scannerState().running;
  return getScanStatus();
}

export function scanAllLibraries(): Promise<ScanStatus> {
  return scanAndWait();
}

export function scanLibrary(libraryId: string): Promise<ScanStatus> {
  return scanAndWait(libraryId);
}
