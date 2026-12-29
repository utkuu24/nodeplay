import {
  getCachedDeviceIdSync,
  RESTORE_DEVICE_HEADER,
} from "@/lib/auth/session";
import type {
  JfImageType,
  JfItem,
  JfItemsQueryParams,
  JfItemsResponse,
  JfLibraryView,
  JfPlaybackInfo,
  JfPublicSystemInfo,
  JfUser,
  JfUserItemData,
} from "@/lib/jellyfin/types";

const PROXY_BASE = "/api/jf";

const DEFAULT_ITEM_FIELDS = [
  "PrimaryImageAspectRatio",
  "Overview",
  "Genres",
  "ProductionYear",
  "CommunityRating",
  "OfficialRating",
  "MediaSources",
  "MediaStreams",
  "UserData",
].join(",");

const DEFAULT_IMAGE_TYPES = "Primary,Backdrop,Thumb,Logo";

export class JellyfinApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly path: string;

  constructor(status: number, statusText: string, path: string, message?: string) {
    super(message || `Jellyfin API error ${status} (${statusText}) on ${path}`);
    this.name = "JellyfinApiError";
    this.status = status;
    this.statusText = statusText;
    this.path = path;
  }
}

function appendParam(
  searchParams: URLSearchParams,
  key: string,
  value: string | number | boolean | string[] | number[] | undefined
): void {
  if (value === undefined) return;
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    searchParams.set(key, value.join(","));
    return;
  }
  searchParams.set(key, String(value));
}

function buildProxyUrl(
  path: string,
  params?: Record<
    string,
    string | number | boolean | string[] | number[] | undefined
  >
): string {
  const cleanPath = path.replace(/^\/+/, "");
  const searchParams = new URLSearchParams();
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      appendParam(searchParams, key, value);
    }
  }
  const query = searchParams.toString();
  return query
    ? `${PROXY_BASE}/${cleanPath}?${query}`
    : `${PROXY_BASE}/${cleanPath}`;
}

async function jfFetch<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    params?: Record<
      string,
      string | number | boolean | string[] | number[] | undefined
    >;
    body?: unknown;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const url = buildProxyUrl(path, options.params);
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  if (typeof window !== "undefined") {
    headers[RESTORE_DEVICE_HEADER] = getCachedDeviceIdSync();
  }

  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: "include",
    cache: "no-store",
    signal: options.signal,
  });

  if (!response.ok) {
    let errorDetail: string | undefined;
    try {
      const text = await response.text();
      if (text) {
        errorDetail = text.slice(0, 300);
      }
    } catch {
      // Ignore error body read failure.
    }
    throw new JellyfinApiError(
      response.status,
      response.statusText,
      path,
      errorDetail
    );
  }

  if (response.status === 204 || response.status === 205) {
    return undefined as T;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await response.text();
    if (!text) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  return (await response.json()) as T;
}

export async function getPublicInfo(): Promise<JfPublicSystemInfo> {
  return jfFetch<JfPublicSystemInfo>("System/Info/Public");
}

export async function getSystemInfo(): Promise<JfPublicSystemInfo> {
  return jfFetch<JfPublicSystemInfo>("System/Info");
}

export async function getCurrentUser(): Promise<JfUser> {
  return jfFetch<JfUser>("Users/Me");
}

export async function getUserViews(): Promise<JfLibraryView[]> {
  const res = await jfFetch<JfItemsResponse<JfLibraryView>>("UserViews");
  return res.Items ?? [];
}

export async function getResumeItems(limit: number = 12): Promise<JfItem[]> {
  const res = await jfFetch<JfItemsResponse>("UserItems/Resume", {
    params: {
      limit,
      mediaTypes: "Video",
      fields: DEFAULT_ITEM_FIELDS,
      enableUserData: true,
      enableImages: true,
      imageTypeLimit: 1,
      enableImageTypes: DEFAULT_IMAGE_TYPES,
    },
  });
  return res.Items ?? [];
}

export async function getLatestItems(
  parentId?: string,
  limit: number = 16
): Promise<JfItem[]> {
  const items = await jfFetch<JfItem[]>("Items/Latest", {
    params: {
      parentId,
      limit,
      fields: DEFAULT_ITEM_FIELDS,
      enableUserData: true,
      enableImages: true,
      imageTypeLimit: 1,
      enableImageTypes: DEFAULT_IMAGE_TYPES,
    },
  });
  return Array.isArray(items) ? items : [];
}

export async function getNextUp(
  limit: number = 12,
  seriesId?: string
): Promise<JfItem[]> {
  const res = await jfFetch<JfItemsResponse>("Shows/NextUp", {
    params: {
      limit,
      seriesId,
      fields: DEFAULT_ITEM_FIELDS,
      enableUserData: true,
      enableImages: true,
      imageTypeLimit: 1,
      enableImageTypes: DEFAULT_IMAGE_TYPES,
    },
  });
  return res.Items ?? [];
}

