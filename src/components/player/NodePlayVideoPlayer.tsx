'use client';

import type Hls from 'hls.js';
import type { HlsConfig } from 'hls.js';
import {
  Airplay,
  ArrowLeft,
  AudioLines,
  Captions,
  Check,
  Gauge,
  LoaderCircle,
  Maximize,
  Minimize,
  Minus,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Search,
  Settings,
  SkipForward,
  Trash2,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { getImageUrl } from '@/lib/jellyfin/client';
import {
  buildStreamUrl,
  buildSubtitleUrl,
  formatDuration,
  getPlaybackInfo,
  isSafariBrowser,
  isTextSubtitle,
  type PlaybackReport,
  QUALITY_PRESETS,
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  type StreamDescriptor,
  ticksToSeconds,
} from '@/lib/jellyfin/playback';
import type { JfItem, JfMediaSource, JfMediaStream } from '@/lib/jellyfin/types';

import {
  readSubtitleMemory,
  removeSubtitle,
  storeSubtitleMemory,
  type SubtitleMemory,
} from './subtitle-search';
import { SubtitleSearchPanel } from './SubtitleSearchPanel';

const PROGRESS_INTERVAL_MS = 10_000;
const CONTROLS_TIMEOUT_MS = 3_000;
const RESUME_NOTICE_MS = 8_000;
const NEXT_EPISODE_WINDOW_S = 30;
const SUBTITLE_DELAY_STEP_S = 0.5;
const MAX_SUBTITLE_DELAY_S = 60;
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
const RATE_OPTIONS = PLAYBACK_RATES.map((rate) => ({
  value: String(rate),
  label: rate === 1 ? 'Normal' : `${rate}x`,
}));
const QUALITY_OPTIONS = QUALITY_PRESETS.map(({ id, label }) => ({ value: id, label }));
const VOLUME_STORAGE_KEY = 'nodeplay:volume';

export interface NodePlayVideoPlayerProps {
  item: JfItem;
  userId: string;
  mediaSourceId?: string;
  nextEpisode?: JfItem | null;
  onPlayNext?: (episode: JfItem) => void;
  onBack?: () => void;
  autoPlay?: boolean;
  className?: string;
}

export function NodePlayVideoPlayer({
  className = 'h-dvh w-full',
  ...props
}: NodePlayVideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const isClient = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );

  return (
    <div
      ref={containerRef}
      className={`relative isolate overflow-hidden bg-black text-[#F5F2EB] select-none ${className}`}
    >
      <style>{`.np-video::cue{color:#F5F2EB;background:rgba(11,12,14,.72);font-family:inherit}`}</style>
      <video
        ref={videoRef}
        className="np-video absolute inset-0 size-full object-contain"
        playsInline
        preload="auto"
        x-webkit-airplay="allow"
      />
      {isClient && (
        <PlayerSession
          key={`${props.item.Id}:${props.mediaSourceId ?? ''}`}
          {...props}
          containerRef={containerRef}
          videoRef={videoRef}
        />
      )}
    </div>
  );
}

export default NodePlayVideoPlayer;

const subscribeNever = () => () => {};

interface WebkitVideoElement extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitEnterFullscreen?: () => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: 'inline' | 'picture-in-picture' | 'fullscreen') => void;
  webkitPresentationMode?: string;
}

function supportsPictureInPicture(): boolean {
  if (document.pictureInPictureEnabled) return true;
  const probe = document.createElement('video') as WebkitVideoElement;
  return probe.webkitSupportsPresentationMode?.('picture-in-picture') ?? false;
}

async function togglePictureInPicture(video: WebkitVideoElement) {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
    else {
      video.webkitSetPresentationMode?.(
        video.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture',
      );
    }
  } catch {
    // Denied, or no video loaded yet. Playback simply continues inline.
  }
}

async function toggleFullscreen(container: HTMLElement, video: WebkitVideoElement) {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (document.fullscreenEnabled) await container.requestFullscreen();
    // iPhone only allows the video element itself, with the system controls.
    else video.webkitEnterFullscreen?.();
  } catch {
    // Denied by the browser; nothing to clean up.
  }
}

const preferences: { maxBitrate?: number; rate: number } = { rate: 1 };

function readStoredVolume(): { volume: number; muted: boolean } {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(VOLUME_STORAGE_KEY) ?? 'null');
    if (stored && typeof stored === 'object' && 'volume' in stored && 'muted' in stored) {
      const volume = Number(stored.volume);
      if (volume >= 0 && volume <= 1) return { volume, muted: stored.muted === true };
    }
  } catch {
    // Storage blocked or corrupt: use the defaults.
  }
  return { volume: 1, muted: false };
}

function storeVolume(volume: number, muted: boolean) {
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, JSON.stringify({ volume, muted }));
  } catch {
    // Storage blocked: the volume just is not remembered.
  }
}

interface StreamRequest {
  mediaSourceId?: string;
  audioStreamIndex?: number;
  burnSubtitleIndex?: number;
  maxBitrate?: number;
  fallback: 'none' | 'transcode' | 'reencode';
  attempt: number;
}

interface ActiveStream {
  source: JfMediaSource;
  mediaSourceId: string;
  descriptor: StreamDescriptor;
  audioStreamIndex?: number;
}

interface ReportingSession {
  mediaSourceId: string;
  playSessionId: string;
  mode: StreamDescriptor['mode'];
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  status: 'pending' | 'reporting' | 'stopped';
}

type MenuId = 'quality' | 'audio' | 'subtitle' | 'subtitle-search' | 'rate';
type TimeRange = readonly [start: number, end: number];

let pendingStop: Promise<unknown> = Promise.resolve();

const MEDIA_EVENTS = [
  'loadedmetadata',
  'canplay',
  'durationchange',
  'timeupdate',
  'progress',
  'play',
  'playing',
  'pause',
  'waiting',
  'seeking',
  'seeked',
  'ended',
  'error',
  'volumechange',
] as const;

