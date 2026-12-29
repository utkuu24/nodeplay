import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JfMediaSource, JfMediaStream } from "@/lib/jellyfin/types";
import { decodeSubtitle } from "@/lib/server/subtitle-text";
import { getDb } from "@/lib/server/db";
import {
  FFMPEG_PATH,
  FFPROBE_PATH,
  getCacheDir,
  getScanStatus,
  parseJson,
  runProcess,
  stableId,
} from "@/lib/server/scanner";

const TICKS_PER_SECOND = 10_000_000;

export class MediaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MediaError";
  }
}

const MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export function getMimeType(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

const READ_CHUNK_BYTES = 256 * 1024;

function streamFile(handle: fs.FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let position = start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const length = Math.min(READ_CHUNK_BYTES, end - position + 1);
        const { bytesRead, buffer } = length
          ? await handle.read(Buffer.allocUnsafe(length), 0, length, position)
          : { bytesRead: 0, buffer: Buffer.alloc(0) };
        if (bytesRead > 0) {
          position += bytesRead;
          controller.enqueue(buffer.subarray(0, bytesRead));
        }
        if (bytesRead === 0 || position > end) {
          await handle.close();
          controller.close();
        }
      } catch (error) {
        await handle.close().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel() {
      await handle.close().catch(() => undefined);
    },
  });
}

function parseRange(header: string | null, size: number): [number, number] | null | false {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 && size > 0 ? [Math.max(0, size - suffix), size - 1] : false;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  return start < size ? [start, end] : false;
}

export async function serveFile(
  request: Request,
  filePath: string,
  options: { contentType?: string; cacheControl?: string } = {},
): Promise<Response> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch {
    throw new MediaError(404, "Dosya bulunamadı.");
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new MediaError(404, "Dosya bulunamadı.");
    const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    const headers = new Headers({
      "Content-Type": options.contentType ?? getMimeType(filePath),
      "Accept-Ranges": "bytes",
      "Cache-Control": options.cacheControl ?? "private, no-cache",
      ETag: etag,
      "Last-Modified": lastModified,
    });

    if (request.headers.get("if-none-match")?.split(/,\s*/).includes(etag)) {
      await handle.close();
      return new Response(null, { status: 304, headers });
    }

    const ifRange = request.headers.get("if-range");
    const rangeIsCurrent = !ifRange || ifRange === etag || ifRange === lastModified;
    const range = rangeIsCurrent ? parseRange(request.headers.get("range"), stat.size) : null;
    if (range === false) {
      await handle.close();
      headers.set("Content-Range", `bytes */${stat.size}`);
      return new Response(null, { status: 416, headers });
    }

    const [start, end] = range ?? [0, stat.size - 1];
    headers.set("Content-Length", String(end - start + 1));
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
    const status = range ? 206 : 200;
    if (request.method === "HEAD" || stat.size === 0) {
      await handle.close();
      return new Response(null, { status, headers });
    }
    return new Response(streamFile(handle, start, end), { status, headers });
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export function streamAudioTranscode(
  request: Request,
  filePath: string,
  options: { startSeconds: number; bitrate: number },
): Response {
  const headers = {
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "none",
    "Cache-Control": "no-store",
  };
  if (request.method === "HEAD") return new Response(null, { headers });

  ensureGlobalTranscodeSlot();
  const state = transcoderState();
  state.activeAudioTranscodes += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.activeAudioTranscodes = Math.max(0, state.activeAudioTranscodes - 1);
  };

  const child = spawn(
    FFMPEG_PATH,
    [
      "-nostdin", "-v", "error",
      ...(options.startSeconds > 0 ? ["-ss", options.startSeconds.toFixed(3)] : []),
      "-i", `file:${filePath}`,
      "-map", "0:a:0", "-vn", "-map_metadata", "-1",
      "-c:a", "libmp3lame", "-b:a", String(options.bitrate), "-ac", "2",
      "-f", "mp3", "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  child.once("close", release);
  child.once("error", release);
  const kill = () => {
    release();
    void child.kill("SIGKILL");
  };
  request.signal.addEventListener("abort", kill, { once: true });

  const chunks = child.stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const failed = new Promise<never>((_, reject) => child.once("error", reject));
  failed.catch(() => undefined);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await Promise.race([chunks.next(), failed]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        kill();
        controller.error(error);
      }
    },
    cancel: kill,
  });
  return new Response(body, { headers });
}

const ENCODE_SEGMENT_SECONDS = 4;
const COPY_SEGMENT_SECONDS = 8;
const MAX_COPY_SEGMENT_SECONDS = 30;
const MAX_ENCODE_WIDTH = 1920;
const MAX_ENCODE_BITRATE = 12_000_000;
const KEYFRAME_WAIT_MS = 45_000;
const TS_PREROLL_SECONDS = 12;
const ENCODE_THREADS = Math.max(1, Math.floor(os.availableParallelism() / 3));
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || "/dev/dri/renderD128";

const WAIT_AHEAD_SEGMENTS = 4;
const THROTTLE_AHEAD_SECONDS = 180;
const THROTTLE_ENCODE_AHEAD_SECONDS = 60;
const KEEP_BEHIND_SECONDS = 180;
const SEGMENT_TIMEOUT_MS = 40_000;
const SESSION_IDLE_MS = 90_000;
const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 4;
const MAX_GLOBAL_FFMPEG = Math.max(2, Number(process.env.NODEPLAY_MAX_TRANSCODES) || 4);
const FMP4_OFFSET_SECONDS = 10;
const SEEK_COMPENSATION_SECONDS = 0.14;

