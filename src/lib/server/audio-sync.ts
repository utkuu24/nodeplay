import { spawn } from "node:child_process";
import { FFMPEG_PATH } from "@/lib/server/scanner";

const RATE = 8000;
const HOP = 80;
const FFT_SIZE = 256;
const BANDS = 8;
const WINDOW_SECONDS = 60;
const SEARCH_SECONDS = 30;
const MIN_CLARITY = 9;
const PAL_SPEEDUP = 25 / (24000 / 1001);
const SPEEDS = [1, 1 / PAL_SPEEDUP, PAL_SPEEDUP];

export interface AudioTrackRef {
  path: string;
  stream: number;
  duration: number;
}

export interface SyncPoint {
  at: number;
  offset: number;
  clarity: number;
}

export interface SyncResult {
  verdict: "match" | "different" | "unclear";
  speed: number;
  offset: number;
  spread: number;
  points: SyncPoint[];
}

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

function readSamples(track: AudioTrackRef, start: number, seconds: number, speed: number): Promise<Float32Array> {
  const filters = ["aresample=async=1:first_pts=0"];
  if (speed !== 1) filters.push("aresample=48000", `asetrate=${Math.round(48000 * speed)}`);
  filters.push(`aresample=${RATE}`);
  return new Promise((resolve, reject) => {
    const child = spawn(
      FFMPEG_PATH,
      [
        "-nostdin", "-v", "error", "-threads", "1",
        "-ss", String(start * speed), "-t", String(seconds * speed), "-i", track.path,
        "-map", `0:${track.stream}`, "-af", filters.join(","), "-ac", "1", "-f", "f32le", "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error("Ses okunamadı."));
      const bytes = Buffer.concat(chunks);
      const samples = new Float32Array(Math.floor(bytes.length / 4));
      for (let i = 0; i < samples.length; i += 1) samples[i] = bytes.readFloatLE(i * 4);
      resolve(samples);
    });
  });
}

