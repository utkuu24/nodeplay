import { getSetting } from "@/lib/server/db";
import { getSecretSetting } from "@/lib/server/secrets";
import { MediaError } from "@/lib/server/transcoder";

const DEFAULT_API = "https://api.opensubtitles.com/api/v1";
const USER_AGENT = "SelfHostedPlayer v1.0";
const TIMEOUT_MS = 20_000;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;

export interface SubtitleResult {
  fileId: number;
  name: string;
  title: string | null;
  downloads: number;
  fps: number | null;
  hearingImpaired: boolean;
  forced: boolean;
  translated: boolean;
}

export interface SubtitleSearch {
  query: string;
  language: string;
  year?: number | null;
  episode?: { season: number; number: number } | null;
}

interface Login {
  account: string;
  token: string;
  api: string;
  createdAt: number;
}

const globalForLogin = globalThis as typeof globalThis & { __nodeplayOpenSubtitles?: Login };

function credentials() {
  return {
    apiKey: getSecretSetting("opensubtitles_api_key"),
    username: getSetting("opensubtitles_username") ?? "",
    password: getSecretSetting("opensubtitles_password"),
  };
}

export function isConfigured(): boolean {
  return Object.values(credentials()).every(Boolean);
}

function apiBase(): string {
  return process.env.OPENSUBTITLES_API_URL || DEFAULT_API;
}

function isTrustedUrl(value: string): boolean {
  if (process.env.OPENSUBTITLES_API_URL) return true;
  try {
    const { protocol, hostname } = new URL(value);
    return protocol === "https:" && /(?:^|\.)opensubtitles\.(?:com|org)$/.test(hostname);
  } catch {
    return false;
  }
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new MediaError(503, "OpenSubtitles'a ulaşılamadı. Birazdan tekrar dene.");
  }
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: "application/json",
    "Api-Key": credentials().apiKey,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    ...extra,
  };
}

function failure(status: number): MediaError {
  if (status === 401 || status === 403) {
    return new MediaError(409, "OpenSubtitles API anahtarı kabul edilmedi. Yönetim panelinden kontrol et.");
  }
  if (status === 429) return new MediaError(429, "OpenSubtitles çok sık istek aldı. Birkaç saniye sonra tekrar dene.");
  return new MediaError(503, `OpenSubtitles şu an yanıt vermiyor (${status}).`);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  if (!body || typeof body !== "object") throw new MediaError(503, "OpenSubtitles anlaşılmayan bir yanıt verdi.");
  return body as Record<string, unknown>;
}

function requireConfigured(): void {
  if (!isConfigured()) {
    throw new MediaError(409, "Altyazı arama henüz kurulmadı. Yönetici, panelden OpenSubtitles bilgilerini girmeli.");
  }
}

interface RawResult {
  attributes?: {
    release?: string | null;
    download_count?: number;
    fps?: number;
    hearing_impaired?: boolean;
    foreign_parts_only?: boolean;
    ai_translated?: boolean;
    machine_translated?: boolean;
    feature_details?: {
      title?: string | null;
      movie_name?: string | null;
      season_number?: number | null;
      episode_number?: number | null;
    } | null;
    files?: { file_id?: number; file_name?: string | null }[];
  };
}

export async function searchSubtitles(search: SubtitleSearch): Promise<SubtitleResult[]> {
  requireConfigured();
  const { episode } = search;
  const params: Record<string, string> = {
    languages: search.language,
    query: search.query.toLowerCase(),
    type: episode ? "episode" : "movie",
    ...(episode ? { episode_number: String(episode.number), season_number: String(episode.season) } : {}),
    ...(search.year && !episode ? { year: String(search.year) } : {}),
  };
  const sorted = new URLSearchParams(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));
  const response = await request(`${apiBase()}/subtitles?${sorted}`, { headers: headers() });
  if (!response.ok) throw failure(response.status);
  const { data } = await readJson(response);

  const results = (Array.isArray(data) ? (data as RawResult[]) : []).flatMap(({ attributes }): SubtitleResult[] => {
    const files = attributes?.files ?? [];
    if (!attributes || files.length !== 1 || !Number.isSafeInteger(files[0].file_id)) return [];
    const feature = attributes.feature_details;
    const isOtherEpisode =
      episode &&
      ((feature?.season_number != null && feature.season_number !== episode.season) ||
        (feature?.episode_number != null && feature.episode_number !== episode.number));
    if (isOtherEpisode) return [];
    return [
      {
        fileId: files[0].file_id as number,
        name: attributes.release?.trim() || files[0].file_name?.trim() || "Adsız altyazı",
        title: feature?.movie_name ?? feature?.title ?? null,
        downloads: attributes.download_count ?? 0,
        fps: attributes.fps || null,
        hearingImpaired: attributes.hearing_impaired === true,
        forced: attributes.foreign_parts_only === true,
        translated: attributes.ai_translated === true || attributes.machine_translated === true,
      },
    ];
  });
  return results.sort(
    (a, b) => Number(a.translated) - Number(b.translated) || b.downloads - a.downloads,
  );
}

