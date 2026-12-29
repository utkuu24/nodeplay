"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Check, ChevronLeft, Heart, Info, Play, Volume2 } from "lucide-react";
import { Suspense, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { useAuth } from "@/components/auth/AuthProvider";
import { AppShell, ErrorNotice, PageSkeleton } from "@/components/layout/AppShell";
import { MetaLine, TitleArt } from "@/components/media/HeroBanner";
import { Artwork, LanguageBadge, MediaGrid, OnlineBadge } from "@/components/media/MediaCard";
import { MediaRow } from "@/components/media/MediaRow";
import {
  backdropUrl,
  episodeCode,
  errorMessage,
  formatRuntime,
  landscapeUrl,
  posterUrl,
} from "@/components/media/media-utils";
import { useAsync } from "@/components/media/useAsync";
import { NodePlayVideoPlayer } from "@/components/player/NodePlayVideoPlayer";
import { OnlineVideoModal } from "@/components/player/OnlineVideoModal";
import {
  getEpisodes,
  getImageUrl,
  getItem,
  getItems,
  getSeasons,
  JellyfinApiError,
  toggleFavorite,
  togglePlayed,
} from "@/lib/jellyfin/client";
import { formatDuration, ticksToSeconds } from "@/lib/jellyfin/playback";
import type { JfItem, JfItemsResponse, JfPerson } from "@/lib/jellyfin/types";
import { useAudioPlayer } from "../../providers";

const VIDEO_TYPES = ["Movie", "Episode", "Video", "MusicVideo", "Trailer"];

export default function ItemPage() {
  return (
    <AppShell>
      <Suspense fallback={<PageSkeleton />}>
        <ItemRoute />
      </Suspense>
    </AppShell>
  );
}

function ItemRoute() {
  const { id } = useParams<{ id: string }>();
  const autoPlay = useSearchParams().get("oynat") === "1";
  return <ItemDetail key={id} id={id} autoPlay={autoPlay} />;
}

interface Detail {
  item: JfItem;
  seasons: JfItem[];
  episodes: JfItem[];
  tracks: JfItem[];
  children: JfItem[];
}

async function loadDetail(id: string): Promise<Detail> {
  const item = await getItem(id);
  const detail: Detail = { item, seasons: [], episodes: [], tracks: [], children: [] };

  if (item.Type === "Series") {
    [detail.seasons, detail.episodes] = await Promise.all([getSeasons(id), getEpisodes(id)]);
  } else if (item.Type === "Season" && item.SeriesId) {
    detail.episodes = await getEpisodes(item.SeriesId, id);
  } else if (item.Type === "Episode" && item.SeriesId) {
    detail.episodes = await getEpisodes(item.SeriesId);
  } else if (item.Type === "MusicAlbum") {
    detail.tracks = (
      await getItems({
        parentId: id,
        recursive: true,
        includeItemTypes: "Audio",
        sortBy: "ParentIndexNumber,IndexNumber,SortName",
      })
    ).Items;
  } else if (item.Type === "MusicArtist") {
    const params = new URLSearchParams({
      AlbumArtistIds: id,
      IncludeItemTypes: "MusicAlbum",
      Recursive: "true",
      SortBy: "ProductionYear,SortName",
      SortOrder: "Descending",
    });
    const response = await fetch(`/api/jf/Items?${params}`, { credentials: "include", cache: "no-store" });
    if (!response.ok) throw new JellyfinApiError(response.status, response.statusText, "Items");
    detail.children = ((await response.json()) as JfItemsResponse).Items;
  } else if (item.Type === "Person") {
    detail.children = (
      await getItems({ personIds: id, recursive: true, includeItemTypes: "Movie,Series", sortBy: "PremiereDate", sortOrder: "Descending" })
    ).Items;
  } else if (item.IsFolder) {
    detail.children = (await getItems({ parentId: id })).Items;
  }
  return detail;
}

function pickEpisode(episodes: JfItem[]): JfItem | null {
  const regular = episodes.filter((e) => e.ParentIndexNumber !== 0);
  const list = regular.length ? regular : episodes;
  return (
    list.find((e) => (e.UserData?.PlaybackPositionTicks ?? 0) > 0) ??
    list.find((e) => !e.UserData?.Played) ??
    list[0] ??
    null
  );
}

function ItemDetail({ id, autoPlay }: { id: string; autoPlay: boolean }) {
  const router = useRouter();
  const { user } = useAuth();
  const audio = useAudioPlayer();
  const { data, error, reload, mutate } = useAsync(`item:${id}`, () => loadDetail(id));
  const [playing, setPlaying] = useState<JfItem | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useLayoutEffect(() => () => setPlaying(null), []);

  const playerOpen = playing !== null;
  useEffect(() => {
    if (!playerOpen) return;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, [playerOpen]);

  const item = data?.item;
  const target: JfItem | null = !data
    ? null
    : VIDEO_TYPES.includes(data.item.Type)
      ? data.item
      : data.item.Type === "Series" || data.item.Type === "Season"
        ? pickEpisode(data.episodes)
        : data.item.Type === "Audio"
          ? data.item
          : (data.tracks[0] ?? null);

  const play = (next: JfItem, queue?: JfItem[]) => {
    if (user?.Policy?.EnableMediaPlayback === false) {
      setActionError("Üyeliğin onay bekliyor. İzleme, yönetici onayından sonra açılır.");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (next.Type === "Audio") {
      audio.play(next, queue);
    } else {
      audio.stop();
      setPlaying(next);
    }
  };

  const autoStart = useEffectEvent(() => {
    if (!target) return;
    play(target, data?.tracks);
    router.replace(`/item/${id}`, { scroll: false });
  });
  const targetId = target?.Id;
  useEffect(() => {
    if (!autoPlay || !targetId) return;
    const timer = window.setTimeout(autoStart, 0);
    return () => window.clearTimeout(timer);
  }, [autoPlay, targetId]);

  if (!data || !item) {
    return (
      <>
        <BackButton />
        {error ? (
          <div className="pt-[calc(var(--safe-top)+4rem)]">
            <ErrorNotice message={error} onRetry={reload} />
          </div>
        ) : (
          <PageSkeleton />
        )}
      </>
    );
  }

  const userData = item.UserData;
  const favorite = userData?.IsFavorite ?? false;
  const played = userData?.Played ?? false;

  const toggle = async (field: "IsFavorite" | "Played", value: boolean) => {
    const apply = (next: boolean) =>
      mutate((d) => ({
        ...d,
        item: {
          ...d.item,
          UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, ...d.item.UserData, [field]: next },
        },
      }));
    setActionError(null);
    apply(value);
    try {
      await (field === "IsFavorite" ? toggleFavorite(item.Id, value) : togglePlayed(item.Id, value));
      if (field === "Played") reload();
    } catch (cause) {
      apply(!value);
      setActionError(errorMessage(cause));
    }
  };

  const closePlayer = () => {
    setPlaying(null);
    window.setTimeout(reload, 800);
  };

  const nextEpisode =
    playing?.Type === "Episode"
      ? data.episodes[data.episodes.findIndex((e) => e.Id === playing.Id) + 1 || data.episodes.length]
      : undefined;

  const position = target?.UserData?.PlaybackPositionTicks ?? 0;
  const remaining = position && target?.RunTimeTicks ? formatRuntime(target.RunTimeTicks - position) : null;
  const playLabel = [position ? "Devam Et" : "Oynat", target && target.Id !== item.Id ? episodeCode(target) : null]
    .filter(Boolean)
    .join(" · ");

  const backdrop = backdropUrl(item);
  const people = item.People ?? [];
  const cast = people.filter((p) => p.Type === "Actor" || p.Type === "GuestStar");
  const names = (type: string) => [...new Set(people.filter((p) => p.Type === type).map((p) => p.Name))].join(", ");
  const facts = [
    ["Yönetmen", names("Director")],
    ["Senaryo", names("Writer")],
    ["Tür", item.Genres?.join(", ")],
    ["Stüdyo", item.Studios?.map((s) => s.Name).join(", ")],
  ].filter((fact): fact is [string, string] => Boolean(fact[1]));
  const square = item.Type === "MusicAlbum" || item.Type === "Audio" || item.Type === "MusicArtist";

  return (
    <>
      <BackButton />

      <div className="relative h-[34svh] min-h-52 md:h-[52vh]">
        {backdrop && (
          <img src={backdrop} alt="" fetchPriority="high" className="absolute inset-0 size-full object-cover object-top" />
        )}
        <div className="absolute inset-0 bg-linear-to-t from-ink via-ink/40 to-ink/20" />
      </div>

      <div className="px-page relative -mt-20 flex flex-col gap-5 md:-mt-40 md:flex-row md:gap-8">
        <div
          className={`w-32 shrink-0 self-start overflow-hidden rounded-xl shadow-2xl ring-1 ring-line-strong md:w-56 ${
            square ? "aspect-square" : "aspect-2/3"
          }`}
        >
          <Artwork src={posterUrl(item, 500)} type={item.Type} />
        </div>

        <div className="min-w-0 flex-1 space-y-4 md:pt-16">
          {(item.Type === "Episode" || item.Type === "Season") && item.SeriesId && (
            <Link href={`/item/${item.SeriesId}`} className="text-sm font-medium text-accent-soft hover:underline">
              {item.SeriesName}
              {item.Type === "Episode" && ` · ${episodeCode(item) ?? ""}`}
            </Link>
          )}
          {item.Type === "Episode" ? (
            <h1 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">{item.Name}</h1>
          ) : (
            <TitleArt item={item} />
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <MetaLine item={item} />
            <OnlineBadge item={item} />
            {item.OnlineSource && (
              <span className="text-xs text-muted">
                {item.OnlineSource.Kind === "youtube" ? "YouTube" : "Internet Archive"}
              </span>
            )}
            <LanguageBadge item={item} className="border border-line-strong" />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {target && (
              <button
                type="button"
                onClick={() => play(target, data.tracks)}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-cream px-8 py-3 text-sm font-semibold text-ink transition hover:bg-white sm:w-auto"
              >
                <Play className="size-4 fill-current" />
                {playLabel}
              </button>
            )}
            {item.Type !== "Person" && (
              <>
                <ToggleButton pressed={favorite} onClick={() => void toggle("IsFavorite", !favorite)} label="Favori">
                  <Heart className={`size-4 ${favorite ? "fill-bronze text-bronze" : ""}`} />
                </ToggleButton>
                {item.Type !== "MusicArtist" && (
                  <ToggleButton
                    pressed={played}
                    onClick={() => void toggle("Played", !played)}
                    label={square ? "Dinlendi" : "İzlendi"}
                  >
                    <Check className={`size-4 ${played ? "text-accent-soft" : ""}`} strokeWidth={played ? 3 : 2} />
                  </ToggleButton>
                )}
              </>
            )}
          </div>
          {remaining && <p className="text-xs text-muted">{remaining} kaldı</p>}
          {actionError && (
            <p role="alert" className="text-sm text-bronze">
              {actionError}
            </p>
          )}
        </div>
      </div>

      <div className="px-page mt-6 grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {item.Overview ? <Overview text={item.Overview} /> : <div />}
        {facts.length > 0 && (
          <dl className="space-y-2 text-sm">
            {facts.map(([label, value]) => (
              <div key={label} className="flex gap-3">
                <dt className="w-20 shrink-0 text-muted">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>

      {(item.Type === "Series" || item.Type === "Season") && (
        <EpisodeList
          seasons={data.seasons}
          episodes={data.episodes}
          initialSeasonId={target?.SeasonId ?? undefined}
          onPlay={play}
        />
      )}

      {data.tracks.length > 0 && (
        <TrackList tracks={data.tracks} currentId={audio.track?.Id} onPlay={(t) => play(t, data.tracks)} />
      )}

      {data.children.length > 0 && (
        <section className="mt-8">
          <h2 className="px-page mb-3 text-lg font-semibold">
            {item.Type === "Person" ? "Yapımlar" : item.Type === "MusicArtist" ? "Albümler" : "İçerikler"}
          </h2>
          <MediaGrid items={data.children} variant={item.Type === "MusicArtist" ? "square" : "poster"} />
        </section>
      )}

      {cast.length > 0 && <CastRow cast={cast} />}

      {item.Type === "Episode" && data.episodes.length > 1 && (
        <MediaRow
          title="Bu Sezonun Bölümleri"
          items={data.episodes.filter((e) => e.SeasonId === item.SeasonId && e.Id !== item.Id)}
          variant="backdrop"
        />
      )}

      {playing && user && playing.OnlineSource ? (
        <OnlineVideoModal
          title={playing.Name}
          kind={playing.OnlineSource.Kind}
          url={playing.OnlineSource.Url}
          itemId={playing.Id}
          initialPositionTicks={playing.UserData?.PlaybackPositionTicks ?? 0}
          onClose={closePlayer}
        />
      ) : (
        playing &&
        user && (
          <div role="dialog" aria-modal="true" aria-label="Video oynatıcı" className="fixed inset-0 z-50 bg-black">
            <NodePlayVideoPlayer
              item={playing}
              userId={user.Id}
              nextEpisode={nextEpisode}
              onBack={closePlayer}
              onPlayNext={play}
            />
          </div>
        )
      )}
    </>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      aria-label="Geri"
      onClick={() => (window.history.length > 1 ? router.back() : router.push("/"))}
      className="fixed top-[calc(var(--safe-top)+0.75rem)] left-[max(1rem,var(--safe-left))] z-30 flex size-10 items-center justify-center rounded-full border border-line-strong bg-ink/70 backdrop-blur md:left-64"
    >
      <ChevronLeft className="size-5" />
    </button>
  );
}

function ToggleButton({
  pressed,
  onClick,
  label,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className="flex flex-1 items-center justify-center gap-2 rounded-full border border-line-strong px-5 py-3 text-sm font-medium transition hover:bg-elevated aria-pressed:bg-elevated sm:flex-none"
    >
      {children}
      {label}
    </button>
  );
}

function Overview({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <p className={`text-sm leading-relaxed whitespace-pre-line text-cream/80 md:text-base ${open ? "" : "line-clamp-4"}`}>
        {text}
      </p>
      {text.length > 240 && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 py-1 text-sm font-medium text-accent-soft">
          {open ? "Daha az göster" : "Devamını oku"}
        </button>
      )}
    </div>
  );
}

function EpisodeList({
  seasons,
  episodes,
  initialSeasonId,
  onPlay,
}: {
  seasons: JfItem[];
  episodes: JfItem[];
  initialSeasonId?: string;
  onPlay: (episode: JfItem) => void;
}) {
  const [selected, setSelected] = useState<string | undefined>(initialSeasonId);
  const seasonId = selected ?? seasons[0]?.Id;
  const visible = seasons.length ? episodes.filter((e) => e.SeasonId === seasonId) : episodes;

  return (
    <section aria-label="Bölümler" className="mt-8">
      <h2 className="px-page mb-3 text-lg font-semibold">Bölümler</h2>
      {seasons.length > 1 && (
        <div className="px-page no-scrollbar mb-4 flex gap-2 overflow-x-auto py-1">
          {seasons.map((season) => (
            <button
              key={season.Id}
              type="button"
              aria-pressed={season.Id === seasonId}
              onClick={() => setSelected(season.Id)}
              className="shrink-0 rounded-full border border-line px-4 py-2 text-sm font-medium text-muted aria-pressed:border-cream aria-pressed:bg-cream aria-pressed:text-ink"
            >
              {season.Name}
            </button>
          ))}
        </div>
      )}
      {visible.length === 0 && <p className="px-page text-sm text-muted">Bu sezonda bölüm yok.</p>}
      <ul className="px-page space-y-2">
        {visible.map((episode) => {
          const progress = episode.UserData?.PlayedPercentage ?? 0;
          return (
            <li key={episode.Id} className="flex gap-3 rounded-xl border border-line bg-surface p-2 md:gap-4 md:p-3">
              <button
                type="button"
                onClick={() => onPlay(episode)}
                aria-label={`${episode.Name} bölümünü oynat`}
                className="group relative aspect-video w-32 shrink-0 self-start overflow-hidden rounded-lg md:w-52"
              >
                <Artwork src={landscapeUrl(episode, 480)} type="Episode" />
                <span className="absolute inset-0 flex items-center justify-center bg-ink/25 group-hover:bg-ink/50">
                  <Play className="size-6 fill-current drop-shadow" />
                </span>
                {progress > 0 && progress < 100 && (
                  <span className="absolute inset-x-1.5 bottom-1.5 h-1 rounded-full bg-ink/70">
                    <span className="block h-full rounded-full bg-accent-soft" style={{ width: `${progress}%` }} />
                  </span>
                )}
              </button>
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-sm font-semibold">
                  {episode.IndexNumber != null && <span className="text-muted">{episode.IndexNumber}. </span>}
                  {episode.Name}
                </p>
                <p className="mt-0.5 flex items-center gap-2 text-xs text-muted">
                  {formatRuntime(episode.RunTimeTicks)}
                  {episode.UserData?.Played && (
                    <span className="flex items-center gap-1 text-accent-soft">
                      <Check className="size-3" strokeWidth={3} /> İzlendi
                    </span>
                  )}
                </p>
                {episode.Overview && (
                  <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted md:line-clamp-3 md:text-sm">
                    {episode.Overview}
                  </p>
                )}
              </div>
              <Link
                href={`/item/${episode.Id}`}
                aria-label={`${episode.Name} ayrıntıları`}
                className="self-center p-2 text-muted hover:text-cream"
              >
                <Info className="size-5" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function TrackList({
  tracks,
  currentId,
  onPlay,
}: {
  tracks: JfItem[];
  currentId?: string;
  onPlay: (track: JfItem) => void;
}) {
  return (
    <section aria-label="Parçalar" className="mt-8">
      <h2 className="px-page mb-3 text-lg font-semibold">Parçalar</h2>
      <ol className="px-page">
        {tracks.map((track, index) => {
          const current = track.Id === currentId;
          const artists = (track as JfItem & { Artists?: string[] }).Artists?.join(", ");
          return (
            <li key={track.Id} className="border-b border-line last:border-0">
              <button
                type="button"
                onClick={() => onPlay(track)}
                aria-current={current || undefined}
                className="flex w-full items-center gap-4 rounded-lg px-2 py-3 text-left hover:bg-surface"
              >
                <span className="w-6 shrink-0 text-center text-sm text-muted tabular-nums">
                  {current ? <Volume2 className="mx-auto size-4 text-accent-soft" /> : (track.IndexNumber ?? index + 1)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-sm font-medium ${current ? "text-accent-soft" : ""}`}>{track.Name}</span>
                  {artists && <span className="block truncate text-xs text-muted">{artists}</span>}
                </span>
                <span className="text-xs text-muted tabular-nums">
                  {track.RunTimeTicks ? formatDuration(ticksToSeconds(track.RunTimeTicks)) : ""}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function CastRow({ cast }: { cast: JfPerson[] }) {
  return (
    <MediaRow title="Oyuncular">
      {cast.slice(0, 30).map((person, index) => (
        <Link key={`${person.Id}-${index}`} href={`/item/${person.Id}`} className="w-24 shrink-0 snap-start text-center md:w-28">
          <span className="mx-auto block size-20 overflow-hidden rounded-full ring-1 ring-line md:size-24">
            <Artwork
              src={person.PrimaryImageTag ? getImageUrl(person.Id, "Primary", 200, person.PrimaryImageTag) : null}
              type="Person"
            />
          </span>
          <span className="mt-2 block truncate text-xs font-medium">{person.Name}</span>
          {person.Role && <span className="block truncate text-xs text-muted">{person.Role}</span>}
        </Link>
      ))}
    </MediaRow>
  );
}
