import { getDb } from "@/lib/server/db";
import { isAllowedRemoteImageUrl } from "@/lib/server/metadata";
import { resolveArchiveItem } from "@/lib/server/online-media";
import { buildRequestKey } from "@/lib/server/requests";
import { getSecretSetting } from "@/lib/server/secrets";

const USER_AGENT = process.env.NODEPLAY_USER_AGENT || "NodePlay/1.0";

export interface DiscoverItem {
  id: string;
  externalKey: string;
  source: "tmdb" | "imdb" | "tvmaze" | "archive";
  mediaType: "movie" | "tv";
  title: string;
  originalTitle: string | null;
  year: number | null;
  posterUrl: string | null;
  tmdbId: number | null;
  archiveId: string | null;
  requested: boolean;
}

export interface WatchProvider {
  name: string;
  type: "flatrate" | "free" | "ads" | "rent" | "buy";
  url: string;
}

export interface DiscoverAvailability {
  archiveStream: {
    identifier: string;
    title: string;
    streamUrl: string;
    archivePageUrl: string;
  } | null;
  providers: WatchProvider[];
  hasTmdbProviders: boolean;
  fallbackPlatformUrl: string;
}

function normalizeTitle(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = 8_000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...(init.headers as Record<string, string> | undefined),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function tmdbGet<T>(resource: string, params: Record<string, string> = {}): Promise<T | null> {
  const key = getSecretSetting("tmdb_api_key").trim();
  if (!key) return null;
  const url = new URL(`https://api.themoviedb.org/3/${resource}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (key.startsWith("ey")) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  return fetchJson<T>(url.toString(), { headers }, 8_000);
}

interface TmdbMultiHit {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
}

async function searchTmdb(term: string): Promise<Omit<DiscoverItem, "requested">[]> {
  const data = await tmdbGet<{ results?: TmdbMultiHit[] }>("search/multi", {
    query: term,
    language: "tr-TR",
    include_adult: "false",
  });
  const out: Omit<DiscoverItem, "requested">[] = [];
  for (const hit of data?.results ?? []) {
    if (hit.media_type !== "movie" && hit.media_type !== "tv") continue;
    const title = (hit.title || hit.name || "").trim();
    if (!title) continue;
    const rawDate = hit.release_date || hit.first_air_date || "";
    const year = /^\d{4}/.test(rawDate) ? Number(rawDate.slice(0, 4)) : null;
    const posterUrl = hit.poster_path ? `https://image.tmdb.org/t/p/w342${hit.poster_path}` : null;
    const mediaType = hit.media_type;
    out.push({
      id: `tmdb:${mediaType}:${hit.id}`,
      externalKey: buildRequestKey(mediaType, title, year),
      source: "tmdb",
      mediaType,
      title,
      originalTitle: (hit.original_title || hit.original_name || null)?.trim() || null,
      year,
      posterUrl: isAllowedRemoteImageUrl(posterUrl) ? posterUrl : null,
      tmdbId: hit.id,
      archiveId: null,
    });
    if (out.length >= 10) break;
  }
  return out;
}

interface ImdbHit {
  id?: string;
  l?: string;
  q?: string;
  qid?: string;
  y?: number;
  i?: { imageUrl?: string };
}

async function searchImdbMulti(term: string): Promise<Omit<DiscoverItem, "requested">[]> {
  const asciiFirst = normalizeTitle(term).replace(/[^a-z0-9]/g, "")[0] || "a";
  const url = `https://v3.sg.media-imdb.com/suggestion/${asciiFirst}/${encodeURIComponent(term)}.json`;
  const data = await fetchJson<{ d?: ImdbHit[] }>(url, {}, 7_000);
  const out: Omit<DiscoverItem, "requested">[] = [];

  for (const item of data?.d ?? []) {
    if (!item.id?.startsWith("tt") || !item.l) continue;
    const qid = item.qid ?? "";
    const isMovie = qid === "movie" || qid === "tvMovie" || /feature|tv movie/i.test(item.q ?? "");
    const isTv = qid === "tvSeries" || qid === "tvMiniSeries" || /tv series|tv mini/i.test(item.q ?? "");
    if (!isMovie && !isTv) continue;
    const mediaType: "movie" | "tv" = isMovie ? "movie" : "tv";
    const year = typeof item.y === "number" && item.y > 1880 ? item.y : null;
    const scaled = item.i?.imageUrl
      ? item.i.imageUrl.replace(/\._V1_.*\.(jpg|jpeg|png)$/i, "._V1_UX360_.$1")
      : null;
    out.push({
      id: `imdb:${item.id}`,
      externalKey: buildRequestKey(mediaType, item.l, year),
      source: "imdb",
      mediaType,
      title: item.l.trim(),
      originalTitle: item.l.trim(),
      year,
      posterUrl: isAllowedRemoteImageUrl(scaled) ? scaled : null,
      tmdbId: null,
      archiveId: null,
    });
    if (out.length >= 8) break;
  }
  return out;
}

interface ArchiveSearchDoc {
  identifier?: string;
  title?: string | string[];
  year?: string | number;
}

async function searchArchiveMovies(
  term: string,
  rows = 4
): Promise<Omit<DiscoverItem, "requested">[]> {
  const safeTerm = term.replace(/["\\():[\]{}^~*?!]/g, " ").trim();
  if (!safeTerm) return [];
  const q = `title:("${safeTerm}") AND mediatype:(movies) AND format:(MPEG4 OR h.264 OR "Web Video")`;
  const url =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}` +
    `&fl[]=identifier&fl[]=title&fl[]=year&sort[]=downloads+desc&rows=${rows}&page=1&output=json`;
  const data = await fetchJson<{ response?: { docs?: ArchiveSearchDoc[] } }>(url, {}, 7_000);
  const out: Omit<DiscoverItem, "requested">[] = [];
  for (const doc of data?.response?.docs ?? []) {
    const id = doc.identifier?.trim();
    const title = Array.isArray(doc.title) ? doc.title[0]?.trim() : doc.title?.trim();
    if (!id || !title || !/^[A-Za-z0-9._-]{1,120}$/.test(id)) continue;
    const yearNum = Number(doc.year);
    const year = Number.isInteger(yearNum) && yearNum >= 1880 && yearNum <= 2100 ? yearNum : null;
    out.push({
      id: `archive:${id}`,
      externalKey: buildRequestKey("movie", title, year),
      source: "archive",
      mediaType: "movie",
      title,
      originalTitle: title,
      year,
      posterUrl: `https://archive.org/services/img/${encodeURIComponent(id)}`,
      tmdbId: null,
      archiveId: id,
    });
  }
  return out;
}

