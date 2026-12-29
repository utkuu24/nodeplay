'use client';

import { Music2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';

import { getImageUrl } from '@/lib/jellyfin/client';
import {
  buildAudioStreamUrl,
  formatDuration,
  type PlaybackReport,
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  ticksToSeconds,
} from '@/lib/jellyfin/playback';
import type { JfItem } from '@/lib/jellyfin/types';

const PROGRESS_INTERVAL_MS = 10_000;
const RESTART_THRESHOLD_S = 3;

export interface JfAudioItem extends JfItem {
  Artists?: string[] | null;
  AlbumArtist?: string | null;
  Album?: string | null;
  AlbumId?: string | null;
  AlbumPrimaryImageTag?: string | null;
}

export interface AudioPlayerBarProps {
  track: JfAudioItem;
  queue?: JfAudioItem[];
  onSelectTrack?: (track: JfAudioItem) => void;
  onClose: () => void;
  className?: string;
}

export function AudioPlayerBar({
  track: item,
  queue = [],
  onSelectTrack,
  onClose,
  className = 'fixed inset-x-0 bottom-[calc(var(--tabbar-height,0px)+env(safe-area-inset-bottom))] z-40 md:bottom-0 md:pb-[env(safe-area-inset-bottom)]',
}: AudioPlayerBarProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPaused, setIsPaused] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [hasFailed, setHasFailed] = useState(false);

  const [loadedId, setLoadedId] = useState(item.Id);
  if (loadedId !== item.Id) {
    setLoadedId(item.Id);
    setCurrentTime(0);
    setScrubTime(null);
    setMediaDuration(0);
    setHasFailed(false);
  }

  const positionRef = useRef(0);
  const streamStartRef = useRef(0);
  const isReportingRef = useRef(false);

  const duration = ticksToSeconds(item.RunTimeTicks) || mediaDuration;
  const artist = item.Artists?.join(', ') || item.AlbumArtist || '';
  const coverUrl = getCoverUrl(item);

  const queueIndex = queue.findIndex((entry) => entry.Id === item.Id);
  const previousTrack = queueIndex > 0 ? queue[queueIndex - 1] : undefined;
  const nextTrack = queueIndex >= 0 ? queue[queueIndex + 1] : undefined;
  const hasNext = nextTrack !== undefined && onSelectTrack !== undefined;
  const playNext = () => {
    if (nextTrack) onSelectTrack?.(nextTrack);
  };

  const snapshot = useCallback((): PlaybackReport => {
    const audio = audioRef.current;
    return {
      itemId: item.Id,
      positionSeconds: positionRef.current,
      isPaused: audio?.paused ?? true,
      isMuted: audio?.muted ?? false,
      volume: audio?.volume ?? 1,
    };
  }, [item.Id]);

  const reportProgress = useCallback(() => {
    if (isReportingRef.current) void reportPlaybackProgress(snapshot());
  }, [snapshot]);

  const reportStopped = useCallback(() => {
    if (!isReportingRef.current) return;
    isReportingRef.current = false;
    void reportPlaybackStopped(snapshot());
  }, [snapshot]);

  useEffect(() => {
    const timer = setInterval(reportProgress, PROGRESS_INTERVAL_MS);
    window.addEventListener('pagehide', reportStopped);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', reportStopped);
    };
  }, [reportProgress, reportStopped]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    positionRef.current = 0;
    streamStartRef.current = 0;
    audio.src = buildAudioStreamUrl(item.Id);
    audio.play().catch(() => {});
    return () => {
      reportStopped();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    };
  }, [item.Id, reportStopped]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (hasFailed) {
      setHasFailed(false);
      audio.load();
    }
    audio.play().catch(() => {});
  };

  const seekTo = (seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = Math.min(Math.max(0, seconds), Math.max(0, duration - 0.5));
    positionRef.current = target;
    setCurrentTime(target);

    if (streamStartRef.current === 0 && Number.isFinite(audio.duration)) {
      audio.currentTime = target;
      return;
    }
    const wasPaused = audio.paused;
    streamStartRef.current = target;
    audio.src = buildAudioStreamUrl(item.Id, { startSeconds: target });
    if (!wasPaused) audio.play().catch(() => {});
  };

  const previous = () => {
    if (previousTrack && onSelectTrack && positionRef.current <= RESTART_THRESHOLD_S) {
      onSelectTrack(previousTrack);
    } else {
      seekTo(0);
    }
  };

  const handleTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio || audio.readyState === 0 || audio.seeking) return;
    positionRef.current = streamStartRef.current + audio.currentTime;
    setCurrentTime(positionRef.current);
  };

  const handlePlaying = () => {
    setHasFailed(false);
    if (isReportingRef.current) return;
    isReportingRef.current = true;
    void reportPlaybackStart(snapshot());
  };

  const handleEnded = () => {
    positionRef.current = duration;
    reportStopped();
    positionRef.current = 0;
    playNext();
  };

  const handleMediaAction = useEffectEvent((details: MediaSessionActionDetails) => {
    switch (details.action) {
      case 'play':
      case 'pause':
        if ((details.action === 'play') === (audioRef.current?.paused ?? true)) togglePlay();
        break;
      case 'previoustrack':
        previous();
        break;
      case 'nexttrack':
        playNext();
        break;
      case 'seekto':
        if (details.seekTime !== undefined) seekTo(details.seekTime);
        break;
    }
  });

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const { mediaSession } = navigator;
    const actions: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'seekto'];
    if (hasNext) actions.push('nexttrack');
    for (const action of actions) mediaSession.setActionHandler(action, (d) => handleMediaAction(d));
    return () => {
      for (const action of actions) mediaSession.setActionHandler(action, null);
    };
  }, [hasNext]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.Name,
      artist,
      album: item.Album ?? '',
      artwork: coverUrl ? [{ src: coverUrl }] : [],
    });
    return () => {
      navigator.mediaSession.metadata = null;
    };
  }, [item.Name, item.Album, artist, coverUrl]);

  const shownTime = scrubTime ?? currentTime;
  const progress = duration > 0 ? Math.min(100, (shownTime / duration) * 100) : 0;
  const commitScrub = () => {
    if (scrubTime === null) return;
    seekTo(scrubTime);
    setScrubTime(null);
  };

  return (
    <section
      aria-label="Müzik çalar"
      className={`border-t border-[#F5F2EB]/10 bg-[#14161A] text-[#F5F2EB] ${className}`}
    >
      <audio
        ref={audioRef}
        preload="auto"
        onPlay={() => setIsPaused(false)}
        onPause={() => {
          setIsPaused(true);
          if (!audioRef.current?.ended) reportProgress();
        }}
        onPlaying={handlePlaying}
        onTimeUpdate={handleTimeUpdate}
        onSeeked={reportProgress}
        onDurationChange={(event) => {
          const value = event.currentTarget.duration;
          if (Number.isFinite(value) && streamStartRef.current === 0) setMediaDuration(value);
        }}
        onEnded={handleEnded}
        onError={(event) => {
          if (event.currentTarget.hasAttribute('src')) setHasFailed(true);
        }}
      />

      <div className="relative h-1 bg-[#F5F2EB]/15 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-[#60A5FA]">
        <div className="h-full bg-[#3B82F6]" style={{ width: `${progress}%` }} />
        <input
          type="range"
          aria-label="Konum"
          aria-valuetext={`${formatDuration(shownTime)} / ${formatDuration(duration)}`}
          min={0}
          max={duration || 1}
          step={1}
          value={Math.min(shownTime, duration || 1)}
          onChange={(event) => setScrubTime(Number(event.target.value))}
          onPointerUp={commitScrub}
          onKeyUp={commitScrub}
          onBlur={commitScrub}
          className="absolute inset-x-0 -top-3 h-7 w-full cursor-pointer touch-none opacity-0"
        />
      </div>

      <div className="mx-auto flex max-w-screen-2xl items-center gap-3 px-3 py-2">
        {coverUrl ? (
          <img src={coverUrl} alt="" className="size-12 shrink-0 rounded-md object-cover" />
        ) : (
          <div className="grid size-12 shrink-0 place-items-center rounded-md bg-[#0B0C0E]">
            <Music2 className="size-5 text-[#F5F2EB]/60" />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{item.Name}</p>
          <p role={hasFailed ? 'alert' : undefined} className="truncate text-sm text-[#F5F2EB]/70">
            {hasFailed ? 'Parça çalınamadı' : artist}
          </p>
        </div>

        <span className="hidden text-sm text-[#F5F2EB]/70 tabular-nums sm:block">
          {formatDuration(shownTime)} / {formatDuration(duration)}
        </span>
        <div className="flex shrink-0 items-center">
          <BarButton label="Önceki" onClick={previous} className="hidden sm:grid">
            <SkipBack className="size-5 fill-current" />
          </BarButton>
          <BarButton label={isPaused ? 'Çal' : 'Duraklat'} onClick={togglePlay} className="grid">
            {isPaused ? (
              <Play className="size-6 fill-current" />
            ) : (
              <Pause className="size-6 fill-current" />
            )}
          </BarButton>
          <BarButton label="Sonraki" onClick={playNext} disabled={!hasNext} className="grid">
            <SkipForward className="size-5 fill-current" />
          </BarButton>
          <BarButton label="Müzik çaları kapat" onClick={onClose} className="grid">
            <X className="size-5" />
          </BarButton>
        </div>
      </div>
    </section>
  );
}

export default AudioPlayerBar;

function getCoverUrl(item: JfAudioItem): string | null {
  const ownTag = item.ImageTags?.Primary;
  if (ownTag) return getImageUrl(item.Id, 'Primary', 512, ownTag);
  if (item.AlbumId && item.AlbumPrimaryImageTag) {
    return getImageUrl(item.AlbumId, 'Primary', 512, item.AlbumPrimaryImageTag);
  }
  return null;
}

function BarButton({
  label,
  onClick,
  disabled = false,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={`size-11 cursor-pointer touch-manipulation place-items-center rounded-full transition-colors hover:bg-[#F5F2EB]/10 focus-visible:outline-2 focus-visible:outline-[#60A5FA] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent ${className}`}
    >
      {children}
    </button>
  );
}