export interface HlsRequest {
  playSessionId: string;
  userId: string;
  itemId: string;
  filePath: string;
  source: JfMediaSource;
  videoBitrate?: number;
  audioBitrate?: number;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  maxWidth?: number;
  videoCodecs: string[];
  allowVideoCopy: boolean;
}

interface HlsPlan {
  playSessionId: string;
  userId: string;
  itemId: string;
  filePath: string;
  signature: string;
  copyVideo: boolean;
  isTransportStream: boolean;
  segmentType: "ts" | "mp4";
  boundaries: number[];
  video: JfMediaStream;
  audio: JfMediaStream | null;
  burnSubtitle: JfMediaStream | null;
  width: number;
  height: number;
  videoBitrate: number;
  audioBitrate: number;
  createdAt: number;
}

async function keyframeCacheFile(
  filePath: string,
  streamIndex: number,
  isTransportStream: boolean,
): Promise<string> {
  const stat = await fs.stat(filePath);
  const mode = isTransportStream ? "ts" : COPY_SEGMENT_SECONDS;
  return getCacheDir(
    "keyframes",
    `${stableId(filePath, stat.size, stat.mtimeMs, streamIndex, mode)}.json`,
  );
}

async function computeKeyframes(
  filePath: string,
  streamIndex: number,
  duration: number,
  isTransportStream: boolean,
  signal?: AbortSignal,
): Promise<number[]> {
  const cacheFile = await keyframeCacheFile(filePath, streamIndex, isTransportStream);
  try {
    return JSON.parse(await fs.readFile(cacheFile, "utf8")) as number[];
  } catch {
    // Not computed yet.
  }

  const startTime = Number(
    (
      await runProcess(
        FFPROBE_PATH,
        ["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", "-i", `file:${filePath}`],
        { timeoutMs: 30_000 },
      )
    ).trim(),
  );
  const offset = Number.isFinite(startTime) ? startTime : 0;
  const intervals: string[] = [];
  for (let time = 0; time < duration; time += COPY_SEGMENT_SECONDS) {
    intervals.push(`${(time + offset).toFixed(3)}%+#1`);
  }
  const raw = await runProcess(
    signal ? "ionice" : FFPROBE_PATH,
    [
      ...(signal ? ["-c", "3", "nice", "-n", "19", FFPROBE_PATH] : []),
      "-v", "error",
      "-select_streams", String(streamIndex),
      "-show_entries", "packet=pts_time,flags",
      "-of", "csv=p=0",
      ...(isTransportStream ? [] : ["-read_intervals", intervals.join(",")]),
      "-i", `file:${filePath}`,
    ],
    { timeoutMs: 300_000, signal },
  );
  const times = raw
    .split("\n")
    .map((line) => line.split(","))
    .filter(([time, flags]) => flags?.startsWith("K") && Number.isFinite(Number(time)))
    .map(([time]) => Number(time) - offset);
  let keyframes = [...new Set(times)].sort((a, b) => a - b);
  if (isTransportStream) {
    let last = -Infinity;
    keyframes = keyframes.filter((time) => {
      if (time - last < COPY_SEGMENT_SECONDS) return false;
      last = time;
      return true;
    });
  }

  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify(keyframes));
  return keyframes;
}

function getKeyframes(
  filePath: string,
  streamIndex: number,
  duration: number,
  isTransportStream: boolean,
): Promise<number[]> {
  const state = transcoderState();
  const { keyframes } = state;
  state.indexing?.abort();
  const key = `${filePath}\u0000${streamIndex}`;
  let pending = keyframes.get(key);
  if (!pending) {
    pending = computeKeyframes(filePath, streamIndex, duration, isTransportStream).finally(() =>
      keyframes.delete(key),
    );
    pending.catch(() => undefined);
    keyframes.set(key, pending);
  }
  return pending;
}

function sourceDuration(source: JfMediaSource): number {
  return (source.RunTimeTicks ?? 0) / TICKS_PER_SECOND;
}

function canCopyVideo(video: JfMediaStream, codecs: string[], bitrate: number): boolean {
  const codec = video.Codec?.toLowerCase() ?? "";
  if (!codecs.includes(codec) || video.IsInterlaced || video.IsAnamorphic || video.Rotation) return false;
  if ((video.BitRate ?? 0) > bitrate) return false;
  if (codec === "h264") {
    return (
      /^yuvj?420p$/.test(video.PixelFormat ?? "") &&
      (video.Level ?? 0) <= 52 &&
      (video.VideoRangeType ?? "SDR") === "SDR"
    );
  }
  return codec === "hevc" && /^yuvj?420p(?:10le)?$/.test(video.PixelFormat ?? "");
}

export function prepareRemux(filePath: string, source: JfMediaSource): void {
  const video = source.MediaStreams?.find((stream) => stream.Type === "Video");
  const duration = sourceDuration(source);
  if (video && duration && canCopyVideo(video, ["h264", "hevc"], Infinity)) {
    void getKeyframes(filePath, video.Index, duration, source.Container === "ts").catch(() => undefined);
  }
}

const INDEXING_INTERVAL_MS = 15_000;
const INDEXING_IDLE_MS = 10 * 60_000;

export function noteActivity(): void {
  const state = transcoderState();
  state.lastActivity = Date.now();
  state.indexing?.abort();
}

