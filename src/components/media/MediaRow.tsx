"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { JfItem } from "@/lib/jellyfin/types";
import { MediaCard, type CardVariant } from "./MediaCard";

const WIDTH: Record<CardVariant, string> = {
  poster: "w-32 md:w-40",
  square: "w-36 md:w-44",
  backdrop: "w-64 md:w-80",
};

export function MediaRow({
  title,
  items = [],
  variant = "poster",
  href,
  children,
}: {
  title: string;
  items?: JfItem[];
  variant?: CardVariant;
  href?: string;
  children?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  if (!children && items.length === 0) return null;

  const scroll = (direction: 1 | -1) => {
    const element = scroller.current;
    element?.scrollBy({ left: direction * element.clientWidth * 0.85, behavior: "smooth" });
  };

  return (
    <section aria-label={title} className="group/row mt-8">
      <div className="px-page mb-3 flex items-center justify-between gap-4">
        <h2 className="text-lg font-semibold tracking-tight md:text-xl">{title}</h2>
        <div className="flex items-center gap-1">
          {href && (
            <Link href={href} className="px-2 py-1 text-sm font-medium text-accent-soft hover:underline">
              Tümü
            </Link>
          )}
          <div className="hidden opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 md:flex">
            <button type="button" onClick={() => scroll(-1)} aria-label="Geri kaydır" className="rounded-full p-1.5 hover:bg-elevated">
              <ChevronLeft className="size-5" />
            </button>
            <button type="button" onClick={() => scroll(1)} aria-label="İleri kaydır" className="rounded-full p-1.5 hover:bg-elevated">
              <ChevronRight className="size-5" />
            </button>
          </div>
        </div>
      </div>
      <div
        ref={scroller}
        className="px-page no-scrollbar flex snap-x scroll-pl-4 gap-3 overflow-x-auto overscroll-x-contain pt-0.5 pb-1 md:scroll-pl-10 md:gap-4"
      >
        {children ??
          items.map((item) => (
            <MediaCard key={item.Id} item={item} variant={variant} className={`shrink-0 snap-start ${WIDTH[variant]}`} />
          ))}
      </div>
    </section>
  );
}