const HLS_CONFIG: Partial<HlsConfig> = {
  backBufferLength: 60,
  enableWebVTT: false,
  enableIMSC1: false,
  enableCEA708Captions: false,
  renderTextTracksNatively: false,
  manifestLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 60_000,
      maxLoadTimeMs: 60_000,
      timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 1, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 },
    },
  },
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 45_000,
      maxLoadTimeMs: 120_000,
      timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 5, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 },
    },
  },
};

interface PlayerSessionProps extends Omit<NodePlayVideoPlayerProps, 'className'> {
  containerRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
}

function PlayerSession({
  item,
  userId,
  mediaSourceId,
  nextEpisode,
  onPlayNext,
  onBack,
  autoPlay = true,
  containerRef,
  videoRef,
}: PlayerSessionProps) {
  const [resumePosition] = useState(() => ticksToSeconds(item.UserData?.PlaybackPositionTicks));

  const [request, setRequest] = useState<StreamRequest>(() => ({
    mediaSourceId,
    maxBitrate: preferences.maxBitrate,
    fallback: 'none',
    attempt: 0,
  }));
  const [active, setActive] = useState<ActiveStream | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [isPaused, setIsPaused] = useState(true);
  const [isBuffering, setIsBuffering] = useState(true);
  const [hasStarted, setHasStarted] = useState(false);
  const [currentTime, setCurrentTime] = useState(resumePosition);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [buffered, setBuffered] = useState<TimeRange[]>([]);
  const [volumeState, setVolumeState] = useState(readStoredVolume);
  const [rate, setRate] = useState(preferences.rate);
  const [chosenSubtitle, setChosenSubtitle] = useState<number>();
  const [subtitleMemory, setSubtitleMemory] = useState(() => readSubtitleMemory(item.Id));

  const [isIdle, setIsIdle] = useState(false);
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [showResumeNotice, setShowResumeNotice] = useState(resumePosition > 0);
  const [nextDismissed, setNextDismissed] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canPictureInPicture] = useState(supportsPictureInPicture);
  const [canAirPlay, setCanAirPlay] = useState(false);

  const positionRef = useRef(resumePosition);
  const isPositionedRef = useRef(false);
  const wantsPlaybackRef = useRef(autoPlay);
  const usesHlsJsRef = useRef(false);
  const sessionRef = useRef<ReportingSession | null>(null);
  const wasAnnouncedRef = useRef(false);
  const cueTimesRef = useRef(new WeakMap<TextTrackCue, readonly [start: number, end: number]>());
  const idleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const duration = mediaDuration || ticksToSeconds(item.RunTimeTicks);
  const streams = active?.source.MediaStreams ?? [];
  const audioStreams = streams.filter((s) => s.Type === 'Audio');
  const subtitleStreams = streams.filter((s) => s.Type === 'Subtitle');
  const subtitleIndex =
    chosenSubtitle ??
    rememberedSubtitle(subtitleStreams, subtitleMemory) ??
    active?.source.DefaultSubtitleStreamIndex ??
    -1;
  const subtitle = subtitleStreams.find((s) => s.Index === subtitleIndex);
  const subtitleDelay = (subtitle && subtitleMemory.delays?.[describeStream(subtitle)]) || 0;
  const subtitleUrl =
    active && subtitle && isTextSubtitle(subtitle)
      ? buildSubtitleUrl(item.Id, active.mediaSourceId, subtitle.Index)
      : null;

  const controlsVisible =
    !isIdle || isPaused || openMenu !== null || scrubTime !== null || error !== null;
  const remaining = duration - currentTime;
  const showNextEpisode =
    Boolean(nextEpisode && onPlayNext) &&
    hasStarted &&
    !nextDismissed &&
    duration > NEXT_EPISODE_WINDOW_S * 4 &&
    remaining <= NEXT_EPISODE_WINDOW_S;

  const snapshot = useCallback(
    (session: ReportingSession): PlaybackReport => {
      const video = videoRef.current;
      return {
        itemId: item.Id,
        mediaSourceId: session.mediaSourceId,
        playSessionId: session.playSessionId,
        audioStreamIndex: session.audioStreamIndex,
        subtitleStreamIndex: session.subtitleStreamIndex,
        mode: session.mode,
        positionSeconds: positionRef.current,
        isPaused: video?.paused ?? true,
        isMuted: video?.muted ?? false,
        volume: video?.volume ?? 1,
      };
    },
    [item.Id, videoRef],
  );

  const reportProgress = useCallback(() => {
    const session = sessionRef.current;
    if (session?.status === 'reporting') void reportPlaybackProgress(snapshot(session));
  }, [snapshot]);

  const reportPlaying = useCallback(() => {
    const session = sessionRef.current;
    if (!session || session.status === 'reporting') return;
    session.status = 'reporting';
    if (wasAnnouncedRef.current) void reportPlaybackProgress(snapshot(session));
    else void reportPlaybackStart(snapshot(session));
    wasAnnouncedRef.current = true;
  }, [snapshot]);

  const reportStopped = useCallback(() => {
    const session = sessionRef.current;
    if (!session || session.status === 'stopped') return;
    const failed = session.status === 'pending';
    session.status = 'stopped';
    if (failed && session.mode === 'direct') return;
    pendingStop = reportPlaybackStopped({ ...snapshot(session), failed });
  }, [snapshot]);

  useEffect(() => {
    const timer = setInterval(reportProgress, PROGRESS_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') reportProgress();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', reportStopped);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', reportStopped);
    };
  }, [reportProgress, reportStopped]);

  const play = useCallback(() => {
    wantsPlaybackRef.current = true;
    videoRef.current?.play().catch((reason: unknown) => {
      if (reason instanceof DOMException && reason.name === 'NotAllowedError') {
        wantsPlaybackRef.current = false;
        setIsBuffering(false);
      }
    });
  }, [videoRef]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || error) return;
    if (video.paused) {
      play();
    } else {
      wantsPlaybackRef.current = false;
      video.pause();
    }
  };

  const seekTo = (seconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    const target = Math.min(Math.max(0, seconds), Math.max(0, duration - 0.5));
    positionRef.current = target;
    setCurrentTime(target);
    if (video.readyState > 0) video.currentTime = target;
  };

  const skip = (seconds: number) => seekTo(positionRef.current + seconds);

  const setVolume = (volume: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = Math.min(1, Math.max(0, volume));
    video.muted = video.volume === 0;
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.5;
  };

  const selectRate = (next: number) => {
    const video = videoRef.current;
    preferences.rate = next;
    setRate(next);
    if (!video) return;
    video.defaultPlaybackRate = next;
    video.playbackRate = next;
  };

  const selectQuality = (maxBitrate: number | undefined) => {
    preferences.maxBitrate = maxBitrate;
    if (maxBitrate === request.maxBitrate) return;
    setRequest((r) => ({ ...r, mediaSourceId: active?.mediaSourceId, maxBitrate, fallback: 'none' }));
  };

  const selectAudio = (audioStreamIndex: number) => {
    if (audioStreamIndex === active?.audioStreamIndex) return;
    setRequest((r) => ({ ...r, mediaSourceId: active?.mediaSourceId, audioStreamIndex }));
  };

  const remember = (change: Partial<SubtitleMemory>) => {
    const next = { ...subtitleMemory, ...change };
    setSubtitleMemory(next);
    storeSubtitleMemory(item.Id, next);
  };

  const selectSubtitle = (index: number, available = subtitleStreams) => {
    setChosenSubtitle(index);
    const chosen = available.find((s) => s.Index === index);
    remember({ choice: chosen ? describeStream(chosen) : '' });
    if (sessionRef.current) sessionRef.current.subtitleStreamIndex = index;
    const isBurned = (i: number) => {
      const stream = subtitleStreams.find((s) => s.Index === i);
      return stream !== undefined && !isTextSubtitle(stream);
    };
    if (index !== subtitleIndex && (isBurned(index) || isBurned(subtitleIndex))) {
      setRequest((r) => ({
        ...r,
        mediaSourceId: active?.mediaSourceId,
        burnSubtitleIndex: isBurned(index) ? index : -1,
      }));
    }
  };

  const replaceSubtitles = (subtitles: JfMediaStream[], index: number) => {
    setActive((current) => {
      if (!current) return current;
      const others = (current.source.MediaStreams ?? []).filter((s) => s.Type !== 'Subtitle');
      return { ...current, source: { ...current.source, MediaStreams: [...others, ...subtitles] } };
    });
    selectSubtitle(index, subtitles);
  };

  const changeSubtitleDelay = (step: number) => {
    if (!subtitle) return;
    const delay = Math.min(MAX_SUBTITLE_DELAY_S, Math.max(-MAX_SUBTITLE_DELAY_S, subtitleDelay + step));
    remember({ delays: { ...subtitleMemory.delays, [describeStream(subtitle)]: delay } });
  };

  const retry = () => {
    setError(null);
    wantsPlaybackRef.current = true;
    setRequest((r) => ({ ...r, fallback: 'none', attempt: r.attempt + 1 }));
  };

  const handlePlaybackFailure = useEffectEvent(() => {
    const failedMode = sessionRef.current?.mode;
    if (request.fallback === 'reencode') {
      setError('Bu video oynatılamadı.');
      setIsBuffering(false);
      return;
    }
    const fallback = failedMode === 'direct' ? 'transcode' : 'reencode';
    setRequest((r) => ({ ...r, mediaSourceId: active?.mediaSourceId, fallback }));
  });

  const handleMediaEvent = useEffectEvent((event: Event) => {
    const video = event.currentTarget as HTMLVideoElement;
    if (event.type === 'volumechange') {
      setVolumeState({ volume: video.volume, muted: video.muted });
      storeVolume(video.volume, video.muted);
      return;
    }
    if (!sessionRef.current) return;

    const applyPosition = () => {
      const target = positionRef.current;
      if (target > 0 && Math.abs(video.currentTime - target) > 1) video.currentTime = target;
    };

    switch (event.type) {
      case 'loadedmetadata':
        applyPosition();
        if (wantsPlaybackRef.current && video.paused) play();
        break;
      case 'canplay':
        if (!isPositionedRef.current) {
          applyPosition();
          isPositionedRef.current = true;
        }
        if (!video.seeking) setIsBuffering(false);
        break;
      case 'durationchange':
        setMediaDuration(Number.isFinite(video.duration) ? video.duration : 0);
        break;
      case 'timeupdate':
        if (!isPositionedRef.current || video.seeking) break;
        positionRef.current = video.currentTime;
        setCurrentTime(video.currentTime);
        break;
      case 'progress':
        setBuffered(
          Array.from(
            { length: video.buffered.length },
            (_, i) => [video.buffered.start(i), video.buffered.end(i)] as const,
          ),
        );
        break;
      case 'play':
        wantsPlaybackRef.current = true;
        setIsPaused(false);
        break;
      case 'playing':
        setIsBuffering(false);
        setHasStarted(true);
        reportPlaying();
        break;
      case 'pause':
        setIsPaused(true);
        if (video.ended || video.error) break;
        wantsPlaybackRef.current = false;
        reportProgress();
        break;
      case 'waiting':
      case 'seeking':
        setIsBuffering(true);
        break;
      case 'seeked':
        setIsBuffering(false);
        reportProgress();
        break;
      case 'ended':
        positionRef.current = duration;
        reportStopped();
        positionRef.current = 0;
        wasAnnouncedRef.current = false;
        if (nextEpisode && onPlayNext && !nextDismissed) onPlayNext(nextEpisode);
        break;
      case 'error':
        if (usesHlsJsRef.current) break;
        if (video.error?.code === MediaError.MEDIA_ERR_NETWORK) {
          setError('Sunucuyla bağlantı koptu.');
          setIsBuffering(false);
        } else {
          handlePlaybackFailure();
        }
        break;
    }
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const listener = (event: Event) => handleMediaEvent(event);
    for (const type of MEDIA_EVENTS) video.addEventListener(type, listener);

    const stored = readStoredVolume();
    video.volume = stored.volume;
    video.muted = stored.muted;
    video.defaultPlaybackRate = preferences.rate;
    video.playbackRate = preferences.rate;

    return () => {
      for (const type of MEDIA_EVENTS) video.removeEventListener(type, listener);
    };
  }, [videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const controller = new AbortController();
    const { signal } = controller;
    let hls: Hls | null = null;

    const load = async () => {
      await Promise.race([pendingStop, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      signal.throwIfAborted();
      setIsBuffering(true);
      setBuffered([]);

      const allowVideoStreamCopy = request.fallback !== 'reencode';
      const info = await getPlaybackInfo(item.Id, userId, {
        mediaSourceId: request.mediaSourceId,
        audioStreamIndex: request.audioStreamIndex,
        subtitleStreamIndex: request.burnSubtitleIndex,
        maxBitrate: request.maxBitrate,
        enableDirectPlay: request.fallback === 'none',
        allowVideoStreamCopy,
        signal,
      });
      const source =
        info.MediaSources.find((s) => s.Id === request.mediaSourceId) ?? info.MediaSources[0];
      if (!source) throw new Error('Bu içeriğin oynatılabilir bir dosyası yok.');

      const playSessionId = info.PlaySessionId ?? '';
      const sourceId = source.Id ?? item.Id;
      const audioStreamIndex =
        request.audioStreamIndex ??
        source.DefaultAudioStreamIndex ??
        source.MediaStreams?.find((s) => s.Type === 'Audio')?.Index;
      const subtitleStreamIndex =
        request.burnSubtitleIndex ?? source.DefaultSubtitleStreamIndex ?? undefined;
      const descriptor = buildStreamUrl(item.Id, source, {
        playSessionId,
        audioStreamIndex,
        subtitleStreamIndex,
        maxBitrate: request.maxBitrate,
        allowVideoStreamCopy,
      });
      if (descriptor.mode === 'hls' && source.SupportsTranscoding === false) {
        throw new Error('Bu video dönüştürme gerektiriyor ama hesabında dönüştürme izni yok.');
      }

      let HlsPlayer: typeof Hls | null = null;
      if (descriptor.mode === 'hls' && !isSafariBrowser()) {
        const hlsModule = await import('hls.js');
        if (hlsModule.default.isSupported()) HlsPlayer = hlsModule.default;
      }
      signal.throwIfAborted();

      sessionRef.current = {
        mediaSourceId: sourceId,
        playSessionId,
        mode: descriptor.mode,
        audioStreamIndex,
        subtitleStreamIndex,
        status: 'pending',
      };
      isPositionedRef.current = false;
      usesHlsJsRef.current = HlsPlayer !== null;
      setActive({ source, mediaSourceId: sourceId, descriptor, audioStreamIndex });

      if (HlsPlayer) {
        const { ErrorTypes, Events } = HlsPlayer;
        let recoveries = 0;
        hls = new HlsPlayer({
          ...HLS_CONFIG,
          startPosition: positionRef.current > 0 ? positionRef.current : -1,
        });
        hls.on(Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          if (data.type === ErrorTypes.MEDIA_ERROR && recoveries < 2) {
            recoveries += 1;
            hls?.recoverMediaError();
          } else if (data.type === ErrorTypes.NETWORK_ERROR && !data.response?.code) {
            setError('Sunucuyla bağlantı koptu.');
            setIsBuffering(false);
          } else {
            handlePlaybackFailure();
          }
        });
        hls.loadSource(descriptor.url);
        hls.attachMedia(video);
      } else {
        video.src = descriptor.url;
        video.load();
      }
      if (wantsPlaybackRef.current) play();
      else setIsBuffering(false);
    };

    load().catch((reason: unknown) => {
      if (signal.aborted) return;
      setError(reason instanceof Error ? reason.message : 'Video yüklenemedi.');
      setIsBuffering(false);
    });

    return () => {
      controller.abort();
      reportStopped();
      sessionRef.current = null;
      hls?.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [item.Id, userId, request, play, reportStopped, videoRef]);

  const placeCues = useEffectEvent((track: TextTrack) => {
    for (const cue of Array.from(track.cues ?? [])) {
      if (!(cue instanceof VTTCue)) continue;
      const original = cueTimesRef.current.get(cue) ?? [cue.startTime, cue.endTime];
      cueTimesRef.current.set(cue, original);
      const start = Math.max(0, original[0] + subtitleDelay);
      const end = Math.max(0, original[1] + subtitleDelay);
      if (cue.startTime !== start || cue.endTime !== end) {
        if (start > cue.endTime) {
          cue.endTime = end;
          cue.startTime = start;
        } else {
          cue.startTime = start;
          cue.endTime = end;
        }
      }
      const lines = cue.text.split('\n').length;
      cue.line = openMenu === 'subtitle' ? 3 : -(lines + (controlsVisible ? 3 : 0));
    }
  });

  const subtitleLabel = subtitle ? describeStream(subtitle) : '';
  const subtitleLanguage = subtitle?.Language ?? '';

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !subtitleUrl) return;
    const element = document.createElement('track');
    element.kind = 'subtitles';
    element.label = subtitleLabel;
    element.srclang = subtitleLanguage;
    element.src = subtitleUrl;
    element.addEventListener('load', () => placeCues(element.track));
    video.append(element);
    element.track.mode = 'showing';
    return () => {
      element.track.mode = 'disabled';
      element.remove();
    };
  }, [subtitleUrl, subtitleLabel, subtitleLanguage, videoRef]);

  useEffect(() => {
    const element = videoRef.current?.querySelector('track');
    if (element) placeCues(element.track);
  }, [controlsVisible, openMenu, subtitleDelay, videoRef]);

  const wake = useCallback(() => {
    setIsIdle(false);
    clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(() => setIsIdle(true), CONTROLS_TIMEOUT_MS);
  }, []);

  useEffect(() => {
    if (isPaused) return;
    idleTimerRef.current = setTimeout(() => setIsIdle(true), CONTROLS_TIMEOUT_MS);
    return () => clearTimeout(idleTimerRef.current);
  }, [isPaused]);

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onAvailability = (event: Event) => {
      setCanAirPlay('availability' in event && event.availability === 'available');
    };
    const type = 'webkitplaybacktargetavailabilitychanged';
    video.addEventListener(type, onAvailability);
    return () => video.removeEventListener(type, onAvailability);
  }, [videoRef]);

  useEffect(() => {
    if (!hasStarted) return;
    const timer = setTimeout(() => setShowResumeNotice(false), RESUME_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [hasStarted]);

  const fullscreen = () => {
    if (containerRef.current && videoRef.current) {
      void toggleFullscreen(containerRef.current, videoRef.current);
    }
  };

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (openMenu) {
      if (event.key === 'Escape') setOpenMenu(null);
      return;
    }
    if (event.key === ' ' && target?.closest('button')) return;

    const actions: Record<string, () => void> = {
      ' ': togglePlay,
      k: togglePlay,
      arrowleft: () => skip(-10),
      arrowright: () => skip(10),
      j: () => skip(-30),
      l: () => skip(30),
      arrowup: () => setVolume(volumeState.volume + 0.1),
      arrowdown: () => setVolume(volumeState.volume - 0.1),
      m: toggleMute,
      f: fullscreen,
    };
    const action = actions[event.key.toLowerCase()];
    if (!action) return;
    event.preventDefault();
    wake();
    action();
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const handleSurfacePointerUp = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    if (openMenu) setOpenMenu(null);
    else if (event.pointerType === 'mouse') togglePlay();
    else if (controlsVisible) setIsIdle(true);
    else wake();
  };

  const { title, subtitle: heading } = describeItem(item);
  const playIcon = isPaused ? <Play className="fill-current" /> : <Pause className="fill-current" />;
  const playLabel = isPaused ? 'Oynat' : 'Duraklat';
  const silent = volumeState.muted || volumeState.volume === 0;

  return (
    <div
      className={`absolute inset-0 ${controlsVisible ? '' : 'cursor-none'}`}
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse') wake();
      }}
      onFocus={wake}
    >
      <div
        className="absolute inset-0"
        onPointerUp={handleSurfacePointerUp}
        onDoubleClick={() => {
          if (window.matchMedia('(pointer: fine)').matches) fullscreen();
        }}
      />

      {isBuffering && !error && (
        <div
          role="status"
          aria-label="Yükleniyor"
          className="pointer-events-none absolute inset-0 grid place-items-center"
        >
          <LoaderCircle className="size-24 animate-spin stroke-1 text-[#60A5FA]" />
        </div>
      )}

      <div
        inert={!controlsVisible}
        onPointerDown={wake}
        className={`pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-300 motion-reduce:transition-none ${
          controlsVisible ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <header className="pointer-events-auto flex items-center gap-2 bg-gradient-to-b from-[#0B0C0E]/85 to-transparent pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-10 pl-[max(0.75rem,env(safe-area-inset-left))]">
          {onBack && (
            <IconButton label="Geri" onClick={onBack}>
              <ArrowLeft />
            </IconButton>
          )}
          <div className="min-w-0 flex-1 px-1">
            <p className="truncate text-base font-medium">{title}</p>
            {heading && <p className="truncate text-sm text-[#F5F2EB]/70">{heading}</p>}
          </div>
          {canAirPlay && (
            <IconButton
              label="AirPlay"
              onClick={() =>
                (videoRef.current as WebkitVideoElement | null)?.webkitShowPlaybackTargetPicker?.()
              }
            >
              <Airplay />
            </IconButton>
          )}
          {canPictureInPicture && (
            <IconButton
              label="Resim içinde resim"
              onClick={() => videoRef.current && void togglePictureInPicture(videoRef.current)}
            >
              <PictureInPicture2 />
            </IconButton>
          )}
        </header>

        {!error && (
          <div className="pointer-events-auto absolute top-1/2 left-1/2 flex -translate-1/2 items-center gap-3 sm:hidden">
            <SkipButton seconds={-30} onSkip={skip} />
            <SkipButton seconds={-10} onSkip={skip} />
            <IconButton
              label={playLabel}
              onClick={togglePlay}
              className="size-16 bg-[#14161A]/70 [&_svg]:size-7"
            >
              {playIcon}
            </IconButton>
            <SkipButton seconds={10} onSkip={skip} />
            <SkipButton seconds={30} onSkip={skip} />
          </div>
        )}

        <footer className="pointer-events-auto bg-gradient-to-t from-[#0B0C0E]/90 to-transparent pt-10 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))]">
          <div className="flex items-center gap-3 px-1 text-sm tabular-nums">
            <span>{formatDuration(scrubTime ?? currentTime)}</span>
            <SeekBar
              currentTime={scrubTime ?? currentTime}
              duration={duration}
              buffered={buffered}
              onScrub={setScrubTime}
              onSeek={(time) => {
                setScrubTime(null);
                seekTo(time);
              }}
            />
            <span className="text-[#F5F2EB]/70">{formatDuration(duration)}</span>
          </div>

          <div className="flex items-center">
            <div className="hidden items-center sm:flex">
              <IconButton label={playLabel} onClick={togglePlay}>
                {playIcon}
              </IconButton>
              <SkipButton seconds={-30} onSkip={skip} />
              <SkipButton seconds={-10} onSkip={skip} />
              <SkipButton seconds={10} onSkip={skip} />
              <SkipButton seconds={30} onSkip={skip} />
            </div>
            <IconButton label={silent ? 'Sesi aç' : 'Sesi kapat'} onClick={toggleMute}>
              {silent ? <VolumeX /> : volumeState.volume < 0.5 ? <Volume1 /> : <Volume2 />}
            </IconButton>
            <input
              type="range"
              aria-label="Ses düzeyi"
              min={0}
              max={1}
              step={0.05}
              value={silent ? 0 : volumeState.volume}
              onChange={(event) => setVolume(Number(event.target.value))}
              className="hidden h-11 w-24 cursor-pointer accent-[#3B82F6] sm:block"
            />

            <div className="ml-auto flex items-center">
              {nextEpisode && onPlayNext && (
                <IconButton label="Sonraki bölüm" onClick={() => onPlayNext(nextEpisode)}>
                  <SkipForward />
                </IconButton>
              )}
              {active && (
                <MenuButton
                  label="Altyazı"
                  icon={<Captions />}
                  value={String(subtitle ? subtitleIndex : -1)}
                  options={[
                    { value: '-1', label: 'Kapalı' },
                    ...subtitleStreams.map(toStreamOption),
                  ]}
                  onSelect={(value) => selectSubtitle(Number(value))}
                  isOpen={openMenu === 'subtitle'}
                  onToggle={(open) => setOpenMenu(open ? 'subtitle' : null)}
                >
                  {subtitle && isTextSubtitle(subtitle) && (
                    <SubtitleDelay delay={subtitleDelay} onChange={changeSubtitleDelay} />
                  )}
                  <MenuAction icon={<Search />} onClick={() => setOpenMenu('subtitle-search')}>
                    Altyazı bul
                  </MenuAction>
                  {subtitle?.CanDelete && (
                    <RemoveSubtitle
                      key={subtitle.Index}
                      onRemove={async () => {
                        const { subtitles } = await removeSubtitle(item.Id, subtitle.Index);
                        replaceSubtitles(subtitles, -1);
                      }}
                    />
                  )}
                </MenuButton>
              )}
              {audioStreams.length > 1 && (
                <MenuButton
                  label="Ses"
                  icon={<AudioLines />}
                  value={String(active?.audioStreamIndex)}
                  options={audioStreams.map(toStreamOption)}
                  onSelect={(value) => selectAudio(Number(value))}
                  isOpen={openMenu === 'audio'}
                  onToggle={(open) => setOpenMenu(open ? 'audio' : null)}
                />
              )}
              <MenuButton
                label="Oynatma hızı"
                icon={<Gauge />}
                value={String(rate)}
                options={RATE_OPTIONS}
                onSelect={(value) => selectRate(Number(value))}
                isOpen={openMenu === 'rate'}
                onToggle={(open) => setOpenMenu(open ? 'rate' : null)}
              />
              <MenuButton
                label="Kalite"
                icon={<Settings />}
                value={qualityId(request.maxBitrate)}
                options={QUALITY_OPTIONS}
                onSelect={(value) =>
                  selectQuality(QUALITY_PRESETS.find((p) => p.id === value)?.maxBitrate)
                }
                note={
                  active?.descriptor.mode === 'hls'
                    ? 'Sunucu üzerinden dönüştürülüyor'
                    : 'Dosya doğrudan oynatılıyor'
                }
                isOpen={openMenu === 'quality'}
                onToggle={(open) => setOpenMenu(open ? 'quality' : null)}
              />
              <IconButton
                label={isFullscreen ? 'Tam ekrandan çık' : 'Tam ekran'}
                onClick={fullscreen}
              >
                {isFullscreen ? <Minimize /> : <Maximize />}
              </IconButton>
            </div>
          </div>
        </footer>
      </div>

      {showResumeNotice && !error && !showNextEpisode && (
        <Notice>
          <span className="text-sm">{formatDuration(resumePosition)} konumundan devam ediliyor</span>
          <TextButton
            onClick={() => {
              setShowResumeNotice(false);
              seekTo(0);
            }}
          >
            Baştan başlat
          </TextButton>
          <IconButton label="Bildirimi kapat" onClick={() => setShowResumeNotice(false)}>
            <X />
          </IconButton>
        </Notice>
      )}

      {showNextEpisode && nextEpisode && onPlayNext && (
        <NextEpisodeCard
          episode={nextEpisode}
          secondsLeft={Math.max(0, Math.ceil(remaining))}
          onPlay={() => onPlayNext(nextEpisode)}
          onDismiss={() => setNextDismissed(true)}
        />
      )}

      {openMenu === 'subtitle-search' && (
        <SubtitleSearchPanel
          itemId={item.Id}
          onClose={() => setOpenMenu(null)}
          onAdded={(subtitles, index) => {
            replaceSubtitles(subtitles, index);
            setOpenMenu(null);
          }}
        />
      )}

      {error && (
        <div
          role="alert"
          className="absolute inset-x-4 top-1/2 mx-auto flex max-w-sm -translate-y-1/2 flex-col items-center gap-4 rounded-xl bg-[#14161A] p-6 text-center"
        >
          <p>{error}</p>
          <TextButton primary onClick={retry}>
            Tekrar dene
          </TextButton>
        </div>
      )}
    </div>
  );
}

function describeItem(item: JfItem): { title: string; subtitle: string } {
  if (item.Type !== 'Episode') {
    return { title: item.Name, subtitle: item.ProductionYear ? String(item.ProductionYear) : '' };
  }
  const number =
    item.IndexNumber != null ? `S${item.ParentIndexNumber ?? 1}:B${item.IndexNumber} · ` : '';
  return { title: item.SeriesName ?? item.Name, subtitle: `${number}${item.Name}` };
}

function describeStream(stream: JfMediaStream): string {
  return stream.DisplayTitle ?? stream.Title ?? stream.Language ?? `Parça ${stream.Index}`;
}

function rememberedSubtitle(streams: JfMediaStream[], { choice }: SubtitleMemory): number | undefined {
  if (choice === undefined) return undefined;
  const texts = streams.filter(isTextSubtitle);
  if (choice === '') return texts.length ? -1 : undefined;
  return texts.find((stream) => describeStream(stream) === choice)?.Index;
}

function formatDelay(seconds: number): string {
  const amount = Math.abs(seconds).toLocaleString('tr', { minimumFractionDigits: 1 });
  return `${seconds > 0 ? '+' : seconds < 0 ? '−' : ''}${amount} sn`;
}

interface MenuOption {
  value: string;
  label: string;
}

function toStreamOption(stream: JfMediaStream): MenuOption {
  return { value: String(stream.Index), label: describeStream(stream) };
}

function qualityId(maxBitrate: number | undefined): string {
  return QUALITY_PRESETS.find((preset) => preset.maxBitrate === maxBitrate)?.id ?? '';
}

function IconButton({
  label,
  onClick,
  className = 'size-11',
  children,
  ...aria
}: {
  label: string;
  onClick: () => void;
  className?: string;
  children: ReactNode;
  'aria-expanded'?: boolean;
  'aria-haspopup'?: 'menu';
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`relative grid shrink-0 cursor-pointer touch-manipulation place-items-center rounded-full transition-colors hover:bg-[#F5F2EB]/10 focus-visible:outline-2 focus-visible:outline-[#60A5FA] ${className}`}
      {...aria}
    >
      {children}
    </button>
  );
}

