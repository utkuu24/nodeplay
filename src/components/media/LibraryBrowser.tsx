"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { ErrorNotice } from "@/components/layout/AppShell";
import { getItems } from "@/lib/jellyfin/client";
import type { JfItemsQueryParams, JfLibraryView } from "@/lib/jellyfin/types";
import { MediaGrid } from "./MediaCard";
import { useAsync } from "./useAsync";

const PAGE_SIZE = 48;

type FilterKey = "all" | "movies" | "series" | "music" | "favorites" | "unplayed";

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "all", label: "Tümü" },
  { key: "movies", label: "Filmler" },
  { key: "series", label: "Diziler" },
  { key: "music", label: "Müzik" },
  { key: "favorites", label: "Favoriler" },
  { key: "unplayed", label: "İzlenmemişler" },
];

const SORTS = [
  { key: "name", label: "Ada göre", sortBy: "SortName", sortOrder: "Ascending" },
  { key: "added", label: "Son eklenen", sortBy: "DateCreated,SortName", sortOrder: "Descending" },
  { key: "year", label: "Yapım yılı", sortBy: "ProductionYear,SortName", sortOrder: "Descending" },
  { key: "rating", label: "Puan", sortBy: "CommunityRating,SortName", sortOrder: "Descending" },
] as const;

function baseTypes(collection?: string | null): string | undefined {
  switch (collection) {
    case "movies":
      return "Movie";
    case "tvshows":
      return "Series";
    case "music":
      return "MusicAlbum";
    case "boxsets":
      return "BoxSet";
    case "musicvideos":
      return "MusicVideo";
    default:
      return undefined;
  }
}

function buildQuery(filter: FilterKey, library?: JfLibraryView): JfItemsQueryParams {
  const scoped = library ? baseTypes(library.CollectionType) : "Movie,Series,MusicAlbum";
  const common: JfItemsQueryParams = { parentId: library?.Id, includeItemTypes: scoped, recursive: Boolean(scoped) };

  switch (filter) {
    case "movies":
      return { ...common, includeItemTypes: "Movie", recursive: true };
    case "series":
      return { ...common, includeItemTypes: "Series", recursive: true };
    case "music":
      return { ...common, includeItemTypes: "MusicAlbum", recursive: true };
    case "favorites":
      return {
        ...common,
        includeItemTypes: scoped ?? "Movie,Series,Episode,MusicAlbum,Audio",
        recursive: true,
        isFavorite: true,
      };
    case "unplayed":
      return { ...common, includeItemTypes: scoped ?? "Movie,Series", recursive: true, isPlayed: false };
    default:
      return common;
  }
}

export function LibraryBrowser({ library }: { library?: JfLibraryView }) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [sortKey, setSortKey] = useState<(typeof SORTS)[number]["key"]>("name");
  const [page, setPage] = useState(0);
  const sort = SORTS.find((s) => s.key === sortKey) ?? SORTS[0];

  const { data, error, loading, reload } = useAsync(`items:${library?.Id}:${filter}:${sortKey}:${page}`, () =>
    getItems({
      ...buildQuery(filter, library),
      sortBy: sort.sortBy,
      sortOrder: sort.sortOrder,
      startIndex: page * PAGE_SIZE,
      limit: PAGE_SIZE,
    }),
  );

  const filters = baseTypes(library?.CollectionType)
    ? FILTERS.filter((f) => !["movies", "series", "music"].includes(f.key))
    : FILTERS;
  const total = data?.TotalRecordCount ?? 0;
  const pages = Math.ceil(total / PAGE_SIZE);
  const goTo = (next: number) => {
    setPage(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <section aria-label="İçerikler" className="space-y-5">
      <div className="px-page flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="no-scrollbar -mx-1 flex gap-2 overflow-x-auto px-1 py-1">
          {filters.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setPage(0);
              }}
              className="shrink-0 rounded-full border border-line px-4 py-2 text-sm font-medium text-muted transition hover:text-cream aria-pressed:border-cream aria-pressed:bg-cream aria-pressed:text-ink"
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted" aria-live="polite">
            {data ? `${total.toLocaleString("tr-TR")} öğe` : ""}
          </span>
          <select
            aria-label="Sıralama"
            value={sortKey}
            onChange={(event) => {
              setSortKey(event.target.value as typeof sortKey);
              setPage(0);
            }}
            className="rounded-full border border-line bg-surface px-4 py-2"
          >
            {SORTS.map(({ key, label }) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <ErrorNotice message={error} onRetry={reload} />}

      {!data ? (
        !error && (
          <div role="status" aria-label="Yükleniyor" className="px-page grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="skeleton aspect-2/3 rounded-xl" />
            ))}
          </div>
        )
      ) : data.Items.length === 0 ? (
        <p className="px-page py-12 text-center text-sm text-muted">Bu filtreye uyan içerik yok.</p>
      ) : (
        <div className={loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
          <MediaGrid items={data.Items} variant={library?.CollectionType === "music" ? "square" : "poster"} />
        </div>
      )}

      {pages > 1 && (
        <nav aria-label="Sayfalar" className="px-page flex items-center justify-center gap-4 pt-2">
          <button
            type="button"
            disabled={page === 0}
            onClick={() => goTo(page - 1)}
            className="flex items-center gap-1 rounded-full border border-line-strong py-2 pr-4 pl-3 text-sm font-medium disabled:opacity-35"
          >
            <ChevronLeft className="size-4" />
            Önceki
          </button>
          <span className="text-sm text-muted tabular-nums">
            {page + 1} / {pages}
          </span>
          <button
            type="button"
            disabled={page >= pages - 1}
            onClick={() => goTo(page + 1)}
            className="flex items-center gap-1 rounded-full border border-line-strong py-2 pr-3 pl-4 text-sm font-medium disabled:opacity-35"
          >
            Sonraki
            <ChevronRight className="size-4" />
          </button>
        </nav>
      )}
    </section>
  );
}
