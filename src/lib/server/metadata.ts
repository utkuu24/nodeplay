import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { JfPerson } from "@/lib/jellyfin/types";
import { getDbPath } from "@/lib/server/db";

export type StoredPerson = JfPerson & { ProfilePath?: string | null };

export interface OnlineEpisodeMetadata {
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  overview: string | null;
  premiereDate: string | null;
  rating: number | null;
  stillUrl: string | null;
}

export interface OnlineMetadata {
  title: string | null;
  originalTitle: string | null;
  overview: string | null;
  year: number | null;
  premiereDate: string | null;
  genres: string[];
  people: StoredPerson[];
  rating: number | null;
  officialRating: string | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  episodes?: OnlineEpisodeMetadata[];
  seasonPosters?: Map<number, string>;
}

const USER_AGENT = process.env.NODEPLAY_USER_AGENT || "NodePlay/1.0";
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const ALLOWED_IMAGE_HOSTS = new Set([
  "image.tmdb.org",
  "static.tvmaze.com",
  "m.media-amazon.com",
  "ia.media-imdb.com",
  "upload.wikimedia.org",
  "i.ytimg.com",
  "archive.org",
]);

function normalizeKey(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function stablePersonId(seed: string): string {
  return crypto.createHash("md5").update(`person\u0000${seed}`).digest("hex");
}

function stripHtml(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || null;
}

async function exists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false,
  );
}

async function fetchJson<T>(url: string, timeoutMs = 15_000): Promise<T | null> {
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export function isAllowedRemoteImageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_IMAGE_HOSTS.has(host) || host.endsWith(".archive.org");
  } catch {
    return false;
  }
}

export async function cacheRemoteImage(
  rawUrl: string | null | undefined,
  category = "remote",
): Promise<string | null> {
  if (!rawUrl || !isAllowedRemoteImageUrl(rawUrl)) return null;
  let ext = ".jpg";
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    if (pathname.endsWith(".png")) ext = ".png";
    else if (pathname.endsWith(".webp")) ext = ".webp";
  } catch {
    return null;
  }

  const hash = crypto.createHash("sha1").update(rawUrl).digest("hex");
  const target = path.join(path.dirname(getDbPath()), "cache", "images", category, `${hash}${ext}`);
  if (await exists(target)) return target;

  try {
    const response = await fetch(rawUrl, {
      headers: { "User-Agent": USER_AGENT },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (contentLength > MAX_IMAGE_BYTES) return null;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) return null;

    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, data);
    await fs.rename(temporary, target);
    return target;
  } catch {
    return null;
  }
}

interface ImdbSuggestionItem {
  id?: string;
  l?: string;
  q?: string;
  qid?: string;
  y?: number;
  s?: string;
  i?: { imageUrl?: string; width?: number; height?: number };
}

function scaleImdbPoster(url: string | undefined): string | null {
  if (!url) return null;
  return url.replace(/\._V1_.*\.(jpg|jpeg|png)$/i, "._V1_UX720_.$1");
}