function TextButton({
  primary = false,
  onClick,
  children,
}: {
  primary?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`h-11 shrink-0 cursor-pointer rounded-lg px-4 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#60A5FA] ${
        primary
          ? 'bg-[#F5F2EB] text-[#0B0C0E] hover:bg-white'
          : 'text-[#60A5FA] hover:bg-[#F5F2EB]/10'
      }`}
    >
      {children}
    </button>
  );
}

function SkipButton({ seconds, onSkip }: { seconds: number; onSkip: (seconds: number) => void }) {
  const Icon = seconds < 0 ? RotateCcw : RotateCw;
  const amount = Math.abs(seconds);
  return (
    <IconButton
      label={`${amount} saniye ${seconds < 0 ? 'geri' : 'ileri'}`}
      onClick={() => onSkip(seconds)}
    >
      <Icon className="size-8 stroke-[1.25]" />
      <span aria-hidden className="absolute text-[10px] font-semibold">
        {amount}
      </span>
    </IconButton>
  );
}

function SeekBar({
  currentTime,
  duration,
  buffered,
  onScrub,
  onSeek,
}: {
  currentTime: number;
  duration: number;
  buffered: TimeRange[];
  onScrub: (time: number | null) => void;
  onSeek: (time: number) => void;
}) {
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const isDraggingRef = useRef(false);
  const percent = (time: number) => (duration > 0 ? Math.min(100, (time / duration) * 100) : 0);

  const timeAt = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / rect.width;
    return Math.min(1, Math.max(0, ratio)) * duration;
  };

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Konum"
      aria-valuemin={0}
      aria-valuemax={Math.floor(duration)}
      aria-valuenow={Math.floor(currentTime)}
      aria-valuetext={`${formatDuration(currentTime)} / ${formatDuration(duration)}`}
      className="group relative flex h-11 flex-1 cursor-pointer touch-none items-center rounded focus-visible:outline-2 focus-visible:outline-[#60A5FA]"
      onPointerDown={(event) => {
        if (event.button !== 0 || duration <= 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        isDraggingRef.current = true;
        onScrub(timeAt(event));
        setHoverTime(timeAt(event));
      }}
      onPointerMove={(event) => {
        setHoverTime(timeAt(event));
        if (isDraggingRef.current) onScrub(timeAt(event));
      }}
      onPointerUp={(event) => {
        if (!isDraggingRef.current) return;
        isDraggingRef.current = false;
        onSeek(timeAt(event));
        if (event.pointerType !== 'mouse') setHoverTime(null);
      }}
      onPointerCancel={() => {
        isDraggingRef.current = false;
        setHoverTime(null);
        onScrub(null);
      }}
      onPointerLeave={() => {
        if (!isDraggingRef.current) setHoverTime(null);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        onSeek(event.key === 'Home' ? 0 : duration);
      }}
    >
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-[#F5F2EB]/20 transition-[height] group-hover:h-1.5">
        {buffered.map(([start, end]) => (
          <div
            key={start}
            className="absolute inset-y-0 bg-[#F5F2EB]/30"
            style={{ left: `${percent(start)}%`, width: `${percent(end) - percent(start)}%` }}
          />
        ))}
        <div
          className="absolute inset-y-0 left-0 bg-[#3B82F6]"
          style={{ width: `${percent(currentTime)}%` }}
        />
      </div>
      <div
        className="absolute size-3.5 -translate-x-1/2 rounded-full bg-[#F5F2EB]"
        style={{ left: `${percent(currentTime)}%` }}
      />
      {hoverTime !== null && duration > 0 && (
        <div
          className="pointer-events-none absolute bottom-9 -translate-x-1/2 rounded bg-[#14161A] px-2 py-1 text-xs"
          style={{ left: `clamp(1.5rem, ${percent(hoverTime)}%, calc(100% - 1.5rem))` }}
        >
          {formatDuration(hoverTime)}
        </div>
      )}
    </div>
  );
}