export function startKeyframeIndexing(): void {
  const state = transcoderState();
  if (state.indexingTimer) return;
  const failed = new Set<string>();
  state.indexingTimer = setInterval(() => {
    if (state.indexing || Date.now() - state.lastActivity < INDEXING_IDLE_MS) return;
    const controller = new AbortController();
    state.indexing = controller;
    void indexKeyframes(state, controller.signal, failed)
      .catch((error: unknown) => console.error("[NodePlay] keyframes:", error))
      .finally(() => {
        state.indexing = null;
      });
  }, INDEXING_INTERVAL_MS);
  state.indexingTimer.unref();
}

async function indexKeyframes(
  state: TranscoderState,
  signal: AbortSignal,
  failed: Set<string>,
): Promise<void> {
  const rows = getDb()
    .prepare("SELECT file_path, media_sources_json FROM media_items WHERE container = 'ts'")
    .all() as unknown as { file_path: string; media_sources_json: string }[];
  for (const { file_path: filePath, media_sources_json: json } of rows) {
    if (signal.aborted || state.sessions.size || state.keyframes.size || getScanStatus().isScanning) return;
    const [source] = parseJson<JfMediaSource[]>(json, []);
    const video = source?.MediaStreams?.find((stream) => stream.Type === "Video");
    const key = `${filePath}\u0000${source?.ETag}`;
    if (!source || !video || failed.has(key)) continue;
    try {
      if (fsSync.existsSync(await keyframeCacheFile(filePath, video.Index, true))) continue;
      await computeKeyframes(filePath, video.Index, sourceDuration(source), true, signal);
    } catch (error) {
      if (signal.aborted) return;
      failed.add(key);
      console.error("[NodePlay] keyframes:", path.basename(filePath), error);
    }
  }
}

async function copyBoundaries(
  filePath: string,
  video: JfMediaStream,
  duration: number,
  isTransportStream: boolean,
): Promise<number[] | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const keyframes = await Promise.race([
      getKeyframes(filePath, video.Index, duration, isTransportStream),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), KEYFRAME_WAIT_MS);
      }),
    ]);
    if (!keyframes?.length) return null;
    const starts = [0];
    for (const time of keyframes) {
      if (time - starts[starts.length - 1] >= COPY_SEGMENT_SECONDS / 4) starts.push(time);
    }
    if (starts.length > 1 && duration - starts[starts.length - 1] < 1) starts.pop();
    const boundaries = [...starts, duration];
    const longest = Math.max(...boundaries.slice(1).map((time, i) => time - boundaries[i]));
    return longest <= MAX_COPY_SEGMENT_SECONDS ? boundaries : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function encodeBoundaries(duration: number): number[] {
  const count = Math.max(1, Math.ceil((duration - 1) / ENCODE_SEGMENT_SECONDS));
  return [...Array.from({ length: count }, (_, i) => i * ENCODE_SEGMENT_SECONDS), duration];
}

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

function planSignature(request: HlsRequest): string {
  return stableId(
    request.userId,
    request.itemId,
    request.filePath,
    request.source.ETag ?? "",
    request.videoBitrate ?? "",
    request.audioBitrate ?? "",
    request.audioStreamIndex ?? "",
    request.subtitleStreamIndex ?? "",
    request.maxWidth ?? "",
    request.videoCodecs.join(),
    String(request.allowVideoCopy),
  );
}

async function createPlan(request: HlsRequest): Promise<HlsPlan> {
  const streams = request.source.MediaStreams ?? [];
  const video = streams.find((stream) => stream.Type === "Video");
  const duration = sourceDuration(request.source);
  if (!video || !duration) throw new MediaError(415, "Bu dosya dönüştürülemiyor.");
  const audioStreams = streams.filter((stream) => stream.Type === "Audio");
  const audio =
    audioStreams.find((stream) => stream.Index === request.audioStreamIndex) ??
    audioStreams.find((stream) => stream.Index === request.source.DefaultAudioStreamIndex) ??
    audioStreams[0] ??
    null;
  const burnSubtitle =
    streams.find(
      (stream) =>
        stream.Type === "Subtitle" &&
        stream.Index === request.subtitleStreamIndex &&
        !stream.IsTextSubtitleStream &&
        !stream.IsExternal,
    ) ?? null;

  const videoBitrate = request.videoBitrate && request.videoBitrate > 0 ? request.videoBitrate : Infinity;
  const sourceWidth = video.Width ?? MAX_ENCODE_WIDTH;
  const sourceHeight = video.Height ?? 1080;
  const wantsCopy =
    request.allowVideoCopy &&
    !burnSubtitle &&
    canCopyVideo(video, request.videoCodecs, videoBitrate);
  const isTransportStream = request.source.Container === "ts";
  const copied = wantsCopy
    ? await copyBoundaries(request.filePath, video, duration, isTransportStream)
    : null;

  const [aspectX, aspectY] = (video.AspectRatio ?? "").split(":").map(Number);
  const displayWidth =
    video.IsAnamorphic && aspectX && aspectY ? (sourceHeight * aspectX) / aspectY : sourceWidth;
  const isTurned = Math.abs(video.Rotation ?? 0) % 180 === 90;
  const [fullWidth, fullHeight] = isTurned ? [sourceHeight, displayWidth] : [displayWidth, sourceHeight];
  const width = even(Math.min(fullWidth, request.maxWidth ?? Infinity, MAX_ENCODE_WIDTH));

  return {
    playSessionId: request.playSessionId,
    userId: request.userId,
    itemId: request.itemId,
    filePath: request.filePath,
    signature: planSignature(request),
    copyVideo: copied !== null,
    isTransportStream,
    segmentType: copied && video.Codec === "hevc" ? "mp4" : "ts",
    boundaries: copied ?? encodeBoundaries(duration),
    video,
    audio,
    burnSubtitle,
    width: copied ? sourceWidth : width,
    height: copied ? sourceHeight : even((width * fullHeight) / fullWidth),
    videoBitrate: copied
      ? (video.BitRate ?? 8_000_000)
      : Math.max(300_000, Math.min(videoBitrate, MAX_ENCODE_BITRATE)),
    audioBitrate: Math.min(320_000, Math.max(64_000, request.audioBitrate || 192_000)),
    createdAt: Date.now(),
  };
}

