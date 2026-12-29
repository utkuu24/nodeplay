import crypto from "node:crypto";
import path from "node:path";
import type { NextRequest } from "next/server";
import type {
  JfItem,
  JfItemsResponse,
  JfMediaSource,
  JfMediaStream,
  JfPlaybackInfo,
  JfUserItemData,
} from "@/lib/jellyfin/types";
import { extractDeviceType, resolveRequestAuthDetailed, type ResolvedRequestAuth } from "@/lib/server/auth";
import {
  getDb,
  getDbPath,
  getPublicServerInfo,
  getServerInfo,
  NODEPLAY_SERVER_ID,
  type LibraryRow,
  type MediaItemRow,
  type SQLInputValue,
} from "@/lib/server/db";
import { MAX_JSON_BODY_BYTES, readJsonBody } from "@/lib/server/security";
import {
  cacheTmdbImage,
  getItemRow,
  normalizeText,
  parseJson,
  startScan,
  type StoredPerson,
} from "@/lib/server/scanner";
import {
  chooseTracks,
  correctedLanguage,
  folderTurkishTracks,
  turkishTracks,
  withAudioLanguage,
} from "@/lib/server/languages";
import { downloadedSubtitles, withRemovable } from "@/lib/server/subtitles";
import { recordViewing } from "@/lib/server/watch-history";
import { ensureWatcherStarted } from "@/lib/server/watcher";
import {
  buildMasterPlaylist,
  buildMediaPlaylist,
  createPlaySessionId,
  findSession,
  getInitSegment,
  getResizedImage,
  getSegment,
  getSubtitleVtt,
  MediaError,
  noteActivity,
  openHlsSession,
  prepareRemux,
  serveFile,
  stopSession,
  streamAudioTranscode,
  touchSession,
} from "@/lib/server/transcoder";

type RouteContext = { params: Promise<{ path: string[] }> };

const TICKS_PER_SECOND = 10_000_000;
const NO_STORE = { "Cache-Control": "no-store" } as const;
const VIDEO_TYPES = ["Movie", "Episode", "Video", "MusicVideo"];
const FOLDER_TYPES = new Set(["Series", "Season", "MusicAlbum", "MusicArtist"]);

const MIN_RESUME_RATIO = 0.05;
const MAX_RESUME_RATIO = 0.9;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function noContent(): Response {
  return new Response(null, { status: 204, headers: NO_STORE });
}

function notFound(): MediaError {
  return new MediaError(404, "İçerik bulunamadı.");
}

class Query {
  private readonly values = new Map<string, string>();

  constructor(params: URLSearchParams) {
    for (const [key, value] of params) {
      const name = key.toLowerCase();
      const previous = this.values.get(name);
      this.values.set(name, previous === undefined ? value : `${previous},${value}`);
    }
  }

  text(name: string): string | undefined {
    return this.values.get(name.toLowerCase())?.trim() || undefined;
  }