async function login(): Promise<Login & { dailyLimit: number | null }> {
  requireConfigured();
  const { apiKey, username, password } = credentials();
  const response = await request(`${apiBase()}/login`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ username, password }),
  });
  if (response.status === 400 || response.status === 401) {
    throw new MediaError(409, "OpenSubtitles kullanıcı adı, parola veya API anahtarı kabul edilmedi.");
  }
  if (!response.ok) throw failure(response.status);
  const body = await readJson(response);
  if (typeof body.token !== "string") throw new MediaError(503, "OpenSubtitles girişi tamamlanamadı.");

  const host = typeof body.base_url === "string" ? `https://${body.base_url}/api/v1` : null;
  const user = body.user as { allowed_downloads?: unknown } | undefined;
  const next: Login = {
    account: JSON.stringify([apiKey, username, password]),
    token: body.token,
    api: host && !process.env.OPENSUBTITLES_API_URL && isTrustedUrl(host) ? host : apiBase(),
    createdAt: Date.now(),
  };
  globalForLogin.__nodeplayOpenSubtitles = next;
  return { ...next, dailyLimit: typeof user?.allowed_downloads === "number" ? user.allowed_downloads : null };
}

export async function checkAccount(): Promise<{ dailyLimit: number | null }> {
  const { dailyLimit } = await login();
  return { dailyLimit };
}

async function currentLogin(): Promise<Login> {
  const known = globalForLogin.__nodeplayOpenSubtitles;
  const { apiKey, username, password } = credentials();
  const isValid =
    known?.account === JSON.stringify([apiKey, username, password]) && Date.now() - known.createdAt < TOKEN_TTL_MS;
  return isValid ? known : login();
}

export async function downloadSubtitle(fileId: number): Promise<{ data: Buffer; remaining: number | null }> {
  requireConfigured();
  const ask = ({ api, token }: Login) =>
    request(`${api}/download`, {
      method: "POST",
      headers: headers({ Authorization: `Bearer ${token}` }),
      body: JSON.stringify({ file_id: fileId, sub_format: "srt" }),
    });
  let response = await ask(await currentLogin());
  if (response.status === 401) response = await ask(await login());
  if (response.status === 406) {
    throw new MediaError(429, "Bugünkü OpenSubtitles indirme hakkı doldu. Yarın tekrar dene.");
  }
  if (!response.ok) throw failure(response.status);
  const body = await readJson(response);
  if (typeof body.link !== "string" || !isTrustedUrl(body.link)) {
    throw new MediaError(503, "OpenSubtitles indirme bağlantısı vermedi.");
  }

  const file = await request(body.link, { headers: { "User-Agent": USER_AGENT } });
  if (!file.ok || !file.body) throw failure(file.status);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of file.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_SUBTITLE_BYTES) break;
      chunks.push(chunk);
    }
  } catch {
    throw new MediaError(503, "Altyazı indirilirken bağlantı koptu.");
  }
  const data = Buffer.concat(chunks);
  if (size > MAX_SUBTITLE_BYTES || !data.includes("-->")) {
    throw new MediaError(503, "İndirilen dosya geçerli bir altyazı değil. Başka birini dene.");
  }
  return { data, remaining: typeof body.remaining === "number" ? body.remaining : null };
}
