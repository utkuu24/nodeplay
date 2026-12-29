"use client";

import { Check, Clapperboard, ExternalLink, LoaderCircle, Play, Plus, Search, Tv, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { AppShell, ErrorNotice, PageHeader } from "@/components/layout/AppShell";
import { MediaRow } from "@/components/media/MediaRow";
import { useAsync } from "@/components/media/useAsync";
import { OnlineVideoModal } from "@/components/player/OnlineVideoModal";
import { getItems, JellyfinApiError, searchItems } from "@/lib/jellyfin/client";
import type { JfItem, JfItemsResponse } from "@/lib/jellyfin/types";

interface DiscoverItem {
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

interface WatchProvider {
  name: string;
  type: "flatrate" | "free" | "ads" | "rent" | "buy";
  url: string;
}

interface DiscoverAvailability {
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

interface UserMediaRequest {
  id: string;
  externalKey: string;
  mediaType: "movie" | "tv";
  title: string;
  year: number | null;
  status: "pending" | "added" | "rejected";
  voteCount: number;
}

export default function SearchPage() {
  return (
    <AppShell active="search">
      <SearchView />
    </AppShell>
  );
}

async function searchNames(path: "Persons" | "Artists", term: string): Promise<JfItem[]> {
  const params = new URLSearchParams({ searchTerm: term, limit: "20" });
  const response = await fetch(`/api/jf/${path}?${params}`, { credentials: "include", cache: "no-store" });
  if (!response.ok) throw new JellyfinApiError(response.status, response.statusText, path);
  return ((await response.json()) as JfItemsResponse).Items ?? [];
}

async function searchLocal(term: string) {
  if (!term) return null;
  const [videos, music, artists, people] = await Promise.all([
    searchItems(term, 48),
    getItems({ searchTerm: term, recursive: true, includeItemTypes: "MusicAlbum,Audio", limit: 30 }).then((r) => r.Items),
    searchNames("Artists", term).catch(() => []),
    searchNames("Persons", term).catch(() => []),
  ]);
  const of = (items: JfItem[], ...types: string[]) => items.filter((item) => types.includes(item.Type));

  return [
    { title: "Filmler", items: of(videos, "Movie"), variant: "poster" },
    { title: "Diziler", items: of(videos, "Series"), variant: "poster" },
    { title: "Bölümler", items: of(videos, "Episode"), variant: "backdrop" },
    { title: "Koleksiyonlar", items: of(videos, "BoxSet"), variant: "poster" },
    { title: "Albümler", items: of(music, "MusicAlbum"), variant: "square" },
    { title: "Şarkılar", items: of(music, "Audio"), variant: "square" },
    { title: "Sanatçılar", items: artists, variant: "square" },
    { title: "Kişiler", items: people, variant: "poster" },
  ] as const;
}

async function searchDiscover(term: string): Promise<DiscoverItem[]> {
  if (term.length < 2) return [];
  const res = await fetch(`/api/discover/search?q=${encodeURIComponent(term)}`, {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { items?: DiscoverItem[] };
  return data.items ?? [];
}

async function loadMyRequests(): Promise<UserMediaRequest[]> {
  const res = await fetch("/api/requests", { credentials: "include", cache: "no-store" });
  if (!res.ok) return [];
  const data = (await res.json()) as { requests?: UserMediaRequest[] };
  return data.requests ?? [];
}

function SearchView() {
  const { user } = useAuth();
  const [input, setInput] = useState("");
  const [term, setTerm] = useState("");
  const [selectedMissing, setSelectedMissing] = useState<DiscoverItem | null>(null);
  const [playingArchive, setPlayingArchive] = useState<{
    title: string;
    streamUrl: string;
    archivePageUrl: string;
  } | null>(null);
  const [requestedKeys, setRequestedKeys] = useState<Record<string, boolean>>({});
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMessage, setManualMessage] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setTerm(input.trim());
      setManualMessage(null);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [input]);

  const { data, error, loading, reload } = useAsync(`search:${term}`, () => searchLocal(term));
  const discover = useAsync(`discover:${term}`, () => searchDiscover(term));
  const myRequests = useAsync("my-requests", loadMyRequests);

  const pending = input.trim() !== "" && (input.trim() !== term || loading);
  const rows = data?.filter((row) => row.items.length > 0) ?? [];
  const missingItems = (discover.data ?? []).map((item) => ({
    ...item,
    requested: item.requested || Boolean(requestedKeys[item.externalKey]),
  }));

  const submitManualRequest = async () => {
    if (!term || manualBusy) return;
    setManualBusy(true);
    setManualMessage(null);
    try {
      const res = await fetch("/api/requests", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: term, mediaType: "movie" }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(body?.error ?? "İstek gönderilemedi.");
      setManualMessage(`“${term}” için isteğin yöneticiye iletildi.`);
      myRequests.reload();
    } catch (cause) {
      setManualMessage(cause instanceof Error ? cause.message : "İstek gönderilemedi.");
    } finally {
      setManualBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="Ara" />
      <div className="px-page">
        <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-4 focus-within:border-accent">
          <Search className="size-5 shrink-0 text-muted" />
          <input
            type="search"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Film, dizi, müzik, kişi…"
            aria-label="Ara"
            autoComplete="off"
            autoCorrect="off"
            enterKeyHint="search"
            className="min-w-0 flex-1 bg-transparent py-3.5 outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {input && (
            <button
              type="button"
              onClick={() => {
                setInput("");
                setTerm("");
              }}
              aria-label="Temizle"
              className="rounded-full p-1.5 text-muted hover:text-cream"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
        <p role="status" className="mt-3 h-5 text-sm text-muted">
          {pending || (term.length >= 2 && discover.loading && rows.length === 0) ? "Aranıyor…" : ""}
        </p>
      </div>

      {error && <ErrorNotice message={error} onRetry={reload} />}
      {!input.trim() && (
        <p className="px-page py-10 text-center text-sm text-muted">Aramak için yazmaya başla.</p>
      )}
      {input.trim() && !pending && !error && rows.length === 0 && !discover.loading && missingItems.length === 0 && (
        <div className="px-page py-10 text-center">
          <p className="text-sm text-muted">“{term}” için sonuç bulunamadı.</p>
          <button
            type="button"
            disabled={manualBusy}
            onClick={() => void submitManualRequest()}
            className="mt-4 inline-flex items-center gap-2 rounded-full border border-line-strong bg-surface px-5 py-2.5 text-sm font-semibold transition hover:bg-elevated disabled:opacity-50"
          >
            {manualBusy ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4 text-bronze" />}
            Bu filmi iste
          </button>
          {manualMessage && <p className="mt-2 text-xs text-accent-soft">{manualMessage}</p>}
        </div>
      )}

      {input.trim() &&
        rows.map((row) => <MediaRow key={row.title} title={row.title} items={row.items} variant={row.variant} />)}

      {term.length >= 2 && missingItems.length > 0 && (
        <MediaRow title="Kütüphanede yok">
          {missingItems.map((item) => (
            <MissingCard key={item.id} item={item} onSelect={() => setSelectedMissing(item)} />
          ))}
        </MediaRow>
      )}

      {!input.trim() && (myRequests.data?.length ?? 0) > 0 && (
        <section className="px-page mt-4 max-w-2xl">
          <h2 className="mb-3 text-base font-semibold">İsteklerim</h2>
          <ul className="divide-y divide-line rounded-2xl border border-line bg-surface px-4">
            {myRequests.data?.map((req) => (
              <li key={req.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {req.title}
                    {req.year ? <span className="ml-1.5 text-xs text-muted">({req.year})</span> : null}
                  </p>
                  <p className="text-xs text-muted">{req.mediaType === "tv" ? "Dizi" : "Film"}</p>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    req.status === "added"
                      ? "bg-accent/20 text-accent-soft"
                      : req.status === "rejected"
                        ? "bg-elevated text-muted"
                        : "bg-bronze/20 text-bronze"
                  }`}
                >
                  {req.status === "added" ? "Eklendi" : req.status === "rejected" ? "Eklenemedi" : "Bekliyor"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {selectedMissing && (
        <MissingActionSheet
          item={selectedMissing}
          canPlay={user?.Policy?.EnableMediaPlayback !== false}
          onClose={() => setSelectedMissing(null)}
          onPlayArchive={(stream) => {
            setSelectedMissing(null);
            setPlayingArchive(stream);
          }}
          onRequested={(externalKey) => {
            setRequestedKeys((prev) => ({ ...prev, [externalKey]: true }));
            setSelectedMissing((prev) => (prev ? { ...prev, requested: true } : null));
            myRequests.reload();
          }}
        />
      )}

      {playingArchive && (
        <OnlineVideoModal
          title={playingArchive.title}
          kind="archive"
          url={playingArchive.streamUrl}
          externalPageUrl={playingArchive.archivePageUrl}
          onClose={() => setPlayingArchive(null)}
        />
      )}
    </>
  );
}

function MissingCard({ item, onSelect }: { item: DiscoverItem; onSelect: () => void }) {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group block w-28 shrink-0 snap-start text-left sm:w-36 md:w-40"
    >
      <div className="relative aspect-2/3 overflow-hidden rounded-xl bg-elevated ring-1 ring-line transition duration-200 group-hover:ring-line-strong group-active:scale-[0.98]">
        {item.posterUrl && !imgFailed ? (
          <img
            src={item.posterUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setImgFailed(true)}
            className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <span className="flex size-full items-center justify-center bg-elevated">
            {item.mediaType === "tv" ? (
              <Tv className="size-8 text-muted/60" />
            ) : (
              <Clapperboard className="size-8 text-muted/60" />
            )}
          </span>
        )}
        <div className="absolute bottom-2 left-2 flex flex-wrap gap-1">
          {item.archiveId && (
            <span className="rounded-md bg-accent px-1.5 py-0.5 text-[0.65rem] leading-4 font-semibold text-white">
              Ücretsiz
            </span>
          )}
          {item.requested && (
            <span className="rounded-md bg-bronze/90 px-1.5 py-0.5 text-[0.65rem] leading-4 font-semibold text-ink">
              İstendi
            </span>
          )}
        </div>
      </div>
      <p className="mt-2 truncate text-sm font-medium">{item.title}</p>
      <p className="truncate text-xs text-muted">
        {[item.year, item.mediaType === "tv" ? "Dizi" : "Film"].filter(Boolean).join(" · ")}
      </p>
    </button>
  );
}

function MissingActionSheet({
  item,
  canPlay,
  onClose,
  onPlayArchive,
  onRequested,
}: {
  item: DiscoverItem;
  canPlay: boolean;
  onClose: () => void;
  onPlayArchive: (stream: { title: string; streamUrl: string; archivePageUrl: string }) => void;
  onRequested: (externalKey: string) => void;
}) {
  const [availability, setAvailability] = useState<DiscoverAvailability | null>(null);
  const [checking, setChecking] = useState(true);
  const [reqBusy, setReqBusy] = useState(false);
  const [reqError, setReqError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({
      title: item.title,
      mediaType: item.mediaType,
      ...(item.year ? { year: String(item.year) } : {}),
      ...(item.tmdbId ? { tmdbId: String(item.tmdbId) } : {}),
      ...(item.archiveId ? { archiveId: item.archiveId } : {}),
    });
    fetch(`/api/discover/availability?${params}`, { credentials: "include", cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<DiscoverAvailability>) : null))
      .then((data) => {
        if (!cancelled) {
          setAvailability(data);
          setChecking(false);
        }
      })
      .catch(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item]);

  const sendRequest = async () => {
    setReqBusy(true);
    setReqError(null);
    try {
      const res = await fetch("/api/requests", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: item.title,
          year: item.year,
          mediaType: item.mediaType,
          posterUrl: item.posterUrl,
        }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(body?.error ?? "İstek gönderilemedi.");
      onRequested(item.externalKey);
    } catch (cause) {
      setReqError(cause instanceof Error ? cause.message : "İstek gönderilemedi.");
    } finally {
      setReqBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={item.title}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4"
    >
      <div className="w-full max-w-md rounded-t-3xl border border-line bg-surface p-5 pb-[max(1.25rem,var(--safe-bottom))] sm:rounded-3xl sm:pb-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {item.posterUrl && (
              <img src={item.posterUrl} alt="" className="h-16 w-11 shrink-0 rounded-lg object-cover ring-1 ring-line" />
            )}
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold">{item.title}</h2>
              <p className="text-xs text-muted">
                {[item.year, item.mediaType === "tv" ? "Dizi" : "Film", "Kütüphanede yok"].filter(Boolean).join(" · ")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Kapat"
            className="rounded-full p-2 text-muted hover:text-cream"
          >
            <X className="size-5" />
          </button>
        </div>

        <div className="mt-5 space-y-3">
          {checking ? (
            <p className="flex items-center justify-center gap-2 py-3 text-sm text-muted">
              <LoaderCircle className="size-4 animate-spin" />
              Yasal kaynaklar kontrol ediliyor…
            </p>
          ) : (
            <>
              {availability?.archiveStream && canPlay && (
                <button
                  type="button"
                  onClick={() => onPlayArchive(availability.archiveStream!)}
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-cream py-3 text-sm font-semibold text-ink transition hover:bg-white"
                >
                  <Play className="size-4 fill-current" />
                  NodePlay&apos;de Ücretsiz İzle (Internet Archive)
                </button>
              )}

              {availability && availability.providers.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted">Yasal platformlarda izle</p>
                  <div className="flex flex-wrap gap-2">
                    {availability.providers.map((provider) => (
                      <a
                        key={`${provider.name}-${provider.type}`}
                        href={provider.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-elevated px-3.5 py-2 text-xs font-semibold text-cream transition hover:border-accent"
                      >
                        {provider.name}
                        <ExternalLink className="size-3.5 text-muted" />
                      </a>
                    ))}
                  </div>
                </div>
              ) : (
                <a
                  href={availability?.fallbackPlatformUrl ?? `https://www.justwatch.com/tr/arama?q=${encodeURIComponent(item.title)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex w-full items-center justify-center gap-2 rounded-full border border-line-strong bg-elevated py-3 text-sm font-semibold text-cream transition hover:border-accent"
                >
                  Yasal Platformlarda Ara
                  <ExternalLink className="size-4 text-muted" />
                </a>
              )}
            </>
          )}

          <button
            type="button"
            disabled={reqBusy || item.requested}
            onClick={() => void sendRequest()}
            className="flex w-full items-center justify-center gap-2 rounded-full border border-bronze/50 py-3 text-sm font-semibold text-bronze transition hover:bg-bronze/10 disabled:opacity-60"
          >
            {reqBusy ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : item.requested ? (
              <Check className="size-4" />
            ) : (
              <Plus className="size-4" />
            )}
            {item.requested ? "İstek gönderildi" : "Bu filmi iste"}
          </button>

          {reqError && (
            <p role="alert" className="text-center text-xs text-bronze">
              {reqError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