  list(name: string): string[] {
    return (this.text(name) ?? "")
      .split(/[,|]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  number(name: string): number | undefined {
    const value = this.text(name);
    const parsed = value === undefined ? NaN : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  flag(name: string): boolean | undefined {
    const value = this.text(name)?.toLowerCase();
    return value === undefined ? undefined : value === "true" || value === "1";
  }
}

interface ProgressColumns {
  position_ticks: number | null;
  is_played: number | null;
  is_favorite: number | null;
  play_count: number | null;
  last_played_at: string | null;
}

type ItemRow = MediaItemRow & ProgressColumns;

type ItemDto = JfItem & {
  Artists?: string[];
  ArtistItems?: { Id: string; Name: string }[];
  AlbumArtist?: string;
  Album?: string;
  AlbumId?: string;
  AlbumPrimaryImageTag?: string;
};

const PROGRESS_COLUMNS =
  "p.position_ticks, p.is_played, p.is_favorite, p.play_count, p.last_played_at";
const FROM_ITEMS =
  "FROM media_items m LEFT JOIN playback_progress p ON p.item_id = m.id AND p.user_id = ?";

function selectItems(userId: string, where: string, ...params: SQLInputValue[]): ItemRow[] {
  return getDb()
    .prepare(`SELECT m.*, ${PROGRESS_COLUMNS} ${FROM_ITEMS} WHERE ${where}`)
    .all(userId, ...params) as unknown as ItemRow[];
}

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ");

function chunk<T>(values: readonly T[], size = 500): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
    values.slice(i * size, (i + 1) * size),
  );
}

function itemsByIds(userId: string, ids: readonly string[]): ItemRow[] {
  const rows = new Map<string, ItemRow>();
  for (const part of chunk([...new Set(ids)])) {
    for (const row of selectItems(userId, `m.id IN (${placeholders(part)})`, ...part)) rows.set(row.id, row);
  }
  return ids.map((id) => rows.get(id)).filter((row): row is ItemRow => row !== undefined);
}

function requireItem(id: string): MediaItemRow {
  const row = getItemRow(id);
  if (!row) throw notFound();
  return row;
}

function imageTag(imagePath: string, updatedAt: string): string {
  return crypto.createHash("md5").update(`${imagePath}\u0000${updatedAt}`).digest("hex");
}

interface FolderCounts {
  total: number;
  played: number;
}

function folderCounts(userId: string, rows: readonly MediaItemRow[]): Map<string, FolderCounts> {
  const counts = new Map<string, FolderCounts>();
  const groups = [
    { type: "Series", column: "series_id", child: "Episode" },
    { type: "Season", column: "season_id", child: "Episode" },
    { type: "MusicAlbum", column: "parent_id", child: "Audio" },
  ];
  for (const { type, column, child } of groups) {
    const ids = rows.filter((row) => row.type === type).map((row) => row.id);
    for (const part of chunk(ids)) {
      const found = getDb()
        .prepare(
          `SELECT m.${column} AS id, COUNT(*) AS total, SUM(COALESCE(p.is_played, 0)) AS played
           ${FROM_ITEMS} WHERE m.type = ? AND m.${column} IN (${placeholders(part)}) GROUP BY m.${column}`,
        )
        .all(userId, child, ...part) as unknown as (FolderCounts & { id: string })[];
      for (const { id, total, played } of found) counts.set(id, { total, played });
    }
  }
  return counts;
}

function userData(row: ItemRow, counts?: FolderCounts): JfUserItemData {
  const data: JfUserItemData = {
    ItemId: row.id,
    Key: row.id,
    PlaybackPositionTicks: row.position_ticks ?? 0,
    PlayCount: row.play_count ?? 0,
    IsFavorite: Boolean(row.is_favorite),
    LastPlayedDate: row.last_played_at,
    Played: Boolean(row.is_played),
  };
  if (FOLDER_TYPES.has(row.type)) {
    const { total, played } = counts ?? { total: 0, played: 0 };
    data.Played = total > 0 && played === total;
    data.UnplayedItemCount = total - played;
    data.PlayedPercentage = total ? (played / total) * 100 : 0;
  } else if (row.runtime_ticks && data.PlaybackPositionTicks) {
    data.PlayedPercentage = Math.min(100, (data.PlaybackPositionTicks / row.runtime_ticks) * 100);
  }
  return data;
}

function publicSource(source: JfMediaSource): JfMediaSource {
  return {
    ...source,
    Path: null,
    MediaStreams: source.MediaStreams?.map((stream) => ({ ...stream, Path: undefined })),
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: true,
  };
}

function mediaSources(row: MediaItemRow): JfMediaSource[] {
  return parseJson<JfMediaSource[]>(row.media_sources_json, []);
}

interface DtoOptions {
  detailed?: boolean;
  withSources?: boolean;
}

function toDtos(userId: string, rows: readonly ItemRow[], options: DtoOptions = {}): ItemDto[] {
  const awaitingApproval = Boolean(
    (
      getDb()
        .prepare("SELECT awaiting_approval FROM users WHERE id = ? LIMIT 1")
        .get(userId) as unknown as { awaiting_approval: string | null } | undefined
    )?.awaiting_approval,
  );
  const parents = new Map<string, MediaItemRow>();
  const loadParents = (ids: (string | null)[]) => {
    const missing = ids.filter((id): id is string => id !== null && !parents.has(id));
    for (const row of itemsByIds(userId, missing)) parents.set(row.id, row);
  };
  loadParents(rows.flatMap((row) => [row.parent_id, row.series_id, row.season_id]));
  loadParents(rows.map((row) => (row.parent_id ? (parents.get(row.parent_id)?.parent_id ?? null) : null)));
  const counts = folderCounts(userId, rows);
  const folderTracks = folderTurkishTracks(rows);

  return rows.map((row) => {
    const people = parseJson<StoredPerson[]>(row.people_json, []);
    const isFolder = FOLDER_TYPES.has(row.type);
    const count = counts.get(row.id);
    const dto: ItemDto = {
      Id: row.id,
      Name: row.title,
      ServerId: NODEPLAY_SERVER_ID,
      OriginalTitle: row.original_title,
      SortName: sortName(row.title),
      Type: row.type,
      MediaType: isFolder ? null : row.type === "Audio" ? "Audio" : "Video",
      IsFolder: isFolder,
      ParentId: row.parent_id ?? row.library_id,
      Overview: row.overview,
      ProductionYear: row.year,
      PremiereDate: row.premiere_date,
      DateCreated: row.created_at,
      IndexNumber: row.index_number,
      ParentIndexNumber: row.parent_index_number,
      RunTimeTicks: row.runtime_ticks || null,
      Genres: parseJson<string[]>(row.genres_json, []),
      CommunityRating: row.community_rating,
      OfficialRating: row.official_rating,
      Container: row.container,
      ImageTags: row.poster_path ? { Primary: imageTag(row.poster_path, row.updated_at) } : {},
      BackdropImageTags: row.backdrop_path ? [imageTag(row.backdrop_path, row.updated_at)] : [],
      UserData: userData(row, count),
      ...(!awaitingApproval &&
      row.source_kind &&
      row.source_url &&
      (row.source_kind === "youtube" || row.source_kind === "archive")
        ? { OnlineSource: { Kind: row.source_kind, Url: row.source_url } }
        : {}),
    };
    if (count) dto.ChildCount = dto.RecursiveItemCount = count.total;

    const language =
      row.audio_language ??
      parents.get(row.season_id ?? "")?.audio_language ??
      parents.get(row.series_id ?? "")?.audio_language ??
      null;
    const turkish = isFolder
      ? folderTracks.get(row.id)
      : row.type === "Audio"
        ? undefined
        : turkishTracks(mediaSources(row)[0], language);
    dto.HasTurkishAudio = turkish?.audio ?? false;
    dto.HasTurkishSubtitles = turkish?.subtitles ?? false;

    const series = row.series_id ? parents.get(row.series_id) : undefined;
    if (series) {
      dto.SeriesId = series.id;
      dto.SeriesName = series.title;
      if (series.poster_path) dto.SeriesPrimaryImageTag = imageTag(series.poster_path, series.updated_at);
      if (series.backdrop_path) {
        dto.ParentBackdropItemId = series.id;
        dto.ParentBackdropImageTags = [imageTag(series.backdrop_path, series.updated_at)];
      }
    }
    if (row.season_id) {
      dto.SeasonId = row.season_id;
      dto.SeasonName = parents.get(row.season_id)?.title;
    }

    const parent = row.parent_id ? parents.get(row.parent_id) : undefined;
    if (row.type === "Audio") {
      const artists = people.filter((person) => person.Type === "Artist");
      dto.Artists = artists.map((person) => person.Name);
      dto.ArtistItems = artists.map(({ Id, Name }) => ({ Id, Name }));
      if (parent) {
        dto.Album = parent.title;
        dto.AlbumId = parent.id;
        dto.AlbumArtist = parents.get(parent.parent_id ?? "")?.title;
        if (parent.poster_path) dto.AlbumPrimaryImageTag = imageTag(parent.poster_path, parent.updated_at);
      }
    } else if (row.type === "MusicAlbum" && parent) {
      dto.AlbumArtist = parent.title;
      dto.Artists = [parent.title];
      dto.ArtistItems = [{ Id: parent.id, Name: parent.title }];
    }

    if (options.withSources && row.media_sources_json) {
      dto.MediaSources = mediaSources(row).map((source) => publicSource(withAudioLanguage(source, language)));
      const streams = dto.MediaSources[0]?.MediaStreams ?? [];
      dto.MediaStreams = streams;
      dto.HasSubtitles = streams.some((stream) => stream.Type === "Subtitle");
      const video = streams.find((stream) => stream.Type === "Video");
      if (video) {
        dto.Width = video.Width;
        dto.Height = video.Height;
        dto.IsHD = (video.Width ?? 0) >= 1200;
      }
    }
    if (options.detailed) {
      const shown = people.length ? people : parseJson<StoredPerson[]>(series?.people_json, []);
      dto.People = shown
        .filter((person) => person.Type !== "Artist")
        .map(({ ProfilePath, ...person }) => ({
          ...person,
          PrimaryImageTag: ProfilePath ? imageTag(ProfilePath, "") : null,
        }));
      if (!dto.Genres?.length && series) dto.Genres = parseJson<string[]>(series.genres_json, []);
    }
    return dto;
  });
}

function itemsResponse(items: JfItem[], total = items.length, startIndex = 0): Response {
  return json({ Items: items, TotalRecordCount: total, StartIndex: startIndex } satisfies JfItemsResponse);
}

function libraryDto(library: LibraryRow): JfItem {
  const cover = libraryCover(library.id);
  const tag = cover ? imageTag(cover, "") : null;
  return {
    Id: library.id,
    Name: library.name,
    ServerId: NODEPLAY_SERVER_ID,
    Type: "CollectionFolder",
    CollectionType: library.collection_type,
    IsFolder: true,
    DateCreated: library.created_at,
    ImageTags: tag ? { Primary: tag } : {},
    BackdropImageTags: tag ? [tag] : [],
  };
}

function libraryCover(libraryId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(backdrop_path, poster_path) AS cover FROM media_items
       WHERE library_id = ? AND type IN ('Movie', 'Series', 'MusicAlbum')
         AND COALESCE(backdrop_path, poster_path) IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(libraryId);
  return typeof row?.cover === "string" ? row.cover : null;
}

function getLibrary(id: string): LibraryRow | null {
  const row = getDb().prepare("SELECT * FROM libraries WHERE id = ?").get(id);
  return (row as unknown as LibraryRow | undefined) ?? null;
}

function findPerson(id: string): StoredPerson | null {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const row = getDb()
    .prepare("SELECT people_json FROM media_items WHERE instr(people_json, ?) > 0 LIMIT 1")
    .get(`"Id":"${id}"`);
  const people = parseJson<StoredPerson[]>(row?.people_json as string | undefined, []);
  return people.find((person) => person.Id === id && person.Type !== "Artist") ?? null;
}

function personDto(person: StoredPerson): JfItem {
  return {
    Id: person.Id,
    Name: person.Name,
    ServerId: NODEPLAY_SERVER_ID,
    Type: "Person",
    ImageTags: person.ProfilePath ? { Primary: imageTag(person.ProfilePath, "") } : {},
    BackdropImageTags: [],
  };
}

const collator = new Intl.Collator("tr", { numeric: true, sensitivity: "base" });

function sortName(title: string): string {
  return title.replace(/^(?:the|an?)\s+(?=\S)/i, "");
}

type SortValue = string | number | null;

const SORT_KEYS: Partial<Record<string, (row: ItemRow) => SortValue>> = {
  sortname: (row) => sortName(row.title),
  name: (row) => row.title,
  datecreated: (row) => row.created_at,
  datelastcontentadded: (row) => row.created_at,
  dateplayed: (row) => row.last_played_at,
  playcount: (row) => row.play_count ?? 0,
  productionyear: (row) => row.year,
  premieredate: (row) => row.premiere_date ?? (row.year ? String(row.year) : null),
  communityrating: (row) => row.community_rating,
  officialrating: (row) => row.official_rating,
  runtime: (row) => row.runtime_ticks,
  indexnumber: (row) => row.index_number,
  parentindexnumber: (row) => row.parent_index_number,
};

function sortRows(rows: ItemRow[], sortBy: string[], sortOrder: string[]): ItemRow[] {
  if (sortBy.some((key) => key.toLowerCase() === "random")) {
    for (let i = rows.length - 1; i > 0; i -= 1) {
      const j = crypto.randomInt(i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    return rows;
  }
  const criteria = sortBy.flatMap((key, i) => {
    const read = SORT_KEYS[key.toLowerCase()];
    const order = sortOrder[i] ?? sortOrder.at(-1);
    return read ? [{ read, direction: order?.toLowerCase() === "descending" ? -1 : 1 }] : [];
  });
  return rows.sort((a, b) => {
    for (const { read, direction } of criteria) {
      const left = read(a);
      const right = read(b);
      if (left === right) continue;
      if (left === null) return 1;
      if (right === null) return -1;
      const result =
        typeof left === "number" && typeof right === "number"
          ? left - right
          : collator.compare(String(left), String(right));
      if (result) return result * direction;
    }
    return 0;
  });
}

const DESCENDANTS_SQL = `(m.series_id = ? OR m.season_id = ? OR m.parent_id = ?
  OR m.parent_id IN (SELECT id FROM media_items WHERE parent_id = ?))`;

function listItems(userId: string, query: Query): Response {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const add = (sql: string, ...values: SQLInputValue[]) => {
    where.push(sql);
    params.push(...values);
  };
  const addList = (column: string, values: string[], negate = false) => {
    if (values.length) add(`${column} ${negate ? "NOT " : ""}IN (${placeholders(values)})`, ...values);
  };

  const parentId = query.text("ParentId");
  const types = query.list("IncludeItemTypes");
  const searchTerm = normalizeText(query.text("SearchTerm") ?? "");
  const ids = query.list("Ids");
  const artistIds = [...query.list("ArtistIds"), ...query.list("AlbumArtistIds")];
  const personIds = query.list("PersonIds");
  const recursive =
    query.flag("Recursive") ?? Boolean(searchTerm || ids.length || artistIds.length || personIds.length);

  if (parentId) {
    if (getLibrary(parentId)) {
      add("m.library_id = ?", parentId);
      if (!recursive) add("m.parent_id IS NULL");
    } else if (recursive) {
      add(DESCENDANTS_SQL, parentId, parentId, parentId, parentId);
    } else {
      add("m.parent_id = ?", parentId);
    }
  } else if (!recursive) {
    const views = libraryViews();
    return itemsResponse(views);
  }

  addList("m.type", types);
  addList("m.type", query.list("ExcludeItemTypes"), true);
  addList("m.id", ids);
  const years = query.list("Years").map(Number).filter(Number.isInteger);
  if (years.length) add(`m.year IN (${placeholders(years)})`, ...years);
  if (artistIds.length) {
    const list = placeholders(artistIds);
    add(
      `(m.parent_id IN (${list}) OR m.parent_id IN (SELECT id FROM media_items WHERE parent_id IN (${list})))`,
      ...artistIds,
      ...artistIds,
    );
  }
  for (const personId of personIds) add("instr(m.people_json, ?) > 0", `"Id":"${personId}"`);
  const mediaTypes = query.list("MediaTypes").map((type) => type.toLowerCase());
  if (mediaTypes.length) {
    const wanted = [
      ...(mediaTypes.includes("video") ? VIDEO_TYPES : []),
      ...(mediaTypes.includes("audio") ? ["Audio"] : []),
    ];
    add(wanted.length ? `m.type IN (${placeholders(wanted)})` : "0", ...wanted);
  }

  const filters = new Set(query.list("Filters").map((filter) => filter.toLowerCase()));
  const isFavorite = query.flag("IsFavorite") ?? (filters.has("isfavorite") ? true : undefined);
  if (isFavorite !== undefined) add("COALESCE(p.is_favorite, 0) = ?", isFavorite ? 1 : 0);
  if (filters.has("isresumable")) add("p.position_ticks > 0");
  const isPlayed =
    query.flag("IsPlayed") ??
    (filters.has("isplayed") ? true : filters.has("isunplayed") ? false : undefined);

  let rows = selectItems(userId, where.length ? where.join(" AND ") : "1", ...params);

  if (isPlayed !== undefined) {
    const counts = folderCounts(userId, rows);
    rows = rows.filter((row) => userData(row, counts.get(row.id)).Played === isPlayed);
  }
  const genres = query.list("Genres").map(normalizeText);
  if (genres.length) {
    rows = rows.filter((row) =>
      parseJson<string[]>(row.genres_json, []).some((genre) => genres.includes(normalizeText(genre))),
    );
  }
  const prefix = normalizeText(query.text("NameStartsWith") ?? "");
  if (prefix) rows = rows.filter((row) => normalizeText(sortName(row.title)).startsWith(prefix));

  const sortBy = query.list("SortBy");
  if (searchTerm) {
    const matches = rows.flatMap((row) => {
      const names = [row.title, row.original_title ?? ""].map(normalizeText);
      if (!names.some((name) => name.includes(searchTerm))) return [];
      return [{ row, isPrefix: names.some((name) => name.startsWith(searchTerm)) }];
    });
    rows = sortRows(matches.filter((m) => m.isPrefix).map((m) => m.row), ["SortName"], []).concat(
      sortRows(matches.filter((m) => !m.isPrefix).map((m) => m.row), ["SortName"], []),
    );
  }
  if (sortBy.length) rows = sortRows(rows, sortBy, query.list("SortOrder"));
  else if (!searchTerm && !ids.length) {
    rows = sortRows(rows, ["ParentIndexNumber", "IndexNumber", "SortName"], []);
  }

  const startIndex = Math.max(0, Math.trunc(query.number("StartIndex") ?? 0));
  const limit = query.number("Limit");
  const page = rows.slice(startIndex, limit === undefined ? undefined : startIndex + Math.max(0, limit));
  return itemsResponse(toDtos(userId, page, listOptions(query)), rows.length, startIndex);
}

function listOptions(query: Query): DtoOptions {
  const fields = query.list("Fields").map((field) => field.toLowerCase());
  return {
    withSources: fields.includes("mediasources") || fields.includes("mediastreams"),
    detailed: fields.includes("people"),
  };
}

function libraryViews(): JfItem[] {
  const rows = getDb().prepare("SELECT * FROM libraries ORDER BY created_at, name").all();
  return (rows as unknown as LibraryRow[]).map(libraryDto);
}

function resumeItems(userId: string, query: Query): Response {
  const rows = selectItems(
    userId,
    `p.position_ticks > 0 AND p.is_played = 0 AND m.type IN (${placeholders(VIDEO_TYPES)})
     ORDER BY p.last_played_at DESC LIMIT ?`,
    ...VIDEO_TYPES,
    limitOf(query, 12),
  );
  return itemsResponse(toDtos(userId, rows, listOptions(query)));
}

function limitOf(query: Query, fallback: number): number {
  return Math.min(500, Math.max(0, Math.trunc(query.number("Limit") ?? fallback)));
}

function latestItems(userId: string, query: Query): Response {
  const parentId = query.text("ParentId");
  const rows = getDb()
    .prepare(
      `SELECT m.id, COALESCE(
         (SELECT MAX(e.created_at) FROM media_items e WHERE e.series_id = m.id AND e.type = 'Episode'),
         m.created_at) AS added
       FROM media_items m
       WHERE m.type IN ('Movie', 'Series', 'MusicAlbum') ${parentId ? "AND m.library_id = ?" : ""}
       ORDER BY added DESC, m.title LIMIT ?`,
    )
    .all(...(parentId ? [parentId] : []), limitOf(query, 16)) as unknown as { id: string }[];
  return json(
    toDtos(
      userId,
      itemsByIds(
        userId,
        rows.map((row) => row.id),
      ),
      listOptions(query),
    ),
  );
}

const EPISODE_ORDER = ["ParentIndexNumber", "IndexNumber", "SortName"];

function nextUp(userId: string, query: Query): Response {
  const seriesId = query.text("SeriesId");
  const episodes = selectItems(
    userId,
    `m.type = 'Episode' AND m.series_id IN (
       SELECT e.series_id FROM media_items e JOIN playback_progress ep ON ep.item_id = e.id
       WHERE ep.user_id = ? AND ep.is_played = 1 AND e.type = 'Episode'
     ) ${seriesId ? "AND m.series_id = ?" : ""}`,
    userId,
    ...(seriesId ? [seriesId] : []),
  );
  const shows = new Map<string, ItemRow[]>();
  for (const episode of episodes) {
    if (!episode.series_id || episode.parent_index_number === 0) continue;
    const list = shows.get(episode.series_id);
    if (list) list.push(episode);
    else shows.set(episode.series_id, [episode]);
  }

  const next: { episode: ItemRow; watchedAt: string }[] = [];
  for (const list of shows.values()) {
    sortRows(list, EPISODE_ORDER, []);
    let last = -1;
    list.forEach((episode, i) => {
      const isLater = (episode.last_played_at ?? "") >= (list[last]?.last_played_at ?? "");
      if (episode.is_played && (last < 0 || isLater)) last = i;
    });
    const episode = last < 0 ? undefined : list.slice(last + 1).find((entry) => !entry.is_played);
    if (episode && !episode.position_ticks) {
      next.push({ episode, watchedAt: list[last].last_played_at ?? "" });
    }
  }
  next.sort((a, b) => b.watchedAt.localeCompare(a.watchedAt));
  const rows = next.slice(0, limitOf(query, 12)).map((entry) => entry.episode);
  return itemsResponse(toDtos(userId, rows, listOptions(query)));
}

function seasons(userId: string, seriesId: string, query: Query): Response {
  requireItem(seriesId);
  const rows = selectItems(userId, "m.type = 'Season' AND m.series_id = ?", seriesId);
  const sorted = sortRows(rows, ["IndexNumber"], []);
  const ordered = [...sorted.filter((row) => row.index_number !== 0), ...sorted.filter((row) => row.index_number === 0)];
  return itemsResponse(toDtos(userId, ordered, listOptions(query)));
}

function episodes(userId: string, seriesId: string, query: Query): Response {
  requireItem(seriesId);
  const seasonId = query.text("SeasonId");
  const season = query.number("Season");
  const rows = selectItems(
    userId,
    `m.type = 'Episode' AND m.series_id = ? ${seasonId ? "AND m.season_id = ?" : ""}
     ${season === undefined ? "" : "AND m.parent_index_number = ?"}`,
    seriesId,
    ...(seasonId ? [seasonId] : []),
    ...(season === undefined ? [] : [season]),
  );
  return itemsResponse(toDtos(userId, sortRows(rows, EPISODE_ORDER, []), listOptions(query)));
}

function singleItem(userId: string, id: string): Response {
  const [row] = itemsByIds(userId, [id]);
  if (row) return json(toDtos(userId, [row], { detailed: true, withSources: true })[0]);
  const library = getLibrary(id);
  if (library) return json(libraryDto(library));
  const person = findPerson(id);
  if (person) return json(personDto(person));
  throw notFound();
}

function searchPersons(query: Query): Response {
  const term = normalizeText(query.text("SearchTerm") ?? "");
  const rows = getDb()
    .prepare("SELECT people_json FROM media_items WHERE people_json IS NOT NULL AND type IN ('Movie', 'Series')")
    .all() as unknown as { people_json: string }[];
  const found = new Map<string, StoredPerson>();
  for (const row of rows) {
    for (const person of parseJson<StoredPerson[]>(row.people_json, [])) {
      if (!found.has(person.Id) && normalizeText(person.Name).includes(term)) found.set(person.Id, person);
    }
  }
  const people = [...found.values()].sort((a, b) => collator.compare(a.Name, b.Name));
  return itemsResponse(people.slice(0, limitOf(query, 50)).map(personDto), people.length);
}

function searchArtists(userId: string, query: Query): Response {
  const term = normalizeText(query.text("SearchTerm") ?? "");
  const rows = selectItems(userId, "m.type = 'MusicArtist'").filter((row) =>
    normalizeText(row.title).includes(term),
  );
  const page = sortRows(rows, ["SortName"], []).slice(0, limitOf(query, 50));
  return itemsResponse(toDtos(userId, page), rows.length);
}

function currentUserData(userId: string, id: string): JfUserItemData {
  const [row] = itemsByIds(userId, [id]);
  if (!row) throw notFound();
  return userData(row, folderCounts(userId, [row]).get(id));
}

function setFavorite(userId: string, id: string, isFavorite: boolean): Response {
  requireItem(id);
  getDb()
    .prepare(
      `INSERT INTO playback_progress (user_id, item_id, is_favorite) VALUES (?, ?, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET is_favorite = excluded.is_favorite`,
    )
    .run(userId, id, isFavorite ? 1 : 0);
  return json(currentUserData(userId, id));
}

function setPlayed(userId: string, id: string, isPlayed: boolean): Response {
  const item = requireItem(id);
  const [where, params] = FOLDER_TYPES.has(item.type)
    ? [`m.type IN ('Episode', 'Audio') AND ${DESCENDANTS_SQL}`, [id, id, id, id]]
    : ["m.id = ?", [id]];
  getDb()
    .prepare(
      `INSERT INTO playback_progress (user_id, item_id, position_ticks, is_played, play_count, last_played_at)
       SELECT ?, m.id, 0, ?, ?, ? FROM media_items m WHERE ${where}
       ON CONFLICT(user_id, item_id) DO UPDATE SET
         position_ticks = 0,
         is_played = excluded.is_played,
         play_count = CASE excluded.is_played WHEN 1 THEN MAX(play_count, 1) ELSE 0 END,
         last_played_at = CASE excluded.is_played WHEN 1 THEN excluded.last_played_at ELSE NULL END`,
    )
    .run(userId, isPlayed ? 1 : 0, isPlayed ? 1 : 0, isPlayed ? new Date().toISOString() : null, ...params);
  return json(currentUserData(userId, id));
}

type PlaybackEvent = "start" | "progress" | "stopped";

async function reportPlayback(
  request: NextRequest,
  userId: string,
  event: PlaybackEvent,
): Promise<Response> {
  const body = await readBody(request);
  const itemId = typeof body.ItemId === "string" ? body.ItemId : "";
  const sessionId = typeof body.PlaySessionId === "string" ? body.PlaySessionId : undefined;
  if (event === "stopped") await stopSession(sessionId, userId);
  else touchSession(sessionId, userId);

  if (body.Failed === true) return noContent();
  const item = requireItem(itemId);
  const ticks =
    typeof body.PositionTicks === "number" && Number.isFinite(body.PositionTicks)
      ? Math.max(0, Math.trunc(body.PositionTicks))
      : null;
  recordViewing(userId, item, event, ticks, extractDeviceType(request));

  let position: number | null = ticks;
  let played: 0 | 1 | null = null;
  if (ticks !== null && item.runtime_ticks > 0) {
    const ratio = ticks / item.runtime_ticks;
    if (ratio >= MAX_RESUME_RATIO) {
      position = 0;
      played = 1;
    } else if (ratio < MIN_RESUME_RATIO) {
      position = 0;
    } else if (item.type !== "Audio") {
      played = 0;
    }
  }
  if (item.type === "Audio") position = 0;

  getDb()
    .prepare(
      `INSERT INTO playback_progress (user_id, item_id, position_ticks, is_played, play_count, last_played_at)
       VALUES ($user, $item, COALESCE($position, 0), COALESCE($played, 0), $plays, $now)
       ON CONFLICT(user_id, item_id) DO UPDATE SET
         position_ticks = COALESCE($position, position_ticks),
         is_played = COALESCE($played, is_played),
         play_count = play_count + $plays,
         last_played_at = $now`,
    )
    .run({
      $user: userId,
      $item: itemId,
      $position: position,
      $played: played,
      $plays: event === "start" ? 1 : 0,
      $now: new Date().toISOString(),
    });
  return noContent();
}

async function readBody(request: NextRequest): Promise<Record<string, unknown>> {
  return readJsonBody<Record<string, unknown>>(request, MAX_JSON_BODY_BYTES, { allowEmpty: true });
}

interface ProfileCondition {
  Condition?: string;
  Property?: string;
  Value?: string;
  IsRequired?: boolean;
}

interface DeviceProfile {
  DirectPlayProfiles?: { Type?: string; Container?: string; VideoCodec?: string; AudioCodec?: string }[];
  CodecProfiles?: { Type?: string; Codec?: string; Conditions?: ProfileCondition[] }[];
}

const DEFAULT_PROFILE: DeviceProfile = {
  DirectPlayProfiles: [
    { Type: "Video", Container: "mp4,m4v", VideoCodec: "h264", AudioCodec: "aac,mp3" },
    { Type: "Audio", Container: "mp3,aac,m4a,flac,wav" },
  ],
};

const listContains = (list: string | undefined, value: string) =>
  !list || list.toLowerCase().split(",").includes(value.toLowerCase());

function conditionHolds(condition: ProfileCondition, actual: string | number | null | undefined): boolean {
  if (actual === null || actual === undefined || actual === "") return !condition.IsRequired;
  const value = String(actual).toLowerCase();
  const expected = (condition.Value ?? "").toLowerCase();
  switch (condition.Condition) {
    case "Equals":
      return value === expected;
    case "NotEquals":
      return value !== expected;
    case "LessThanEqual":
      return Number(value) <= Number(expected);
    case "GreaterThanEqual":
      return Number(value) >= Number(expected);
    case "EqualsAny":
      return expected.split("|").includes(value);
    default:
      return true;
  }
}

function streamProperty(stream: JfMediaStream, property: string | undefined, isSecondary: boolean) {
  switch (property) {
    case "IsAnamorphic":
      return String(stream.IsAnamorphic ?? false);
    case "IsInterlaced":
      return String(stream.IsInterlaced ?? false);
    case "IsSecondaryAudio":
      return String(isSecondary);
    case "VideoProfile":
    case "AudioProfile":
      return stream.Profile;
    case "VideoRangeType":
      return stream.VideoRangeType;
    case "VideoLevel":
      return stream.Level;
    case "VideoCodecTag":
      return stream.CodecTag;
    case "VideoBitDepth":
      return stream.BitDepth;
    case "Width":
      return stream.Width;
    case "Height":
      return stream.Height;
    case "AudioChannels":
      return stream.Channels;
    default:
      return null;
  }
}

function canDirectPlay(source: JfMediaSource, profile: DeviceProfile, audioIndex?: number): boolean {
  const streams = source.MediaStreams ?? [];
  const video = streams.find((stream) => stream.Type === "Video");
  const audioStreams = streams.filter((stream) => stream.Type === "Audio");
  const audio = audioStreams.find((stream) => stream.Index === audioIndex) ?? audioStreams[0];
  const isSecondary = audio !== undefined && audio !== audioStreams[0];

  const isListed = profile.DirectPlayProfiles?.some(
    (entry) =>
      entry.Type === (video ? "Video" : "Audio") &&
      listContains(entry.Container, source.Container ?? "") &&
      (!video || listContains(entry.VideoCodec, video.Codec ?? "")) &&
      (!audio || listContains(entry.AudioCodec, audio.Codec ?? "")),
  );
  if (!isListed) return false;

  return (profile.CodecProfiles ?? []).every((entry) => {
    const stream = entry.Type === "Video" ? video : entry.Type === "VideoAudio" ? audio : undefined;
    if (!stream || !listContains(entry.Codec, stream.Codec ?? "")) return true;
    return (entry.Conditions ?? []).every((condition) =>
      conditionHolds(condition, streamProperty(stream, condition.Property, isSecondary)),
    );
  });
}

function requireSource(id: string): { item: MediaItemRow; source: JfMediaSource; filePath: string } {
  const item = requireItem(id);
  const [source] = mediaSources(item);
  if (!item.file_path || !source) throw new MediaError(404, "Bu içeriğin oynatılabilir bir dosyası yok.");
  return { item, source, filePath: item.file_path };
}

async function playbackInfo(request: NextRequest, auth: ResolvedRequestAuth, id: string): Promise<Response> {
  const body = await readBody(request);
  const { item, source: stored, filePath } = requireSource(id);
  const source = withAudioLanguage(stored, correctedLanguage(item));
  const optionalNumber = (value: unknown) => (typeof value === "number" ? value : undefined);
  const tracks = chooseTracks(source, auth.jfUser.Configuration?.LanguageMode ?? "auto", {
    audioIndex: optionalNumber(body.AudioStreamIndex),
    downloadedPaths: downloadedSubtitles(id).map((row) => row.path),
  });
  const audioIndex = tracks.audioIndex ?? undefined;
  const subtitleIndex = optionalNumber(body.SubtitleStreamIndex);
  const maxBitrate = optionalNumber(body.MaxStreamingBitrate) ?? Infinity;
  const profile = (body.DeviceProfile as DeviceProfile | undefined) ?? DEFAULT_PROFILE;

  const directPlay =
    body.EnableDirectPlay !== false &&
    (source.Bitrate ?? 0) <= maxBitrate &&
    canDirectPlay(source, profile, audioIndex);
  if (!directPlay && body.AllowVideoStreamCopy !== false) prepareRemux(filePath, source);

  const info: JfPlaybackInfo = {
    PlaySessionId: createPlaySessionId(),
    MediaSources: [
      {
        ...publicSource(withRemovable(id, source, auth.user)),
        SupportsDirectPlay: directPlay,
        SupportsDirectStream: directPlay,
        DefaultAudioStreamIndex: tracks.audioIndex,
        DefaultSubtitleStreamIndex: subtitleIndex ?? tracks.subtitleIndex,
      },
    ],
  };
  return json(info);
}

const PLAYLIST_HEADERS = {
  "Content-Type": "application/vnd.apple.mpegurl",
  "Cache-Control": "no-store",
} as const;

async function videoFile(
  request: NextRequest,
  userId: string,
  id: string,
  file: string,
  query: Query,
): Promise<Response> {
  const name = file.toLowerCase();
  if (/^stream(?:\.\w+)?$/.test(name)) {
    return serveFile(request, requireSource(id).filePath);
  }

  const playSessionId = query.text("PlaySessionId") ?? "";
  if (name === "master.m3u8") {
    const { source, filePath } = requireSource(id);
    const session = await openHlsSession({
      playSessionId: playSessionId || createPlaySessionId(),
      userId,
      itemId: id,
      filePath,
      source,
      videoBitrate: query.number("VideoBitrate"),
      audioBitrate: query.number("AudioBitrate"),
      audioStreamIndex: query.number("AudioStreamIndex"),
      subtitleStreamIndex:
        query.text("SubtitleMethod")?.toLowerCase() === "encode"
          ? query.number("SubtitleStreamIndex")
          : undefined,
      maxWidth: query.number("MaxWidth"),
      videoCodecs: query.text("VideoCodec")?.toLowerCase().split(",") ?? ["h264"],
      allowVideoCopy: query.flag("AllowVideoStreamCopy") ?? true,
    });
    return new Response(request.method === "HEAD" ? null : buildMasterPlaylist(session), {
      headers: PLAYLIST_HEADERS,
    });
  }

  const segment = /^segment-(\d{1,6})\.(?:ts|m4s)$/.exec(name);
  if (name !== "index.m3u8" && name !== "init.mp4" && !segment) throw notFound();
  const session = await findSession(playSessionId, userId);
  if (session.plan.itemId !== id) throw notFound();
  if (name === "index.m3u8") {
    return new Response(request.method === "HEAD" ? null : buildMediaPlaylist(session), {
      headers: PLAYLIST_HEADERS,
    });
  }
  const filePath = segment
    ? await getSegment(session, Number(segment[1]), request.signal)
    : await getInitSegment(session, request.signal);
  return serveFile(request, filePath, { cacheControl: "private, max-age=3600" });
}

function audioContainerMatches(entries: string[], source: JfMediaSource): boolean {
  const container = (source.Container ?? "").toLowerCase();
  const codec = source.MediaStreams?.find((stream) => stream.Type === "Audio")?.Codec?.toLowerCase();
  return entries.some((entry) => {
    const [name, ...codecs] = entry.toLowerCase().split("|");
    if (name !== container) return false;
    return !codecs.length || (codec !== undefined && codecs.includes(codec));
  });
}

async function audioStream(request: NextRequest, id: string, query: Query): Promise<Response> {
  const { source, filePath } = requireSource(id);
  const containers = query.text("Container")?.split(",") ?? ["mp3", "aac", "m4a|aac", "flac", "wav"];
  const startTicks = Math.max(0, query.number("StartTimeTicks") ?? 0);
  const fits = (source.Bitrate ?? 0) <= (query.number("MaxStreamingBitrate") ?? Infinity);
  if (!startTicks && fits && audioContainerMatches(containers, source)) {
    return serveFile(request, filePath);
  }
  return streamAudioTranscode(request, filePath, {
    startSeconds: startTicks / TICKS_PER_SECOND,
    bitrate: Math.min(320_000, Math.max(64_000, query.number("AudioBitRate") ?? 320_000)),
  });
}

async function subtitle(id: string, streamIndex: number): Promise<Response> {
  const { source, filePath } = requireSource(id);
  return new Response(await getSubtitleVtt(filePath, source, streamIndex), {
    headers: { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "private, no-cache" },
  });
}

const PLACEHOLDER_SVG = (width: number, height: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
  `<rect width="100%" height="100%" fill="#1C1F25"/>` +
  `<path d="M${width / 2 - 22} ${height / 2 - 28}v56l46-28z" fill="#F5F2EB" fill-opacity=".35"/></svg>`;

async function itemImage(
  request: NextRequest,
  id: string,
  type: string,
  query: Query,
): Promise<Response> {
  const kind = type.toLowerCase();
  let imagePath: string | null = null;
  const item = getItemRow(id);
  if (item) {
    if (kind === "primary") imagePath = item.poster_path;
    else if (kind === "backdrop" || kind === "thumb") imagePath = item.backdrop_path;
  } else if (getLibrary(id)) {
    imagePath = libraryCover(id);
  } else {
    const person = findPerson(id);
    if (!person) throw notFound();
    if (kind === "primary") imagePath = await cacheTmdbImage(person.ProfilePath, "w185");
  }

  if (imagePath) {
    const absolute = path.resolve(/* turbopackIgnore: true */ path.dirname(getDbPath()), imagePath);
    try {
      const maxWidth = query.number("MaxWidth") ?? query.number("FillWidth") ?? query.number("Width");
      const file = maxWidth ? await getResizedImage(absolute, maxWidth) : absolute;
      return await serveFile(request, file, {
        cacheControl: query.text("Tag") ? "private, max-age=604800" : "private, no-cache",
      });
    } catch (error) {
      if (!(error instanceof MediaError) || error.status !== 404) throw error;
    }
  }
  if (kind === "logo") throw notFound();
  const isWide = kind === "backdrop" || kind === "thumb";
  return new Response(isWide ? PLACEHOLDER_SVG(640, 360) : PLACEHOLDER_SVG(400, 600), {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, no-cache" },
  });
}

async function handleGet(
  request: NextRequest,
  auth: ResolvedRequestAuth,
  segments: string[],
): Promise<Response> {
  const query = new Query(request.nextUrl.searchParams);
  const userId = auth.user.id;
  const [root, id, sub, ...rest] = segments;
  const route = segments.map((segment) => segment.toLowerCase());

  switch (route[0]) {
    case "users":
      if (route[1] === "me" && !sub) return json(auth.jfUser);
      break;
    case "system":
      if (route[1] === "info" && !sub) return json(getServerInfo());
      break;
    case "userviews":
      if (!id) return itemsResponse(libraryViews());
      break;
    case "useritems":
      if (route[1] === "resume" && !sub) return resumeItems(userId, query);
      break;
    case "persons":
      if (!id) return searchPersons(query);
      break;
    case "artists":
      if (!id || route[1] === "albumartists") return searchArtists(userId, query);
      break;
    case "items":
      if (!id) return listItems(userId, query);
      if (route[1] === "latest" && !sub) return latestItems(userId, query);
      if (!sub) return singleItem(userId, id);
      if (route[2] === "images" && rest.length >= 1) return itemImage(request, id, rest[0], query);
      break;
    case "shows":
      if (route[1] === "nextup" && !sub) return nextUp(userId, query);
      if (route[2] === "seasons") return seasons(userId, id, query);
      if (route[2] === "episodes") return episodes(userId, id, query);
      break;
    case "videos":
      requireApproved(auth);
      if (sub && !rest.length) return videoFile(request, userId, id, sub, query);
      if (route[3] === "subtitles" && route.at(-1) === "stream.vtt" && /^\d+$/.test(route[4] ?? "")) {
        return subtitle(id, Number(route[4]));
      }
      break;
    case "audio":
      requireApproved(auth);
      if (id && (route[2] === "universal" || /^stream(?:\.\w+)?$/.test(route[2] ?? ""))) {
        return audioStream(request, id, query);
      }
      break;
  }
  throw new MediaError(404, `Bilinmeyen uç nokta: ${root}`);
}

function requireApproved(auth: ResolvedRequestAuth): void {
  if (auth.user.awaiting_approval) {
    throw new MediaError(403, "Üyeliğin onay bekliyor. İzleme, yönetici onayından sonra açılır.");
  }
}

function requireAdminRole(auth: ResolvedRequestAuth): void {
  if (auth.user.role !== "admin") {
    throw new MediaError(403, "Bu işlem için yönetici yetkisi gereklidir.");
  }
}

async function handlePost(
  request: NextRequest,
  auth: ResolvedRequestAuth,
  segments: string[],
): Promise<Response> {
  const userId = auth.user.id;
  const [root, id] = segments;
  const route = segments.map((segment) => segment.toLowerCase());

  if (route[0] === "sessions" || route[2] === "playbackinfo") requireApproved(auth);
  switch (route.join("/")) {
    case "sessions/playing":
      return reportPlayback(request, userId, "start");
    case "sessions/playing/progress":
      return reportPlayback(request, userId, "progress");
    case "sessions/playing/stopped":
      return reportPlayback(request, userId, "stopped");
    case "library/refresh":
      requireAdminRole(auth);
      startScan();
      return noContent();
  }
  if (route[0] === "userfavoriteitems" && segments.length === 2) return setFavorite(userId, id, true);
  if (route[0] === "userplayeditems" && segments.length === 2) return setPlayed(userId, id, true);
  if (route[0] === "items" && segments.length === 3) {
    if (route[2] === "playbackinfo") return playbackInfo(request, auth, id);
    if (route[2] === "refresh") {
      requireAdminRole(auth);
      startScan(getLibrary(id)?.id ?? requireItem(id).library_id);
      return noContent();
    }
  }
  throw new MediaError(404, `Bilinmeyen uç nokta: ${root}`);
}

async function handleDelete(
  _request: NextRequest,
  auth: ResolvedRequestAuth,
  segments: string[],
): Promise<Response> {
  const [root, id] = segments;
  if (segments.length === 2) {
    if (root.toLowerCase() === "userfavoriteitems") return setFavorite(auth.user.id, id, false);
    if (root.toLowerCase() === "userplayeditems") return setPlayed(auth.user.id, id, false);
  }
  throw new MediaError(404, `Bilinmeyen uç nokta: ${root}`);
}

type Handler = (request: NextRequest, auth: ResolvedRequestAuth, segments: string[]) => Promise<Response>;

function withAuth(handler: Handler) {
  return async (request: NextRequest, context: RouteContext): Promise<Response> => {
    ensureWatcherStarted();
    noteActivity();
    const { path: segments } = await context.params;
    try {
      if (request.method === "GET" && segments.join("/").toLowerCase() === "system/info/public") {
        return json(getPublicServerInfo());
      }
      const auth = resolveRequestAuthDetailed(request);
      if (!auth) return json({ error: "Oturum açmanız gerekmektedir." }, 401);
      if (auth.disabled) return json({ error: "Hesabınız askıya alınmıştır.", disabled: true }, 403);
      if (auth.expired) return json({ error: "Üyelik süreniz dolmuştur.", expired: true }, 403);
      return await handler(request, auth, segments);
    } catch (error) {
      if (error instanceof MediaError) return json({ error: error.message }, error.status);
      console.error(`[NodePlay] ${request.method} ${segments.join("/")}:`, error);
      return json({ error: "Beklenmeyen bir sunucu hatası oluştu." }, 500);
    }
  };
}

export const GET = withAuth(handleGet);
export const HEAD = withAuth(handleGet);
export const POST = withAuth(handlePost);
export const DELETE = withAuth(handleDelete);