function loadLocalLibraryKeys(): { title: string; original: string | null; year: number | null; mediaType: "movie" | "tv" }[] {
  const rows = getDb()
    .prepare("SELECT title, original_title, year, type FROM media_items WHERE type IN ('Movie', 'Series')")
    .all() as unknown as { title: string; original_title: string | null; year: number | null; type: string }[];
  return rows.map((r) => ({
    title: normalizeTitle(r.title),
    original: r.original_title ? normalizeTitle(r.original_title) : null,
    year: r.year,
    mediaType: r.type === "Series" ? "tv" : "movie",
  }));
}

function isAlreadyInLibrary(
  item: { title: string; originalTitle: string | null; year: number | null; mediaType: "movie" | "tv" },
  local: ReturnType<typeof loadLocalLibraryKeys>
): boolean {
  const t1 = normalizeTitle(item.title);
  const t2 = item.originalTitle ? normalizeTitle(item.originalTitle) : null;
  return local.some((entry) => {
    if (entry.mediaType !== item.mediaType) return false;
    const titleMatches =
      entry.title === t1 ||
      (t2 !== null && entry.title === t2) ||
      (entry.original !== null && (entry.original === t1 || (t2 !== null && entry.original === t2)));
    if (!titleMatches) return false;
    if (entry.year && item.year) return Math.abs(entry.year - item.year) <= 1;
    return true;
  });
}

