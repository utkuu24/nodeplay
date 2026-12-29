"use client";

import { ArrowLeft, ExternalLink } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  ticksToSeconds,
} from "@/lib/jellyfin/playback";

export interface OnlineVideoModalProps {
  title: string;
  kind: "youtube" | "archive";
  url: string;
  itemId?: string;
  initialPositionTicks?: number;
  externalPageUrl?: string;
  onClose: () => void;
}

export function OnlineVideoModal({
  title,
  kind,
  url,
  itemId,
  initialPositionTicks,
  externalPageUrl,
  onClose,
}: OnlineVideoModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (kind !== "archive" || !itemId) return;
    const video = videoRef.current;
    if (!video) return;

    const initialSec = ticksToSeconds(initialPositionTicks);
    const onLoaded = () => {
      if (initialSec > 5 && Number.isFinite(video.duration) && initialSec < video.duration - 10) {
        video.currentTime = initialSec;
      }
    };
    const onPlay = () => {
      if (!startedRef.current) {
        startedRef.current = true;
        void reportPlaybackStart({ itemId, positionSeconds: video.currentTime, mode: "direct" });
      }
    };
    const interval = window.setInterval(() => {
      if (!video.paused && startedRef.current) {
        void reportPlaybackProgress({
          itemId,
          positionSeconds: video.currentTime,
          isPaused: video.paused,
          mode: "direct",
        });
      }
    }, 10_000);

    video.addEventListener("loadedmetadata", onLoaded);
    video.addEventListener("play", onPlay);
    return () => {
      window.clearInterval(interval);
      video.removeEventListener("loadedmetadata", onLoaded);
      video.removeEventListener("play", onPlay);
      if (startedRef.current) {
        void reportPlaybackStopped({
          itemId,
          positionSeconds: video.currentTime || 0,
          mode: "direct",
        });
      }
    };
  }, [kind, itemId, initialPositionTicks]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${title} oynatıcı`}
      className="fixed inset-0 z-50 flex flex-col bg-black"
    >
      <header className="flex items-center justify-between gap-3 border-b border-white/10 bg-black/90 px-4 pt-[max(0.75rem,var(--safe-top))] pb-3">
        <button
          type="button"
          onClick={onClose}
          className="flex min-h-10 items-center gap-2 rounded-full border border-white/15 px-3.5 text-sm font-medium text-cream hover:bg-white/10"
        >
          <ArrowLeft className="size-4" />
          Geri
        </button>
        <p className="min-w-0 flex-1 truncate text-center text-sm font-semibold text-cream">{title}</p>
        {externalPageUrl ? (
          <a
            href={externalPageUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-10 items-center gap-1.5 rounded-full border border-white/15 px-3 text-xs font-medium text-muted hover:text-cream"
          >
            Kaynak
            <ExternalLink className="size-3.5" />
          </a>
        ) : (
          <span className="w-16" />
        )}
      </header>

      <div className="flex min-h-0 flex-1 items-center justify-center bg-black pb-[var(--safe-bottom)]">
        {kind === "youtube" ? (
          <iframe
            src={url}
            title={title}
            className="aspect-video max-h-full w-full max-w-6xl border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : (
          <video
            ref={videoRef}
            src={url}
            controls
            autoPlay
            playsInline
            className="max-h-full w-full max-w-6xl bg-black"
          />
        )}
      </div>
    </div>
  );
}
