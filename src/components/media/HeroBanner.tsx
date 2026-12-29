"use client";

import Link from "next/link";
import { Info, Play, Star } from "lucide-react";
import { useState } from "react";
import { getImageUrl } from "@/lib/jellyfin/client";
import type { JfItem } from "@/lib/jellyfin/types";
import { backdropUrl, episodeCode, formatRuntime, posterUrl } from "./media-utils";

export function MetaLine({ item }: { item: JfItem }) {
  const parts = [
    episodeCode(item),
    item.ProductionYear ? String(item.ProductionYear) : null,
    item.Type === "Series" ? null : formatRuntime(item.RunTimeTicks),
    item.OfficialRating,
    item.Genres?.slice(0, 2).join(", "),
  ].filter((part): part is string => Boolean(part));

  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-cream/75">
      {item.CommunityRating ? (
        <span className="flex items-center gap-1 font-medium text-bronze">
          <Star className="size-3.5 fill-current" />
          {item.CommunityRating.toFixed(1)}
        </span>
      ) : null}
      {parts.map((part) => (
        <span key={part} className="before:mr-2 before:text-cream/30 before:content-['·'] first:before:hidden">
          {part}
        </span>
      ))}
    </p>
  );
}

export function TitleArt({ item, className = "" }: { item: JfItem; className?: string }) {
  const [failed, setFailed] = useState(false);
  const logoId = item.ImageTags?.Logo ? item.Id : item.ParentLogoItemId;
  const logoTag = item.ImageTags?.Logo ?? item.ParentLogoImageTag;
  const name = item.Type === "Episode" ? (item.SeriesName ?? item.Name) : item.Name;

  return (
    <h1 className={`text-3xl font-semibold tracking-tight text-balance md:text-5xl ${className}`}>
      {logoId && logoTag && !failed ? (
        <img
          src={getImageUrl(logoId, "Logo", 600, logoTag)}
          alt={name}
          onError={() => setFailed(true)}
          className="max-h-24 max-w-[min(100%,22rem)] object-contain object-left md:max-h-32"
        />
      ) : (
        name
      )}
    </h1>
  );
}

export function HeroBanner({ item }: { item: JfItem }) {
  const image = backdropUrl(item, 1920) ?? posterUrl(item, 800);
  const resume = (item.UserData?.PlaybackPositionTicks ?? 0) > 0;

  return (
    <section className="relative flex min-h-[68svh] items-end overflow-hidden md:min-h-[70vh]">
      {image && (
        <img src={image} alt="" fetchPriority="high" className="absolute inset-0 size-full object-cover object-top" />
      )}
      <div className="absolute inset-0 bg-linear-to-t from-ink via-ink/55 to-ink/10" />
      <div className="absolute inset-0 hidden bg-linear-to-r from-ink/85 via-ink/30 to-transparent md:block" />

      <div className="px-page relative w-full pt-[calc(var(--safe-top)+4rem)] pb-6 md:pb-12">
        <div className="max-w-2xl space-y-3">
          <TitleArt item={item} />
          <MetaLine item={item} />
          {item.Overview && <p className="line-clamp-3 text-sm leading-relaxed text-cream/80 md:text-base">{item.Overview}</p>}
          <div className="flex gap-3 pt-2">
            <Link
              href={`/item/${item.Id}?oynat=1`}
              className="flex flex-1 items-center justify-center gap-2 rounded-full bg-cream px-7 py-3 text-sm font-semibold text-ink transition hover:bg-white sm:flex-none"
            >
              <Play className="size-4 fill-current" />
              {resume ? "Devam Et" : "Oynat"}
            </Link>
            <Link
              href={`/item/${item.Id}`}
              className="flex flex-1 items-center justify-center gap-2 rounded-full border border-line-strong bg-ink/40 px-6 py-3 text-sm font-semibold backdrop-blur transition hover:bg-elevated sm:flex-none"
            >
              <Info className="size-4" />
              Detaylar
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
