"use client";

import Link from "next/link";
import { Check, Clapperboard, Disc3, Folder, Heart, Play, Tv, User } from "lucide-react";
import { useState } from "react";
import type { JfItem } from "@/lib/jellyfin/types";
import { itemHref, itemSubtitle, landscapeUrl, posterUrl } from "./media-utils";

export type CardVariant = "poster" | "backdrop" | "square";

const ASPECT: Record<CardVariant, string> = {
  poster: "aspect-2/3",
  backdrop: "aspect-video",
  square: "aspect-square",
};

export function FallbackIcon({ type, className }: { type: string; className?: string }) {
  if (type === "MusicAlbum" || type === "MusicArtist" || type === "Audio") return <Disc3 className={className} />;
  if (type === "Person") return <User className={className} />;
  if (type === "Series" || type === "Episode" || type === "Season") return <Tv className={className} />;
  if (type === "CollectionFolder" || type === "Folder" || type === "BoxSet") return <Folder className={className} />;
  return <Clapperboard className={className} />;
}

export function Artwork({ src, type, className = "" }: { src: string | null; type: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) {
    return (
      <span className={`flex size-full items-center justify-center bg-elevated ${className}`}>
        <FallbackIcon type={type} className="size-8 text-muted/60" />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(src)}
      className={`size-full object-cover ${className}`}
    />
  );
}

export function LanguageBadge({ item, className = "" }: { item: JfItem; className?: string }) {
  const label = [item.HasTurkishAudio && "Dublaj", item.HasTurkishSubtitles && "Altyazı"].filter(Boolean).join(" + ");
  if (!label) return null;
  return (
    <span className={`rounded-md bg-ink/80 px-1.5 py-0.5 text-[0.65rem] leading-4 font-semibold text-cream ${className}`}>
      {label}
    </span>
  );
}

export function OnlineBadge({ item, className = "" }: { item: JfItem; className?: string }) {
  if (!item.OnlineSource) return null;
  return (
    <span
      className={`rounded-md bg-bronze/90 px-1.5 py-0.5 text-[0.65rem] leading-4 font-semibold text-ink ${className}`}
    >
      Çevrimiçi
    </span>
  );
}

export function MediaCard({
  item,
  variant = "poster",
  className = "",
}: {
  item: JfItem;
  variant?: CardVariant;
  className?: string;
}) {
  const isEpisode = item.Type === "Episode";
  const title = isEpisode ? (item.SeriesName ?? item.Name) : item.Name;
  const subtitle = itemSubtitle(item);
  const src = variant === "backdrop" ? landscapeUrl(item) : posterUrl(item);
  const data = item.UserData;
  const progress = data?.PlayedPercentage && data.PlayedPercentage < 100 ? data.PlayedPercentage : 0;
  const playable = variant === "backdrop" && !item.IsFolder;

  return (
    <Link href={itemHref(item)} className={`group block min-w-0 ${className}`}>
      <div
        className={`relative overflow-hidden rounded-xl ring-1 ring-line transition duration-200 group-hover:ring-line-strong group-active:scale-[0.98] ${ASPECT[variant]}`}
      >
        <Artwork
          src={src}
          type={item.Type}
          className="transition-transform duration-300 group-hover:scale-[1.03]"
        />
        {playable && (
          <span className="absolute inset-0 flex items-center justify-center bg-ink/40 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <span className="flex size-12 items-center justify-center rounded-full bg-cream text-ink">
              <Play className="size-5 translate-x-0.5 fill-current" />
            </span>
          </span>
        )}
        {data?.IsFavorite && (
          <span className="absolute top-2 left-2 rounded-full bg-ink/75 p-1.5 text-bronze backdrop-blur">
            <Heart className="size-3.5 fill-current" aria-label="Favori" />
          </span>
        )}
        {data?.Played ? (
          <span className="absolute top-2 right-2 rounded-full bg-accent p-1 text-white">
            <Check className="size-3.5" strokeWidth={3} aria-label="İzlendi" />
          </span>
        ) : data?.UnplayedItemCount ? (
          <span className="absolute top-2 right-2 rounded-full bg-ink/75 px-2 py-0.5 text-xs font-semibold backdrop-blur">
            {data.UnplayedItemCount}
          </span>
        ) : null}
        <div className={`absolute left-2 flex flex-wrap gap-1 ${progress > 0 ? "bottom-5" : "bottom-2"}`}>
          <OnlineBadge item={item} />
          <LanguageBadge item={item} />
        </div>
        {progress > 0 && (
          <span className="absolute inset-x-2 bottom-2 h-1 overflow-hidden rounded-full bg-ink/70">
            <span className="block h-full rounded-full bg-accent-soft" style={{ width: `${progress}%` }} />
          </span>
        )}
      </div>
      <p className="mt-2 truncate text-sm font-medium">{title}</p>
      {subtitle && <p className="truncate text-xs text-muted">{subtitle}</p>}
    </Link>
  );
}

export function MediaGrid({ items, variant = "poster" }: { items: JfItem[]; variant?: CardVariant }) {
  const columns =
    variant === "backdrop"
      ? "grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5"
      : "grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8";
  return (
    <div className={`px-page grid gap-x-3 gap-y-5 md:gap-x-4 ${columns}`}>
      {items.map((item) => (
        <MediaCard key={item.Id} item={item} variant={variant} />
      ))}
    </div>
  );
}