function MenuButton({
  label,
  icon,
  value,
  options,
  onSelect,
  note,
  isOpen,
  onToggle,
  children,
}: {
  label: string;
  icon: ReactNode;
  value: string;
  options: MenuOption[];
  onSelect: (value: string) => void;
  note?: string;
  isOpen: boolean;
  onToggle: (open: boolean) => void;
  children?: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const list = listRef.current;
    const opener = document.activeElement;
    list?.querySelector<HTMLElement>('[aria-checked="true"], [role="menuitemradio"]')?.focus();
    return () => {
      const focused = document.activeElement;
      const isLost = focused === document.body || list?.contains(focused);
      if (isLost && opener instanceof HTMLElement) opener.focus();
    };
  }, [isOpen]);

  return (
    <div className="static sm:relative">
      <IconButton
        label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => onToggle(!isOpen)}
      >
        {icon}
      </IconButton>
      {isOpen && (
        <div
          ref={listRef}
          role="menu"
          aria-label={label}
          className="absolute right-3 bottom-16 z-10 max-h-[min(60dvh,24rem)] w-64 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-[#F5F2EB]/10 bg-[#14161A] p-2 sm:right-0 sm:bottom-13"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
            );
            const index = items.findIndex((el) => el === document.activeElement);
            const step = event.key === 'ArrowDown' ? 1 : -1;
            items[(index + step + items.length) % items.length]?.focus();
          }}
        >
          <p className="px-3 pt-1 pb-2 text-sm text-[#F5F2EB]/60">{label}</p>
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                onClick={() => {
                  onSelect(option.value);
                  onToggle(false);
                }}
                className={`flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-[#F5F2EB]/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#60A5FA] ${
                  isSelected ? 'text-[#60A5FA]' : ''
                }`}
              >
                <Check className={`size-4 shrink-0 ${isSelected ? '' : 'invisible'}`} />
                <span className="min-w-0 break-words">{option.label}</span>
              </button>
            );
          })}
          {note && <p className="px-3 pt-2 pb-1 text-xs text-[#F5F2EB]/60">{note}</p>}
          {children && <div className="mt-2 border-t border-[#F5F2EB]/10 pt-2">{children}</div>}
        </div>
      )}
    </div>
  );
}