function normalizeQueryText(title: string): string {
  return title
    .replace(/\s*-\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function searchImdb(
  query: string,
  kind: "movie" | "tv",
  year: number | null,
): Promise<ImdbSuggestionItem | null> {
  const clean = normalizeQueryText(query);
  if (!clean) return null;
  const searchStr = year ? `${clean} ${year}` : clean;
  const asciiFirst = normalizeKey(clean).replace(/[^a-z0-9]/g, "")[0] || "a";
  const url = `https://v3.sg.media-imdb.com/suggestion/${asciiFirst}/${encodeURIComponent(searchStr)}.json`;
  const data = await fetchJson<{ d?: ImdbSuggestionItem[] }>(url, 15_000);
  const candidates = data?.d ?? [];
  if (!candidates.length && year) {
    return searchImdb(clean, kind, null);
  }

  const allowedQids =
    kind === "movie"
      ? new Set(["movie", "tvMovie", "video"])
      : new Set(["tvSeries", "tvMiniSeries"]);

  const wanted = normalizeKey(clean);
  let best: { item: ImdbSuggestionItem; score: number } | null = null;

  for (const item of candidates) {
    if (!item.id?.startsWith("tt") || !item.l) continue;
    const isRightKind =
      (item.qid && allowedQids.has(item.qid)) ||
      (kind === "movie"
        ? /feature|tv movie/i.test(item.q ?? "")
        : /tv series|tv mini/i.test(item.q ?? ""));
    if (!isRightKind) continue;

    let score = 0;
    const candNorm = normalizeKey(item.l);
    if (candNorm === wanted) score += 100;
    else if (candNorm.includes(wanted) || wanted.includes(candNorm)) score += 45;
    if (year && item.y) {
      const diff = Math.abs(item.y - year);
      if (diff === 0) score += 60;
      else if (diff === 1) score += 30;
      else if (diff > 3) score -= 40;
    }
    if (item.i?.imageUrl) score += 15;
    if (!best || score > best.score) best = { item, score };
  }

  return best && best.score >= 0 ? best.item : null;
}

interface WikiSummary {
  type?: string;
  title?: string;
  extract?: string;
  thumbnail?: { source?: string };
  originalimage?: { source?: string };
}

async function fetchWikiSummary(
  lang: "tr" | "en",
  title: string,
  year: number | null,
  kindHint: string,
): Promise<{ title: string | null; overview: string | null; imageUrl: string | null } | null> {
  const clean = normalizeQueryText(title);
  if (!clean) return null;

  const sequelMatch = clean.match(/\b([2-9]|1\d)\b/);
  const wantedSequel = sequelMatch ? sequelMatch[1] : null;

  const searchQuery = [clean, year ? String(year) : "", kindHint].filter(Boolean).join(" ");
  const searchUrl =
    `https://${lang}.wikipedia.org/w/api.php?action=query&list=search` +
    `&srsearch=${encodeURIComponent(searchQuery)}&format=json&srlimit=5`;
  const search = await fetchJson<{ query?: { search?: { title: string; snippet?: string }[] } }>(
    searchUrl,
    15_000,
  );
  const hits = search?.query?.search ?? [];
  const wanted = normalizeKey(clean);
  const wantedWords = wanted.split(" ").filter((w) => w.length > 1);

  for (const hit of hits) {
    if (
      /anlam ayr[ıi]m[ıi]|disambiguation|video oyunu|video game|soundtrack|alb[üu]m|album|comics|çizgi roman|karakter|listesi|list of/i.test(
        hit.title,
      )
    ) {
      continue;
    }

    const hitBase = hit.title.replace(/\([^)]*\)/g, "").trim();
    const hitNorm = normalizeKey(hitBase);
    const hitSequel = hitBase.match(/\b([2-9]|1\d)\b/)?.[1] ?? null;

    if (wantedSequel !== hitSequel) continue;

    const matchesAllWords =
      wantedWords.length > 0 && wantedWords.every((w) => hitNorm.includes(w));
    const matchesWhole = hitNorm === wanted || hitNorm.includes(wanted) || wanted.includes(hitNorm);
    if (!matchesAllWords && !matchesWhole && lang === "en") continue;
    if (!matchesWhole && !matchesAllWords && !hit.title.toLowerCase().includes("film")) continue;

    const summaryUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
      hit.title.replace(/ /g, "_"),
    )}`;
    const summary = await fetchJson<WikiSummary>(summaryUrl, 15_000);
    if (!summary || summary.type !== "standard" || !summary.extract?.trim()) continue;
    const extract = summary.extract.trim();
    if (/may refer to:|şunları ifade edebilir|anlamına gelebilir/i.test(extract)) continue;

    const looksLikeFilm =
      /film|movie|sinema|animasyon|yönetmen|directed by|starring|başrol/i.test(extract) ||
      /\(film|\(\d{4} film/i.test(hit.title);
    if (!looksLikeFilm) continue;

    if (year) {
      const yearsInText = [...extract.matchAll(/\b(?:19|20)\d{2}\b/g)].map((m) => Number(m[0]));
      if (yearsInText.length > 0 && !yearsInText.some((y) => Math.abs(y - year) <= 1)) {
        continue;
      }
    }

    const imageUrl = summary.originalimage?.source ?? summary.thumbnail?.source ?? null;
    return {
      title: summary.title?.replace(/\s*\([^)]*(?:film|dizi|series)[^)]*\)$/i, "").trim() || null,
      overview: extract,
      imageUrl: isAllowedRemoteImageUrl(imageUrl) ? imageUrl : null,
    };
  }
  return null;
}

interface TvMazeShow {
  id: number;
  name?: string;
  genres?: string[];
  premiered?: string | null;
  rating?: { average?: number | null };
  image?: { medium?: string; original?: string } | null;
  summary?: string | null;
  _embedded?: {
    episodes?: {
      season?: number;
      number?: number | null;
      name?: string;
      airdate?: string | null;
      rating?: { average?: number | null };
      image?: { medium?: string; original?: string } | null;
      summary?: string | null;
    }[];
    cast?: {
      person?: { id?: number; name?: string; image?: { medium?: string; original?: string } | null };
      character?: { name?: string };
    }[];
  };
}

async function resolveTvMazeShow(title: string, year: number | null): Promise<TvMazeShow | null> {
  const clean = normalizeQueryText(title);
  if (!clean) return null;

  const search = await fetchJson<{ score?: number; show?: TvMazeShow }[]>(
    `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(clean)}`,
    10_000,
  );
  const wanted = normalizeKey(clean);
  let best: { show: TvMazeShow; score: number } | null = null;

  for (const entry of search ?? []) {
    if (!entry.show?.id || !entry.show.name) continue;
    const cand = normalizeKey(entry.show.name);
    let score = (entry.score ?? 0) * 10;
    if (cand === wanted) score += 120;
    else if (cand.startsWith(wanted) || wanted.startsWith(cand)) score += 60;
    else if (cand.includes(wanted) || wanted.includes(cand)) score += 30;
    const showYear = entry.show.premiered ? Number(entry.show.premiered.slice(0, 4)) : null;
    if (year && showYear) {
      if (Math.abs(showYear - year) <= 1) score += 40;
      else score -= 30;
    }
    if (!best || score > best.score) best = { show: entry.show, score };
  }

  let showId: number | null = best && best.score >= 55 ? best.show.id : null;
  if (!showId) {
    const imdbHit = await searchImdb(clean, "tv", year);
    if (imdbHit?.id) {
      const looked = await fetchJson<TvMazeShow>(
        `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbHit.id)}`,
        10_000,
      );
      if (looked?.id) showId = looked.id;
    }
  }
  if (!showId && best) {
    showId = best.show.id;
  }
  if (!showId) return null;

  return fetchJson<TvMazeShow>(
    `https://api.tvmaze.com/shows/${showId}?embed[]=episodes&embed[]=cast`,
    12_000,
  );
}