export async function searchMissingMedia(term: string, userId: string): Promise<DiscoverItem[]> {
  const clean = term.trim().slice(0, 120);
  if (clean.length < 2) return [];

  const hasTmdb = getSecretSetting("tmdb_api_key").trim().length > 0;
  const [tmdbHits, imdbHits, archiveHits] = await Promise.all([
    hasTmdb ? searchTmdb(clean) : Promise.resolve([]),
    hasTmdb ? Promise.resolve([]) : searchImdbMulti(clean),
    searchArchiveMovies(clean, 4),
  ]);

  const combined = [...tmdbHits, ...imdbHits, ...archiveHits];
  const local = loadLocalLibraryKeys();

  const userRequestedKeys = new Set(
    (
      getDb()
        .prepare(
          `SELECT r.external_key
           FROM media_requests r
           INNER JOIN media_request_votes v ON v.request_id = r.id
           WHERE v.user_id = ?`
        )
        .all(userId) as unknown as { external_key: string }[]
    ).map((r) => r.external_key)
  );

  const deduped = new Map<string, DiscoverItem>();
  for (const hit of combined) {
    if (isAlreadyInLibrary(hit, local)) continue;
    const key = `${hit.mediaType}:${normalizeTitle(hit.title)}:${hit.year ?? ""}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, {
        ...hit,
        requested: userRequestedKeys.has(hit.externalKey),
      });
    } else if (!existing.archiveId && hit.archiveId) {
      existing.archiveId = hit.archiveId;
    }
  }

  return [...deduped.values()].slice(0, 12);
}

interface TmdbWatchProviderResponse {
  results?: {
    TR?: {
      link?: string;
      flatrate?: { provider_name: string }[];
      free?: { provider_name: string }[];
      ads?: { provider_name: string }[];
      rent?: { provider_name: string }[];
      buy?: { provider_name: string }[];
    };
  };
}

export async function checkMediaAvailability(input: {
  title: string;
  year: number | null;
  mediaType: "movie" | "tv";
  tmdbId: number | null;
  archiveId: string | null;
}): Promise<DiscoverAvailability> {
  const cleanTitle = input.title.trim().slice(0, 150);
  const fallbackPlatformUrl = `https://www.justwatch.com/tr/arama?q=${encodeURIComponent(cleanTitle)}`;

  const archivePromise = (async () => {
    let targetId = input.archiveId;
    if (!targetId && input.mediaType === "movie") {
      const hits = await searchArchiveMovies(cleanTitle, 3);
      const wanted = normalizeTitle(cleanTitle);
      const match = hits.find((hit) => {
        const cand = normalizeTitle(hit.title);
        const sameTitle = cand === wanted;
        const yearOk = !input.year || !hit.year || Math.abs(hit.year - input.year) <= 1;
        return sameTitle && yearOk;
      });
      targetId = match?.archiveId ?? null;
    }
    if (!targetId) return null;
    const resolved = await resolveArchiveItem(targetId);
    if (!resolved) return null;
    return {
      identifier: resolved.externalId,
      title: resolved.title,
      streamUrl: resolved.embedOrStreamUrl,
      archivePageUrl: `https://archive.org/details/${encodeURIComponent(resolved.externalId)}`,
    };
  })();

  const providersPromise = (async (): Promise<{ providers: WatchProvider[]; hasTmdbProviders: boolean }> => {
    const hasTmdb = getSecretSetting("tmdb_api_key").trim().length > 0;
    if (!hasTmdb) return { providers: [], hasTmdbProviders: false };

    let resolvedTmdbId = input.tmdbId;
    if (!resolvedTmdbId) {
      const search = await tmdbGet<{ results?: { id: number }[] }>(`search/${input.mediaType}`, {
        query: cleanTitle,
        language: "tr-TR",
        ...(input.year
          ? { [input.mediaType === "movie" ? "year" : "first_air_date_year"]: String(input.year) }
          : {}),
      });
      resolvedTmdbId = search?.results?.[0]?.id ?? null;
    }
    if (!resolvedTmdbId) return { providers: [], hasTmdbProviders: true };

    const data = await tmdbGet<TmdbWatchProviderResponse>(
      `${input.mediaType}/${resolvedTmdbId}/watch/providers`
    );
    const tr = data?.results?.TR;
    if (!tr) return { providers: [], hasTmdbProviders: true };

    const link =
      typeof tr.link === "string" && tr.link.startsWith("https://")
        ? tr.link
        : fallbackPlatformUrl;

    const providers: WatchProvider[] = [];
    const seen = new Set<string>();
    const add = (list: { provider_name: string }[] | undefined, type: WatchProvider["type"]) => {
      for (const entry of list ?? []) {
        const name = entry.provider_name?.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        providers.push({ name, type, url: link });
      }
    };
    add(tr.free, "free");
    add(tr.ads, "ads");
    add(tr.flatrate, "flatrate");
    add(tr.rent, "rent");
    add(tr.buy, "buy");

    return { providers: providers.slice(0, 8), hasTmdbProviders: true };
  })();

  const [archiveStream, { providers, hasTmdbProviders }] = await Promise.all([
    archivePromise,
    providersPromise,
  ]);

  return {
    archiveStream,
    providers,
    hasTmdbProviders,
    fallbackPlatformUrl,
  };
}