interface HlsRun {
  child: ChildProcess;
  dir: string;
  start: number;
  current: number;
  exited: boolean;
  paused: boolean;
  usesGpu: boolean;
}

interface Waiter {
  index: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface HlsSession {
  plan: HlsPlan;
  dir: string;
  segments: Map<number, string>;
  initFile: string | null;
  run: HlsRun | null;
  runCount: number;
  avoidGpu: boolean;
  waiters: Set<Waiter>;
  lastRequested: number;
  lastAccess: number;
}

interface TranscoderState {
  sessions: Map<string, HlsSession>;
  opening: Map<string, Promise<HlsSession>>;
  keyframes: Map<string, Promise<number[]>>;
  subtitles: Map<string, Promise<void>>;
  images: Map<string, Promise<string>>;
  indexingTimer: NodeJS.Timeout | null;
  lastActivity: number;
  indexing: AbortController | null;
  gpu: Promise<boolean> | null;
  hasGpu: boolean;
  activeAudioTranscodes: number;
}

const globalForTranscoder = globalThis as typeof globalThis & {
  __nodeplayTranscoder?: TranscoderState;
};

function hlsDir(...segments: string[]): string {
  return getCacheDir("hls", ...segments);
}

function transcoderState(): TranscoderState {
  if (globalForTranscoder.__nodeplayTranscoder) return globalForTranscoder.__nodeplayTranscoder;
  const state: TranscoderState = {
    sessions: new Map(),
    opening: new Map(),
    keyframes: new Map(),
    subtitles: new Map(),
    images: new Map(),
    indexingTimer: null,
    lastActivity: Date.now(),
    indexing: null,
    gpu: null,
    hasGpu: false,
    activeAudioTranscodes: 0,
  };
  globalForTranscoder.__nodeplayTranscoder = state;
  setInterval(() => void cleanUp(state).catch(() => undefined), 30_000).unref();
  void cleanUp(state).catch(() => undefined);
  process.once("exit", () => {
    for (const session of state.sessions.values()) session.run?.child.kill("SIGKILL");
  });
  return state;
}

async function cleanUp(state: TranscoderState): Promise<void> {
  const now = Date.now();
  for (const [id, session] of state.sessions) {
    if (now - session.lastAccess > SESSION_IDLE_MS) await closeSession(state, id, session);
  }
  for (const name of await fs.readdir(hlsDir()).catch(() => [] as string[])) {
    if (state.sessions.has(name) || state.opening.has(name)) continue;
    const stat = await fs.stat(hlsDir(name)).catch(() => null);
    if (stat && now - stat.mtimeMs > PLAN_MAX_AGE_MS) {
      await fs.rm(hlsDir(name), { recursive: true, force: true });
    } else {
      await removeSegments(hlsDir(name), () => !state.sessions.has(name) && !state.opening.has(name));
    }
  }
}

async function removeSegments(dir: string, stillUnused: () => boolean): Promise<void> {
  for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
    if (entry.startsWith("run-") && stillUnused()) {
      await fs.rm(path.join(dir, entry), { recursive: true, force: true });
    }
  }
}

function stopRun(session: HlsSession): void {
  const { run } = session;
  if (!run) return;
  session.run = null;
  if (!run.exited) run.child.kill("SIGKILL");
}

function rejectWaiters(session: HlsSession, error: Error, matches: (index: number) => boolean): void {
  for (const waiter of session.waiters) {
    if (!matches(waiter.index)) continue;
    session.waiters.delete(waiter);
    waiter.reject(error);
  }
}

async function closeSession(state: TranscoderState, id: string, session: HlsSession): Promise<void> {
  if (state.sessions.get(id) === session) state.sessions.delete(id);
  const { run } = session;
  stopRun(session);
  rejectWaiters(session, new MediaError(410, "Oynatma sona erdi."), () => true);
  session.segments.clear();
  if (run && !run.exited) await new Promise((resolve) => run.child.once("close", resolve));
  await removeSegments(session.dir, () => !state.sessions.has(id));
}

const SESSION_ID_RE = /^[\w-]{8,64}$/;

export function createPlaySessionId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function newSession(plan: HlsPlan): HlsSession {
  return {
    plan,
    dir: hlsDir(plan.playSessionId),
    segments: new Map(),
    initFile: null,
    run: null,
    runCount: 0,
    avoidGpu: false,
    waiters: new Set(),
    lastRequested: 0,
    lastAccess: Date.now(),
  };
}

export async function openHlsSession(request: HlsRequest): Promise<HlsSession> {
  const id = request.playSessionId;
  if (!SESSION_ID_RE.test(id)) throw new MediaError(400, "Geçersiz oynatma oturumu.");
  const state = transcoderState();
  const previous = state.opening.get(id);
  const opening = (async () => {
    await previous?.catch(() => undefined);
    const existing = await findSession(id, request.userId).catch((error: unknown) => {
      if (error instanceof MediaError && error.status === 404) return null;
      throw error;
    });
    if (existing?.plan.signature === planSignature(request)) return existing;

    const plan = await createPlan(request);
    if (!plan.copyVideo) await detectGpu();
    if (existing) await closeSession(state, id, existing);
    const mine = [...state.sessions].filter(([, session]) => session.plan.userId === request.userId);
    mine.sort(([, a], [, b]) => a.lastAccess - b.lastAccess);
    for (const [oldId, old] of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_USER + 1))) {
      await closeSession(state, oldId, old);
    }
    const session = newSession(plan);
    await fs.mkdir(session.dir, { recursive: true });
    await fs.writeFile(path.join(session.dir, "plan.json"), JSON.stringify(plan));
    state.sessions.set(id, session);
    return session;
  })();
  state.opening.set(id, opening);
  try {
    return await opening;
  } finally {
    if (state.opening.get(id) === opening) state.opening.delete(id);
  }
}