export async function fetchFreeShowMetadata(
  title: string,
  year: number | null,
): Promise<OnlineMetadata | null> {
  const show = await resolveTvMazeShow(title, year);
  if (!show) return null;

  const people: StoredPerson[] = [];
  const seenPeople = new Set<string>();
  for (const entry of show._embedded?.cast ?? []) {
    const name = entry.person?.name?.trim();
    if (!name || seenPeople.has(name)) continue;
    seenPeople.add(name);
    people.push({
      Id: stablePersonId(`tvmaze-${entry.person?.id ?? name}`),
      Name: name,
      Type: "Actor",
      Role: entry.character?.name?.trim() || null,
      ProfilePath: entry.person?.image?.medium ?? entry.person?.image?.original ?? null,
    });
    if (people.length >= 20) break;
  }

  const episodes: OnlineEpisodeMetadata[] = [];
  for (const ep of show._embedded?.episodes ?? []) {
    if (typeof ep.season !== "number" || typeof ep.number !== "number") continue;
    episodes.push({
      seasonNumber: ep.season,
      episodeNumber: ep.number,
      title: ep.name?.trim() || null,
      overview: stripHtml(ep.summary),
      premiereDate: ep.airdate || null,
      rating: ep.rating?.average ?? null,
      stillUrl: ep.image?.original ?? ep.image?.medium ?? null,
    });
  }

  const premiered = show.premiered || null;
  const posterUrl = show.image?.original ?? show.image?.medium ?? null;
  return {
    title: show.name?.trim() || null,
    originalTitle: show.name?.trim() || null,
    overview: stripHtml(show.summary),
    year: premiered ? Number(premiered.slice(0, 4)) || null : year,
    premiereDate: premiered,
    genres: show.genres ?? [],
    people,
    rating: show.rating?.average ?? null,
    officialRating: null,
    posterUrl,
    backdropUrl: posterUrl,
    episodes,
  };
}

export async function fetchFreeMovieMetadata(
  title: string,
  year: number | null,
): Promise<OnlineMetadata | null> {
  const imdb = await searchImdb(title, "movie", year);
  const effectiveYear = imdb?.y ?? year;
  const trQuery = title;
  const trWiki = await fetchWikiSummary("tr", trQuery, effectiveYear, "film");
  const enWiki =
    !trWiki?.overview && (imdb?.l || title)
      ? await fetchWikiSummary("en", imdb?.l ?? title, effectiveYear, "film")
      : null;

  if (!imdb && !trWiki && !enWiki) return null;

  const people: StoredPerson[] = (imdb?.s ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({
      Id: stablePersonId(`imdb-${name}`),
      Name: name,
      Type: "Actor",
      Role: null,
      ProfilePath: null,
    }));

  const posterUrl =
    scaleImdbPoster(imdb?.i?.imageUrl) ??
    trWiki?.imageUrl ??
    enWiki?.imageUrl ??
    null;

  return {
    title,
    originalTitle: imdb?.l ?? enWiki?.title ?? null,
    overview: trWiki?.overview ?? enWiki?.overview ?? null,
    year: effectiveYear ?? null,
    premiereDate: effectiveYear ? `${effectiveYear}-01-01` : null,
    genres: [],
    people,
    rating: null,
    officialRating: null,
    posterUrl,
    backdropUrl: null,
  };
}