export async function getItems(
  params: JfItemsQueryParams = {}
): Promise<JfItemsResponse> {
  return jfFetch<JfItemsResponse>("Items", {
    params: {
      parentId: params.parentId,
      includeItemTypes: params.includeItemTypes,
      excludeItemTypes: params.excludeItemTypes,
      recursive: params.recursive,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
      startIndex: params.startIndex,
      limit: params.limit,
      searchTerm: params.searchTerm,
      genres: params.genres,
      years: params.years,
      filters: params.filters,
      isFavorite: params.isFavorite,
      isPlayed: params.isPlayed,
      mediaTypes: params.mediaTypes,
      fields: params.fields ?? DEFAULT_ITEM_FIELDS,
      enableUserData: params.enableUserData ?? true,
      enableImages: params.enableImages ?? true,
      imageTypeLimit: params.imageTypeLimit ?? 1,
      enableImageTypes: params.enableImageTypes ?? DEFAULT_IMAGE_TYPES,
      enableTotalRecordCount: params.enableTotalRecordCount ?? true,
      nameStartsWith: params.nameStartsWith,
      personIds: params.personIds,
      studioIds: params.studioIds,
      genreIds: params.genreIds,
      ids: params.ids,
    },
  });
}

export async function getItem(id: string): Promise<JfItem> {
  return jfFetch<JfItem>(`Items/${encodeURIComponent(id)}`);
}

export async function getSeasons(seriesId: string): Promise<JfItem[]> {
  const res = await jfFetch<JfItemsResponse>(
    `Shows/${encodeURIComponent(seriesId)}/Seasons`,
    {
      params: {
        fields: DEFAULT_ITEM_FIELDS,
        enableUserData: true,
        enableImages: true,
        imageTypeLimit: 1,
        enableImageTypes: DEFAULT_IMAGE_TYPES,
      },
    }
  );
  return res.Items ?? [];
}

export async function getEpisodes(
  seriesId: string,
  seasonId?: string
): Promise<JfItem[]> {
  const res = await jfFetch<JfItemsResponse>(
    `Shows/${encodeURIComponent(seriesId)}/Episodes`,
    {
      params: {
        seasonId,
        fields: `${DEFAULT_ITEM_FIELDS},Chapters`,
        enableUserData: true,
        enableImages: true,
        imageTypeLimit: 1,
        enableImageTypes: DEFAULT_IMAGE_TYPES,
      },
    }
  );
  return res.Items ?? [];
}

export async function searchItems(
  query: string,
  limit: number = 24
): Promise<JfItem[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const res = await jfFetch<JfItemsResponse>("Items", {
    params: {
      searchTerm: trimmed,
      recursive: true,
      includeItemTypes: "Movie,Series,Episode,BoxSet",
      limit,
      fields: DEFAULT_ITEM_FIELDS,
      enableUserData: true,
      enableImages: true,
      imageTypeLimit: 1,
      enableImageTypes: DEFAULT_IMAGE_TYPES,
    },
  });
  return res.Items ?? [];
}

export async function toggleFavorite(
  itemId: string,
  isFavorite: boolean
): Promise<JfUserItemData> {
  return jfFetch<JfUserItemData>(
    `UserFavoriteItems/${encodeURIComponent(itemId)}`,
    {
      method: isFavorite ? "POST" : "DELETE",
    }
  );
}

export async function togglePlayed(
  itemId: string,
  isPlayed: boolean
): Promise<JfUserItemData> {
  return jfFetch<JfUserItemData>(
    `UserPlayedItems/${encodeURIComponent(itemId)}`,
    {
      method: isPlayed ? "POST" : "DELETE",
    }
  );
}

export async function refreshLibrary(libraryId?: string): Promise<void> {
  if (libraryId) {
    await jfFetch<void>(`Items/${encodeURIComponent(libraryId)}/Refresh`, {
      method: "POST",
      params: {
        metadataRefreshMode: "Default",
        imageRefreshMode: "Default",
        replaceAllMetadata: false,
        replaceAllImages: false,
      },
    });
    return;
  }

  await jfFetch<void>("Library/Refresh", {
    method: "POST",
  });
}

export async function getPlaybackInfo(
  itemId: string,
  body?: Record<string, unknown>
): Promise<JfPlaybackInfo> {
  return jfFetch<JfPlaybackInfo>(
    `Items/${encodeURIComponent(itemId)}/PlaybackInfo`,
    {
      method: "POST",
      body: body ?? {},
    }
  );
}

export function getImageUrl(
  itemId: string,
  type: JfImageType = "Primary",
  maxWidth?: number,
  tag?: string
): string {
  const params: Record<string, string | number | undefined> = {
    quality: 90,
    maxWidth,
    tag,
  };
  return buildProxyUrl(
    `Items/${encodeURIComponent(itemId)}/Images/${encodeURIComponent(type)}`,
    params
  );
}

export function getSubtitleUrl(
  itemId: string,
  mediaSourceId: string,
  streamIndex: number,
  format: string = "vtt"
): string {
  const cleanFormat = format.replace(/^\.+/, "") || "vtt";
  return buildProxyUrl(
    `Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${streamIndex}/Stream.${encodeURIComponent(cleanFormat)}`
  );
}

export function getDirectStreamUrl(
  itemId: string,
  mediaSourceId?: string,
  container?: string
): string {
  const cleanContainer = container?.replace(/^\.+/, "");
  const suffix = cleanContainer
    ? `stream.${encodeURIComponent(cleanContainer)}`
    : "stream";
  return buildProxyUrl(`Videos/${encodeURIComponent(itemId)}/${suffix}`, {
    static: true,
    mediaSourceId,
  });
}