export async function findSession(id: string, userId: string): Promise<HlsSession> {
  if (!SESSION_ID_RE.test(id)) throw new MediaError(400, "Geçersiz oynatma oturumu.");
  const state = transcoderState();
  let session = state.sessions.get(id);
  if (!session) {
    let plan: HlsPlan;
    try {
      plan = JSON.parse(await fs.readFile(hlsDir(id, "plan.json"), "utf8")) as HlsPlan;
    } catch {
      throw new MediaError(404, "Oynatma oturumu bulunamadı.");
    }
    if (!plan.copyVideo) await detectGpu();
    session = state.sessions.get(id);
    if (!session) {
      session = newSession(plan);
      state.sessions.set(id, session);
    }
  }
  if (session.plan.userId !== userId) throw new MediaError(404, "Oynatma oturumu bulunamadı.");
  session.lastAccess = Date.now();
  return session;
}

export function touchSession(id: string | undefined, userId: string): void {
  const session = id ? transcoderState().sessions.get(id) : undefined;
  if (session?.plan.userId === userId) session.lastAccess = Date.now();
}

export async function stopSession(id: string | undefined, userId: string): Promise<void> {
  const state = transcoderState();
  const session = id ? state.sessions.get(id) : undefined;
  if (id && session?.plan.userId === userId) await closeSession(state, id, session);
}

export function getActiveTranscodes(): { userId: string; itemId: string; mode: "remux" | "encode" }[] {
  return [...transcoderState().sessions.values()].map(({ plan }) => ({
    userId: plan.userId,
    itemId: plan.itemId,
    mode: plan.copyVideo ? "remux" : "encode",
  }));
}

const GPU_ARGS = ["-init_hw_device", `vaapi=gpu:${VAAPI_DEVICE}`, "-filter_hw_device", "gpu"];

function detectGpu(): Promise<boolean> {
  const state = transcoderState();
  state.gpu ??= runProcess(
    FFMPEG_PATH,
    [
      "-nostdin", "-v", "error", ...GPU_ARGS,
      "-f", "lavfi", "-i", "testsrc2=s=1280x720:d=0.2",
      "-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-qp", "24", "-f", "null", "-",
    ],
    { timeoutMs: 10_000 },
  ).then(
    () => (state.hasGpu = true),
    () => false,
  );
  return state.gpu;
}

function gpuQuality(plan: HlsPlan): number {
  const bitsPerPixel = plan.videoBitrate / (plan.width * plan.height * 24);
  return bitsPerPixel >= 0.15 ? 24 : bitsPerPixel >= 0.08 ? 27 : 30;
}

const TONEMAP_FILTER =
  "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0," +
  "zscale=t=bt709:m=bt709:r=tv";

function videoArgs(plan: HlsPlan, usesGpu: boolean): string[] {
  const { video } = plan;
  if (plan.copyVideo) {
    return [
      "-map", `0:${video.Index}`,
      "-c:v", "copy",
      ...(video.Codec === "hevc" ? ["-tag:v", "hvc1"] : []),
    ];
  }
  const isHdr = ["smpte2084", "arib-std-b67"].includes(video.ColorTransfer ?? "");
  const output = usesGpu ? "format=nv12,hwupload" : "format=yuv420p";
  const filters = [
    video.IsInterlaced && "yadif",
    `scale=${plan.width}:${plan.height}`,
    "setsar=1",
    isHdr && TONEMAP_FILTER,
    plan.burnSubtitle ? "format=yuv420p" : output,
  ].filter(Boolean);
  const picture = plan.burnSubtitle
    ? [
        "-filter_complex",
        `[0:${video.Index}]${filters.join(",")}[v];` +
          `[0:${plan.burnSubtitle.Index}]scale=${plan.width}:-2[s];` +
          `[v][s]overlay=(W-w)/2:H-h:eof_action=pass,${output}[out]`,
        "-map", "[out]",
      ]
    : ["-map", `0:${video.Index}`, "-vf", filters.join(",")];
  return [
    ...picture,
    ...(usesGpu
      ? ["-c:v", "h264_vaapi", "-profile:v", "high", "-qp", String(gpuQuality(plan))]
      : [
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-profile:v", "high",
          "-threads", String(ENCODE_THREADS),
          "-maxrate", String(plan.videoBitrate), "-bufsize", String(plan.videoBitrate * 2),
          "-sc_threshold", "0",
        ]),
    "-force_key_frames", `expr:gte(t,n_forced*${ENCODE_SEGMENT_SECONDS})`,
    "-fps_mode", "vfr",
  ];
}

