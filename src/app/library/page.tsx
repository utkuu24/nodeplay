"use client";

import Link from "next/link";
import { Clapperboard, Folder, ListMusic, Music, Tv } from "lucide-react";
import { AppShell, ErrorNotice, PageHeader } from "@/components/layout/AppShell";
import { LibraryBrowser } from "@/components/media/LibraryBrowser";
import { useAsync } from "@/components/media/useAsync";
import { getUserViews } from "@/lib/jellyfin/client";

const ICONS: Record<string, typeof Folder> = {
  movies: Clapperboard,
  tvshows: Tv,
  music: Music,
  playlists: ListMusic,
};

export default function LibraryPage() {
  return (
    <AppShell active="library">
      <PageHeader title="Kütüphane" />
      <Libraries />
      <LibraryBrowser />
    </AppShell>
  );
}

function Libraries() {
  const { data: views, error, reload } = useAsync("views", getUserViews);

  if (error && !views) return <ErrorNotice message={error} onRetry={reload} />;

  return (
    <nav aria-label="Kütüphaneler" className="px-page mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
      {views
        ? views.map((view) => {
            const Icon = ICONS[view.CollectionType ?? ""] ?? Folder;
            return (
              <Link
                key={view.Id}
                href={`/library/${view.Id}`}
                className="flex items-center gap-3 rounded-xl border border-line bg-surface p-4 transition hover:border-line-strong hover:bg-elevated active:scale-[0.98]"
              >
                <Icon className="size-5 shrink-0 text-bronze" />
                <span className="truncate text-sm font-semibold">{view.Name}</span>
              </Link>
            );
          })
        : Array.from({ length: 4 }, (_, i) => <div key={i} className="skeleton h-14 rounded-xl" />)}
    </nav>
  );
}
