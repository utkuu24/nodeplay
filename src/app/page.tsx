"use client";

import Link from "next/link";
import { Clapperboard } from "lucide-react";
import { AppShell, ErrorNotice, PageSkeleton } from "@/components/layout/AppShell";
import { HeroBanner } from "@/components/media/HeroBanner";
import { Artwork } from "@/components/media/MediaCard";
import { MediaRow } from "@/components/media/MediaRow";
import { landscapeUrl } from "@/components/media/media-utils";
import { useAsync } from "@/components/media/useAsync";
import { getItem, getLatestItems, getNextUp, getResumeItems, getUserViews } from "@/lib/jellyfin/client";
import type { JfItem } from "@/lib/jellyfin/types";

export default function HomePage() {
  return (
    <AppShell active="home">
      <Home />
    </AppShell>
  );
}

async function loadHome() {
  const [resume, nextUp, views] = await Promise.all([getResumeItems(), getNextUp(), getUserViews()]);
  const latest = await Promise.all(
    views
      .filter((view) => view.CollectionType !== "playlists" && view.CollectionType !== "boxsets")
      .map(async (view) => ({ view, items: await getLatestItems(view.Id).catch(() => [] as JfItem[]) })),
  );

  const candidates = latest.flatMap((row) => row.items).filter((i) => i.Type === "Movie" || i.Type === "Series");
  const pick =
    candidates.find((i) => i.BackdropImageTags?.length) ??
    resume[0] ??
    candidates[0] ??
    null;
  const hero = pick ? await getItem(pick.Id).catch(() => pick) : null;

  return { hero, resume, nextUp, views, latest };
}

function Home() {
  const { data, error, reload } = useAsync("home", loadHome);

  if (!data) return error ? <ErrorNotice message={error} onRetry={reload} /> : <PageSkeleton />;
  const { hero, resume, nextUp, views, latest } = data;

  return (
    <>
      {error && <ErrorNotice message={error} onRetry={reload} />}
      {hero ? (
        <HeroBanner item={hero} />
      ) : (
        <div className="px-page pt-[calc(var(--safe-top)+3rem)] text-center">
          <Clapperboard className="mx-auto size-10 text-bronze" />
          <h1 className="mt-4 text-xl font-semibold">Henüz içerik yok</h1>
          <p className="mt-2 text-sm text-muted">Jellyfin&apos;e medya ekleyip Ayarlar&apos;dan kütüphaneleri tara.</p>
        </div>
      )}
      <MediaRow title="İzlemeye Devam Et" items={resume} variant="backdrop" />
      <MediaRow title="Sıradaki Bölümler" items={nextUp} variant="backdrop" />
      {views.length > 0 && (
        <MediaRow title="Kütüphanelerim" href="/library">
          {views.map((view) => (
            <Link
              key={view.Id}
              href={`/library/${view.Id}`}
              className="group relative aspect-video w-52 shrink-0 snap-start overflow-hidden rounded-xl ring-1 ring-line hover:ring-line-strong md:w-64"
            >
              <Artwork src={landscapeUrl(view)} type="CollectionFolder" />
              <span className="absolute inset-0 flex items-end bg-linear-to-t from-ink/90 to-ink/10 p-3 font-semibold">
                {view.Name}
              </span>
            </Link>
          ))}
        </MediaRow>
      )}
      {latest.map(({ view, items }) => (
        <MediaRow
          key={view.Id}
          title={`Son Eklenenler · ${view.Name}`}
          items={items}
          variant={view.CollectionType === "music" ? "square" : "poster"}
          href={`/library/${view.Id}`}
        />
      ))}
    </>
  );
}