function segmentArgs(plan: HlsPlan, start: number, dir: string, usesGpu: boolean): string[] {
  const seconds = plan.boundaries[start];
  const compensation = plan.copyVideo && !plan.isTransportStream ? SEEK_COMPENSATION_SECONDS : 0;
  const seek = start > 0 ? seconds + compensation : 0;
  const preroll = !plan.copyVideo && plan.isTransportStream ? Math.min(seek, TS_PREROLL_SECONDS) : 0;
  const offset = seek + (plan.segmentType === "mp4" ? FMP4_OFFSET_SECONDS : 0);
  const splits = plan.boundaries.slice(start + 1, -1).map((time) => (time - seconds).toFixed(3));
  return [
    "-nostdin", "-v", "error", "-y",
    ...(usesGpu ? GPU_ARGS : []),
    ...(plan.copyVideo || preroll ? ["-noaccurate_seek"] : []),
    ...(seek > preroll ? ["-ss", (seek - preroll).toFixed(3)] : []),
    ...(plan.copyVideo ? [] : ["-threads", String(ENCODE_THREADS)]),
    "-i", `file:${plan.filePath}`,
    ...(preroll ? ["-ss", preroll.toFixed(3)] : []),
    ...videoArgs(plan, usesGpu),
    ...(plan.audio
      ? ["-map", `0:${plan.audio.Index}`, "-c:a", "aac", "-ac", "2", "-b:a", String(plan.audioBitrate)]
      : []),
    "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
    "-max_muxing_queue_size", "2048",
    "-output_ts_offset", offset.toFixed(3),
    "-avoid_negative_ts", "disabled",
    "-f", "segment",
    "-segment_start_number", String(start),
    "-segment_times", splits.length ? splits.join(",") : "1000000",
    "-segment_time_delta", "0.06",
    "-segment_list", "pipe:1", "-segment_list_type", "flat",
    ...(plan.segmentType === "mp4"
      ? [
          "-segment_format", "mp4",
          "-segment_format_options",
          "movflags=+frag_custom+empty_moov+default_base_moof+frag_discont:use_editlist=0:avoid_negative_ts=disabled",
          "-individual_header_trailer", "0",
          "-segment_header_filename", path.join(dir, "init.mp4"),
          path.join(dir, "%d.m4s"),
        ]
      : ["-segment_format", "mpegts", path.join(dir, "%d.ts")]),
  ];
}

function balanceRun(session: HlsSession): void {
  const { run, plan } = session;
  const position = plan.boundaries[session.lastRequested] ?? 0;
  if (run && !run.exited) {
    const ahead = (plan.boundaries[run.current] ?? 0) - position;
    const shouldPause =
      ahead > (plan.copyVideo ? THROTTLE_AHEAD_SECONDS : THROTTLE_ENCODE_AHEAD_SECONDS);
    if (shouldPause !== run.paused) {
      run.child.kill(shouldPause ? "SIGSTOP" : "SIGCONT");
      run.paused = shouldPause;
    }
  }
  for (const [index, file] of session.segments) {
    if ((plan.boundaries[index + 1] ?? 0) < position - KEEP_BEHIND_SECONDS) {
      session.segments.delete(index);
      void fs.rm(file, { force: true });
    }
  }
}

function countGlobalActiveFfmpeg(state: TranscoderState): number {
  let active = state.activeAudioTranscodes;
  for (const s of state.sessions.values()) {
    if (s.run && !s.run.exited) active += 1;
  }
  return active;
}

function ensureGlobalTranscodeSlot(excludeSession?: HlsSession): void {
  const state = transcoderState();
  if (countGlobalActiveFfmpeg(state) < MAX_GLOBAL_FFMPEG) return;

  const idleCandidates = [...state.sessions.values()]
    .filter((s) => s !== excludeSession && s.run && !s.run.exited)
    .sort((a, b) => a.lastAccess - b.lastAccess);

  const now = Date.now();
  for (const candidate of idleCandidates) {
    if (now - candidate.lastAccess >= 30_000) {
      stopRun(candidate);
      if (countGlobalActiveFfmpeg(state) < MAX_GLOBAL_FFMPEG) return;
    }
  }

  throw new MediaError(503, "Sunucu şu an yoğun, lütfen biraz sonra tekrar dene.");
}

function startRun(session: HlsSession, start: number): void {
  stopRun(session);
  ensureGlobalTranscodeSlot(session);
  session.runCount += 1;
  const dir = path.join(session.dir, `run-${Date.now().toString(36)}-${session.runCount}`);
  fsSync.mkdirSync(dir, { recursive: true });

  const usesGpu = !session.plan.copyVideo && !session.avoidGpu && transcoderState().hasGpu;
  const child = spawn(FFMPEG_PATH, segmentArgs(session.plan, start, dir, usesGpu), {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It has already exited.
  }
  const run: HlsRun = { child, dir, start, current: start, exited: false, paused: false, usesGpu };
  session.run = run;

  let pending = "";
  child.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString();
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const index = Number.parseInt(line, 10);
      if (!Number.isInteger(index) || session.run !== run) continue;
      session.segments.set(index, path.join(dir, path.basename(line.trim())));
      if (session.plan.segmentType === "mp4") session.initFile ??= path.join(dir, "init.mp4");
      run.current = index + 1;
      for (const waiter of session.waiters) {
        if (waiter.index !== index) continue;
        session.waiters.delete(waiter);
        waiter.resolve();
      }
    }
    balanceRun(session);
  });

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2_000);
  });
  const finish = (failure: string | null) => {
    if (run.exited) return;
    run.exited = true;
    if (session.run !== run) return;
    if (failure) console.error("[NodePlay] ffmpeg:", failure);
    if (failure && run.usesGpu) {
      session.avoidGpu = true;
      startRun(session, run.current);
      return;
    }
    rejectWaiters(session, new MediaError(failure ? 500 : 404, "Video dönüştürülemedi."), () => true);
  };
  child.on("error", (error) => finish(error.message));
  child.on("close", (code) => finish(code === 0 ? null : stderr.trim() || `exit ${code}`));
}