const HANN = Float32Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE));
const BAND_EDGES = Array.from({ length: BANDS + 1 }, (_, i) =>
  Math.round((100 * (3900 / 100) ** (i / BANDS) * FFT_SIZE) / RATE),
).map((bin, i) => Math.max(bin, 3 + i));

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    for (let k = 0; k < half; k += 1) {
      const angle = (-2 * Math.PI * k) / size;
      const wr = Math.cos(angle);
      const wi = Math.sin(angle);
      for (let a = k; a < n; a += size) {
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

async function onsets(samples: Float32Array): Promise<Float32Array[]> {
  const frames = Math.max(0, Math.floor((samples.length - FFT_SIZE) / HOP));
  const levels = Array.from({ length: BANDS }, () => new Float32Array(frames));
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  for (let f = 0; f < frames; f += 1) {
    if (f % 500 === 499) await pause();
    for (let i = 0; i < FFT_SIZE; i += 1) re[i] = samples[f * HOP + i] * HANN[i];
    im.fill(0);
    fft(re, im);
    for (let b = 0; b < BANDS; b += 1) {
      let energy = 1e-5;
      for (let bin = BAND_EDGES[b]; bin < BAND_EDGES[b + 1]; bin += 1) energy += re[bin] ** 2 + im[bin] ** 2;
      levels[b][f] = Math.log(energy);
    }
  }
  return levels.map((level) => {
    const rise = new Float32Array(frames);
    let sum = 0;
    let squares = 0;
    for (let f = 2; f < frames; f += 1) {
      const value = Math.min(3, Math.max(0, level[f] - level[f - 2]));
      rise[f] = value;
      sum += value;
      squares += value * value;
    }
    const mean = sum / Math.max(1, frames);
    const deviation = Math.sqrt(Math.max(1e-9, squares / Math.max(1, frames) - mean * mean));
    return rise.map((value) => (value - mean) / deviation);
  });
}

async function comparePoint(
  original: AudioTrackRef,
  dub: AudioTrackRef,
  at: number,
  speed: number,
): Promise<SyncPoint | null> {
  const [film, voice] = await Promise.all([
    readSamples(original, at, WINDOW_SECONDS, 1).then(onsets),
    readSamples(dub, at - SEARCH_SECONDS, WINDOW_SECONDS + 2 * SEARCH_SECONDS, speed).then(onsets),
  ]);
  const frames = film[0].length;
  const lags = voice[0].length - frames;
  if (frames < 1000 || lags < 100) return null;

  const scores = new Float64Array(lags);
  for (let lag = 0; lag < lags; lag += 1) {
    if (lag % 100 === 99) await pause();
    let score = 0;
    for (let b = 0; b < BANDS; b += 1) {
      const x = film[b];
      const y = voice[b];
      for (let f = 0; f < frames; f += 1) score += x[f] * y[f + lag];
    }
    scores[lag] = score;
  }
  let best = 0;
  let sum = 0;
  let squares = 0;
  for (let lag = 0; lag < lags; lag += 1) {
    if (scores[lag] > scores[best]) best = lag;
    sum += scores[lag];
    squares += scores[lag] ** 2;
  }
  const mean = sum / lags;
  const deviation = Math.sqrt(squares / lags - mean * mean);
  if (!(deviation > 0)) return null;
  const [left, top, right] = [scores[best - 1] ?? 0, scores[best], scores[best + 1] ?? 0];
  const curve = left - 2 * top + right;
  const fine = curve < 0 ? (0.5 * (left - right)) / curve : 0;
  return {
    at,
    offset: ((best + fine) * HOP) / RATE - SEARCH_SECONDS,
    clarity: (top - mean) / deviation,
  };
}

async function compareAt(
  original: AudioTrackRef,
  dub: AudioTrackRef,
  shares: number[],
  speed: number,
  onPoint: () => void,
): Promise<SyncPoint[]> {
  const points: SyncPoint[] = [];
  const length = Math.min(original.duration, dub.duration / speed);
  for (const share of shares) {
    const at = Math.max(SEARCH_SECONDS, Math.min(share * length, length - WINDOW_SECONDS - SEARCH_SECONDS));
    const point = await comparePoint(original, dub, at, speed);
    if (point) points.push(point);
    onPoint();
  }
  return points;
}

export async function compareTracks(
  original: AudioTrackRef,
  dub: AudioTrackRef,
  onProgress: (share: number) => void = () => {},
  shares = [0.05, 0.18, 0.32, 0.46, 0.6, 0.74, 0.86],
): Promise<SyncResult> {
  const lengthRatio = dub.duration / original.duration;
  const speeds = SPEEDS.filter((speed) => speed === 1 || Math.abs(lengthRatio / speed - 1) < 0.025);
  const total = speeds.length * shares.length;
  let done = 0;
  let best: SyncResult = { verdict: "unclear", speed: 1, offset: 0, spread: 0, points: [] };

  for (const speed of speeds) {
    const points = await compareAt(original, dub, shares, speed, () => onProgress((done += 1) / total));
    const clear = points.filter((point) => point.clarity >= MIN_CLARITY);
    if (clear.length < Math.ceil(shares.length * 0.55)) {
      if (!best.points.length || clear.length > 0) best = { ...best, points };
      continue;
    }
    const middle = clear.reduce((sum, p) => sum + p.at, 0) / clear.length;
    const average = clear.reduce((sum, p) => sum + p.offset, 0) / clear.length;
    const width = clear.reduce((sum, p) => sum + (p.at - middle) ** 2, 0);
    const slope = width > 0 ? clear.reduce((sum, p) => sum + (p.at - middle) * (p.offset - average), 0) / width : 0;
    const start = average - slope * middle;
    const spread = Math.max(...clear.map((p) => Math.abs(p.offset - (start + slope * p.at))));
    const fits = spread <= 0.06 && Math.abs(slope) < 0.002;
    const drifts = Math.abs(slope) * original.duration > 0.03;
    best = {
      verdict: fits ? "match" : "different",
      speed: speed * (drifts ? 1 + slope : 1),
      offset: drifts ? start / (1 + slope) : average,
      spread,
      points: clear,
    };
    if (fits) break;
  }
  return best;
}