function MenuAction({
  icon,
  onClick,
  disabled,
  children,
}: {
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-[#F5F2EB]/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#60A5FA] disabled:opacity-60 [&_svg]:size-4 [&_svg]:shrink-0"
    >
      {icon}
      {children}
    </button>
  );
}

function SubtitleDelay({ delay, onChange }: { delay: number; onChange: (step: number) => void }) {
  return (
    <div role="group" aria-label="Altyazı zamanlaması" className="px-3 pb-2">
      <div className="flex items-center justify-between">
        <IconButton label="Altyazı 0,5 saniye önce" onClick={() => onChange(-SUBTITLE_DELAY_STEP_S)}>
          <Minus className="size-5" />
        </IconButton>
        <span aria-live="polite" className="text-sm font-medium tabular-nums">
          {formatDelay(delay)}
        </span>
        <IconButton label="Altyazı 0,5 saniye sonra" onClick={() => onChange(SUBTITLE_DELAY_STEP_S)}>
          <Plus className="size-5" />
        </IconButton>
      </div>
      <p className="text-xs text-[#F5F2EB]/60">Yazı geç geliyorsa −, erken geliyorsa +</p>
    </div>
  );
}

function RemoveSubtitle({ onRemove }: { onRemove: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'confirm' | 'busy'>('idle');
  const [error, setError] = useState<string | null>(null);
  const click = () => {
    if (state === 'idle') {
      setState('confirm');
      return;
    }
    setState('busy');
    setError(null);
    onRemove().catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : 'Altyazı kaldırılamadı.');
      setState('idle');
    });
  };
  return (
    <>
      <MenuAction icon={<Trash2 />} onClick={click} disabled={state === 'busy'}>
        {state === 'confirm' ? 'Herkes için silinsin mi? Onayla' : 'Bu altyazıyı kaldır'}
      </MenuAction>
      {error && (
        <p role="alert" className="px-3 py-1 text-xs">
          {error}
        </p>
      )}
    </>
  );
}