function waitForSegment(session: HlsSession, index: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      index,
      resolve: () => settle(resolve),
      reject: (error) => settle(() => reject(error)),
    };
    const settle = (done: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      session.waiters.delete(waiter);
      done();
    };
    const onAbort = () => waiter.reject(new MediaError(499, "İstek iptal edildi."));
    const timer = setTimeout(
      () => waiter.reject(new MediaError(504, "Video zamanında hazırlanamadı.")),
      SEGMENT_TIMEOUT_MS,
    );
    session.waiters.add(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export async function getSegment(
  session: HlsSession,
  index: number,
  signal: AbortSignal,
): Promise<string> {
  if (!Number.isInteger(index) || index < 0 || index >= session.plan.boundaries.length - 1) {
    throw new MediaError(404, "Bölüm bulunamadı.");
  }
  session.lastAccess = Date.now();
  session.lastRequested = index;

  const isReady = () => {
    const file = session.segments.get(index);
    return file && fsSync.existsSync(file) ? file : null;
  };
  const ready = isReady();
  if (ready) {
    balanceRun(session);
    return ready;
  }

  const { run } = session;
  const isComing =
    run && !run.exited && index >= run.current && index <= run.current + WAIT_AHEAD_SEGMENTS;
  if (!isComing) {
    startRun(session, index);
    rejectWaiters(
      session,
      new MediaError(410, "Başka bir konuma geçildi."),
      (waiting) => waiting < index || waiting > index + WAIT_AHEAD_SEGMENTS,
    );
  }
  const waiting = waitForSegment(session, index, signal);
  balanceRun(session);
  await waiting;
  const file = isReady();
  if (!file) throw new MediaError(500, "Video dönüştürülemedi.");
  return file;
}

export async function getInitSegment(session: HlsSession, signal: AbortSignal): Promise<string> {
  if (session.plan.segmentType !== "mp4") throw new MediaError(404, "Bölüm bulunamadı.");
  if (!session.initFile || !fsSync.existsSync(session.initFile)) {
    session.initFile = null;
    await getSegment(session, session.run?.start ?? session.lastRequested, signal);
    session.initFile ??= session.run ? path.join(session.run.dir, "init.mp4") : null;
  }
  if (!session.initFile) throw new MediaError(404, "Bölüm bulunamadı.");
  return session.initFile;
}

function videoCodecString(plan: HlsPlan): string {
  const { video } = plan;
  const hex = (value: number) => value.toString(16).padStart(2, "0");
  if (!plan.copyVideo) return "avc1.64002a";
  if (video.Codec === "hevc") {
    const isMain10 = /10/.test(video.Profile ?? "");
    return `hvc1.${isMain10 ? "2.4" : "1.6"}.L${video.Level ?? 120}.B0`;
  }
  const profile = (video.Profile ?? "").toLowerCase();
  const prefix = profile.includes("baseline") ? "42e0" : profile === "main" ? "4d40" : "6400";
  return `avc1.${prefix}${hex(video.Level ?? 41)}`;
}

export function buildMasterPlaylist(session: HlsSession): string {
  const { plan } = session;
  const bandwidth = Math.round((plan.videoBitrate + plan.audioBitrate) * 1.1);
  const frameRate = plan.video.AverageFrameRate;
  const type = plan.video.VideoRangeType ?? "SDR";
  const range = !plan.copyVideo ? "SDR" : type.includes("HLG") ? "HLG" : /HDR10|^DOVI$/.test(type) ? "PQ" : "SDR";
  const attributes = [
    `BANDWIDTH=${bandwidth}`,
    `CODECS="${[videoCodecString(plan), plan.audio && "mp4a.40.2"].filter(Boolean).join(",")}"`,
    `RESOLUTION=${plan.width}x${plan.height}`,
    frameRate && `FRAME-RATE=${frameRate.toFixed(3)}`,
    `VIDEO-RANGE=${range}`,
  ].filter(Boolean);
  return [
    "#EXTM3U",
    `#EXT-X-VERSION:${plan.segmentType === "mp4" ? 7 : 6}`,
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-STREAM-INF:${attributes.join(",")}`,
    `index.m3u8?PlaySessionId=${plan.playSessionId}`,
    "",
  ].join("\n");
}

export function buildMediaPlaylist(session: HlsSession): string {
  const { plan } = session;
  const query = `?PlaySessionId=${plan.playSessionId}`;
  const extension = plan.segmentType === "mp4" ? "m4s" : "ts";
  const durations = plan.boundaries.slice(1).map((end, i) => end - plan.boundaries[i]);
  const lines = [
    "#EXTM3U",
    `#EXT-X-VERSION:${plan.segmentType === "mp4" ? 7 : 6}`,
    `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durations))}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];
  if (plan.segmentType === "mp4") lines.push(`#EXT-X-MAP:URI="init.mp4${query}"`);
  durations.forEach((duration, index) => {
    lines.push(`#EXTINF:${duration.toFixed(6)},`, `segment-${index}.${extension}${query}`);
  });
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

export function srtToVtt(srt: string): string {
  const body = srt
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(
      /^[ \t]*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})[ \t]*-->[ \t]*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3}).*$/gm,
      (_, h1: string, m1: string, s1: string, f1: string, h2: string, m2: string, s2: string, f2: string) =>
        `${h1.padStart(2, "0")}:${m1}:${s1}.${f1.padEnd(3, "0")} --> ${h2.padStart(2, "0")}:${m2}:${s2}.${f2.padEnd(3, "0")}`,
    )
    // Position overrides and colors have no WebVTT equivalent.
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<\/?font[^>]*>/gi, "");
  return `WEBVTT\n\n${body.trim()}\n`;
}