const OVERLAY_POSITION =
  'absolute bottom-[calc(7.5rem+env(safe-area-inset-bottom))] rounded-xl border border-[#F5F2EB]/10 bg-[#14161A]/95';

function Notice({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className={`${OVERLAY_POSITION} left-[max(1rem,env(safe-area-inset-left))] flex max-w-[calc(100%-2rem)] items-center gap-1 py-1 pr-1 pl-4`}
    >
      {children}
    </div>
  );
}

function NextEpisodeCard({
  episode,
  secondsLeft,
  onPlay,
  onDismiss,
}: {
  episode: JfItem;
  secondsLeft: number;
  onPlay: () => void;
  onDismiss: () => void;
}) {
  const imageTag = episode.ImageTags?.Primary;
  return (
    <section
      aria-label="Sonraki bölüm"
      className={`${OVERLAY_POSITION} right-[max(1rem,env(safe-area-inset-right))] w-80 max-w-[calc(100%-2rem)] p-3`}
    >
      <div className="flex gap-3">
        {imageTag && (
          <img
            src={getImageUrl(episode.Id, 'Primary', 240, imageTag)}
            alt=""
            className="aspect-video w-28 shrink-0 rounded-lg object-cover"
          />
        )}
        <div className="min-w-0">
          <p className="text-sm text-[#F5F2EB]/70 tabular-nums">Sonraki bölüm {secondsLeft} sn</p>
          <p className="mt-0.5 line-clamp-2 text-sm font-medium">
            {describeItem(episode).subtitle || episode.Name}
          </p>
        </div>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <TextButton onClick={onDismiss}>Kapat</TextButton>
        <TextButton primary onClick={onPlay}>
          Şimdi oynat
        </TextButton>
      </div>
    </section>
  );
}