async function extractSubtitles(
  filePath: string,
  indexes: number[],
  target: (index: number) => string,
): Promise<void> {
  const extract = async (wanted: number[]) => {
    const temporary = new Map(wanted.map((index) => [index, `${target(index)}.${crypto.randomUUID()}.tmp`]));
    try {
      await runProcess(
        FFMPEG_PATH,
        [
          "-nostdin", "-v", "error", "-y",
          "-i", `file:${filePath}`,
          ...[...temporary].flatMap(([index, output]) => [
            "-map", `0:${index}`, "-c:s", "webvtt", "-f", "webvtt", output,
          ]),
        ],
        { timeoutMs: 15 * 60_000 },
      );
      for (const [index, output] of temporary) await fs.rename(output, target(index));
    } finally {
      for (const output of temporary.values()) await fs.rm(output, { force: true });
    }
  };
  await fs.mkdir(path.dirname(target(0)), { recursive: true });
  try {
    await extract(indexes);
  } catch (error) {
    if (indexes.length === 1) throw error;
    for (const index of indexes) await extract([index]).catch(() => undefined);
  }
}

export async function getSubtitleVtt(
  filePath: string,
  source: JfMediaSource,
  streamIndex: number,
): Promise<string> {
  const subtitles = (source.MediaStreams ?? []).filter((stream) => stream.Type === "Subtitle");
  const stream = subtitles.find((entry) => entry.Index === streamIndex);
  if (!stream) throw new MediaError(404, "Altyazı bulunamadı.");
  if (!stream.IsTextSubtitleStream) throw new MediaError(415, "Bu altyazı metne çevrilemez.");

  const state = transcoderState();
  if (stream.IsExternal && stream.Path) {
    const data = await fs.readFile(stream.Path).catch(() => {
      throw new MediaError(404, "Altyazı bulunamadı.");
    });
    const text = decodeSubtitle(data).replace(/^\uFEFF/, "");
    const extension = path.extname(stream.Path).toLowerCase();
    if (extension === ".vtt") return text.startsWith("WEBVTT") ? text : `WEBVTT\n\n${text}`;
    if (extension === ".srt") return srtToVtt(text);

    await fs.mkdir(getCacheDir("subtitles"), { recursive: true });
    const input = getCacheDir("subtitles", `${crypto.randomUUID()}${extension}`);
    try {
      await fs.writeFile(input, text);
      return await runProcess(
        FFMPEG_PATH,
        ["-nostdin", "-v", "error", "-i", `file:${input}`, "-f", "webvtt", "pipe:1"],
        { timeoutMs: 30_000 },
      );
    } finally {
      await fs.rm(input, { force: true });
    }
  }

  const key = stableId(filePath, source.ETag ?? "");
  const target = (index: number) => getCacheDir("subtitles", `${key}-${index}.vtt`);
  const read = () => fs.readFile(target(streamIndex), "utf8");
  try {
    return await read();
  } catch {
    // Not extracted yet.
  }
  let pending = state.subtitles.get(key);
  if (!pending) {
    const indexes = subtitles
      .filter((entry) => entry.IsTextSubtitleStream && !entry.IsExternal)
      .map((entry) => entry.Index);
    pending = extractSubtitles(filePath, indexes, target).finally(() => state.subtitles.delete(key));
    state.subtitles.set(key, pending);
  }
  try {
    await pending;
    return await read();
  } catch {
    throw new MediaError(500, "Altyazı çıkarılamadı.");
  }
}

const IMAGE_WIDTHS = [200, 400, 640, 960, 1280, 1920];

const MAX_IMAGE_JOBS = 3;
let imageJobs = 0;
const imageQueue: (() => void)[] = [];

async function acquireImageSlot(): Promise<void> {
  if (imageJobs >= MAX_IMAGE_JOBS) await new Promise<void>((resolve) => imageQueue.push(resolve));
  else imageJobs += 1;
}

function releaseImageSlot(): void {
  const next = imageQueue.shift();
  if (next) next();
  else imageJobs -= 1;
}

export async function getResizedImage(filePath: string, maxWidth: number): Promise<string> {
  const stat = await fs.stat(filePath).catch(() => {
    throw new MediaError(404, "Görsel bulunamadı.");
  });
  const width = IMAGE_WIDTHS.find((step) => step >= maxWidth);
  if (!width || stat.size < 120_000) return filePath;
  const target = getCacheDir("images", "resized", `${stableId(filePath, stat.size, stat.mtimeMs, width)}.jpg`);
  if (fsSync.existsSync(target)) return target;

  const { images } = transcoderState();
  let pending = images.get(target);
  if (!pending) {
    pending = (async () => {
      await acquireImageSlot();
      const temporary = `${target}.tmp`;
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await runProcess(
          FFMPEG_PATH,
          [
            "-nostdin", "-v", "error", "-y",
            "-i", `file:${filePath}`,
            "-frames:v", "1", "-vf", `scale='min(${width},iw)':-1`,
            "-q:v", "3", "-f", "mjpeg", temporary,
          ],
          { timeoutMs: 20_000 },
        );
        await fs.rename(temporary, target);
        return target;
      } catch {
        await fs.rm(temporary, { force: true });
        return filePath;
      } finally {
        releaseImageSlot();
      }
    })().finally(() => images.delete(target));
    images.set(target, pending);
  }
  return pending;
}
