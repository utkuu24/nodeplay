import type { JfMediaSource, JfMediaStream, JfPlaybackInfo } from './types';

const API_BASE = '/api/jf';

export const TICKS_PER_SECOND = 10_000_000;

export function ticksToSeconds(ticks: number | null | undefined): number {
  return ticks ? ticks / TICKS_PER_SECOND : 0;
}

export function secondsToTicks(seconds: number | null | undefined): number {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.round(seconds * TICKS_PER_SECOND);
}

export function formatDuration(totalSeconds: number | null | undefined): string {
  const safe =
    totalSeconds && Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = String(safe % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

export interface QualityPreset {
  id: string;
  label: string;
  maxBitrate?: number;
  maxWidth?: number;
}

export const QUALITY_PRESETS: readonly QualityPreset[] = [
  { id: 'original', label: 'Orijinal' },
  { id: '1080p-20', label: '1080p · 20 Mbps', maxBitrate: 20_000_000, maxWidth: 1920 },
  { id: '1080p-10', label: '1080p · 10 Mbps', maxBitrate: 10_000_000, maxWidth: 1920 },
  { id: '720p-4', label: '720p · 4 Mbps', maxBitrate: 4_000_000, maxWidth: 1280 },
  { id: '480p-1.5', label: '480p · 1.5 Mbps', maxBitrate: 1_500_000, maxWidth: 854 },
];

const UNLIMITED_BITRATE = 200_000_000;

function maxWidthForBitrate(maxBitrate: number | undefined): number | undefined {
  if (!maxBitrate) return undefined;
  return QUALITY_PRESETS.filter((p) => p.maxBitrate && p.maxBitrate >= maxBitrate).at(-1)?.maxWidth;
}

interface ClientCapabilities {
  safari: boolean;
  hdr: boolean;
  hevc: boolean;
  hevcHls: boolean;
  av1: boolean;
  vp9: boolean;
  matroska: boolean;
  webm: boolean;
  ac3: boolean;
  opusInMp4: boolean;
  flacInMp4: boolean;
}

export function isSafariBrowser(): boolean {
  return typeof navigator !== 'undefined' && navigator.vendor.includes('Apple');
}

const HEVC_TYPE = 'video/mp4; codecs="hvc1.1.6.L123.B0"';

let cachedCapabilities: ClientCapabilities | null = null;

function getCapabilities(): ClientCapabilities {
  if (cachedCapabilities) return cachedCapabilities;
  if (typeof document === 'undefined') {
    return {
      safari: false,
      hdr: false,
      hevc: false,
      hevcHls: false,
      av1: false,
      vp9: false,
      matroska: false,
      webm: false,
      ac3: false,
      opusInMp4: false,
      flacInMp4: false,
    };
  }

  const video = document.createElement('video');
  const can = (type: string) => video.canPlayType(type) !== '';
  const safari = isSafariBrowser();
  const hevc = can(HEVC_TYPE);

  cachedCapabilities = {
    safari,
    hdr: window.matchMedia('(dynamic-range: high)').matches,
    hevc,
    hevcHls:
      hevc &&
      (safari || (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(HEVC_TYPE))),
    av1: can('video/mp4; codecs="av01.0.08M.08"'),
    vp9: can('video/webm; codecs="vp9"'),
    matroska: can('video/x-matroska'),
    webm: can('video/webm; codecs="vp8, vorbis"'),
    ac3: can('audio/mp4; codecs="ac-3"'),
    opusInMp4: can('audio/mp4; codecs="opus"'),
    flacInMp4: can('audio/mp4; codecs="flac"'),
  };
  return cachedCapabilities;
}

function supportedVideoRanges(caps: ClientCapabilities): string[] {
  return caps.hdr
    ? ['SDR', 'HDR10', 'HDR10Plus', 'HLG', 'DOVIWithSDR', 'DOVIWithHDR10', 'DOVIWithHLG']
    : ['SDR', 'DOVIWithSDR'];
}

interface ProfileCondition {
  Condition: 'Equals' | 'NotEquals' | 'LessThanEqual' | 'GreaterThanEqual' | 'EqualsAny';
  Property: string;
  Value: string;
  IsRequired: boolean;
}

function condition(
  Condition: ProfileCondition['Condition'],
  Property: string,
  Value: string,
  IsRequired = false,
): ProfileCondition {
  return { Condition, Property, Value, IsRequired };
}

export function buildDeviceProfile(maxBitrate: number = UNLIMITED_BITRATE) {
  const caps = getCapabilities();
  const ranges = supportedVideoRanges(caps).join('|');

  const mp4Video = ['h264', caps.hevc && 'hevc', caps.vp9 && 'vp9', caps.av1 && 'av1'];
  const mp4Audio = [
    'aac',
    'mp3',
    caps.ac3 && 'ac3',
    caps.ac3 && 'eac3',
    caps.opusInMp4 && 'opus',
    caps.flacInMp4 && 'flac',
  ];
  const list = (values: (string | false)[]) => values.filter(Boolean).join(',');

  const directPlay = [
    {
      Type: 'Video',
      Container: caps.safari ? 'mp4,m4v,mov' : 'mp4,m4v',
      VideoCodec: list(mp4Video),
      AudioCodec: list(mp4Audio),
    },
    caps.matroska && {
      Type: 'Video',
      Container: 'mkv',
      VideoCodec: list(mp4Video),
      AudioCodec: list([...mp4Audio, 'vorbis']),
    },
    caps.webm && {
      Type: 'Video',
      Container: 'webm',
      VideoCodec: list(['vp8', caps.vp9 && 'vp9', caps.av1 && 'av1']),
      AudioCodec: 'vorbis,opus',
    },
    { Type: 'Audio', Container: 'mp3' },
    { Type: 'Audio', Container: 'aac' },
    { Type: 'Audio', Container: 'm4a,m4b', AudioCodec: 'aac' },
    { Type: 'Audio', Container: 'flac' },
    { Type: 'Audio', Container: 'wav' },
  ].filter((entry) => entry !== false);

  const hlsDefaults = {
    Type: 'Video',
    Context: 'Streaming',
    Protocol: 'hls',
    MaxAudioChannels: '2',
    MinSegments: caps.safari ? 2 : 1,
  };

  return {
    Name: 'NodePlay Web',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: maxBitrate,
    MusicStreamingTranscodingBitrate: 320_000,
    DirectPlayProfiles: directPlay,
    TranscodingProfiles: [
      ...(caps.hevcHls
        ? [{ ...hlsDefaults, Container: 'mp4', VideoCodec: 'hevc,h264', AudioCodec: 'aac' }]
        : []),
      { ...hlsDefaults, Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac,mp3' },
      {
        Type: 'Audio',
        Context: 'Streaming',
        Protocol: 'http',
        Container: 'mp3',
        AudioCodec: 'mp3',
        MaxAudioChannels: '2',
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          condition('NotEquals', 'IsAnamorphic', 'true'),
          condition('EqualsAny', 'VideoProfile', 'high|main|baseline|constrained baseline'),
          condition('EqualsAny', 'VideoRangeType', 'SDR'),
          condition('LessThanEqual', 'VideoLevel', '52'),
          condition('NotEquals', 'IsInterlaced', 'true'),
        ],
      },
      {
        Type: 'Video',
        Codec: 'hevc',
        Conditions: [
          condition('NotEquals', 'IsAnamorphic', 'true'),
          condition('EqualsAny', 'VideoProfile', 'main|main 10'),
          condition('EqualsAny', 'VideoRangeType', ranges),
          condition('LessThanEqual', 'VideoLevel', '183'),
          condition('NotEquals', 'IsInterlaced', 'true'),
          ...(caps.safari ? [condition('EqualsAny', 'VideoCodecTag', 'hvc1|dvh1', true)] : []),
        ],
      },
      {
        Type: 'Video',
        Codec: 'vp9,av1',
        Conditions: [condition('EqualsAny', 'VideoRangeType', ranges)],
      },
      {
        Type: 'VideoAudio',
        Conditions: [condition('Equals', 'IsSecondaryAudio', 'false')],
      },
    ],
    SubtitleProfiles: [{ Format: 'vtt', Method: 'External' }],
  };
}

export class PlaybackError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PlaybackError';
  }
}

async function postJson(
  path: string,
  body: unknown,
  init: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<Response> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    ...init,
  });
  if (!response.ok) {
    throw new PlaybackError(`Jellyfin ${response.status} döndürdü`, response.status);
  }
  return response;
}

export interface PlaybackInfoOptions {
  mediaSourceId?: string;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  maxBitrate?: number;
  enableDirectPlay?: boolean;
  allowVideoStreamCopy?: boolean;
  signal?: AbortSignal;
}

export async function getPlaybackInfo(
  itemId: string,
  userId: string,
  options: PlaybackInfoOptions = {},
): Promise<JfPlaybackInfo> {
  const maxBitrate = options.maxBitrate ?? UNLIMITED_BITRATE;
  const response = await postJson(
    `/Items/${encodeURIComponent(itemId)}/PlaybackInfo`,
    {
      UserId: userId,
      MediaSourceId: options.mediaSourceId,
      AudioStreamIndex: options.audioStreamIndex,
      SubtitleStreamIndex: options.subtitleStreamIndex,
      MaxStreamingBitrate: maxBitrate,
      EnableDirectPlay: options.enableDirectPlay ?? true,
      EnableDirectStream: options.enableDirectPlay ?? true,
      EnableTranscoding: true,
      AllowVideoStreamCopy: options.allowVideoStreamCopy ?? true,
      AllowAudioStreamCopy: true,
      DeviceProfile: buildDeviceProfile(maxBitrate),
    },
    { signal: options.signal },
  );

  const info = (await response.json()) as JfPlaybackInfo;
  if (info.ErrorCode) {
    throw new PlaybackError(
      info.ErrorCode === 'NotAllowed'
        ? 'Bu içeriği oynatma iznin yok.'
        : 'Sunucu bu içerik için uygun bir akış bulamadı.',
    );
  }
  return info;
}

const TEXT_SUBTITLE_CODECS = new Set([
  'srt',
  'subrip',
  'ass',
  'ssa',
  'vtt',
  'webvtt',
  'mov_text',
  'text',
  'ttml',
  'smi',
  'sami',
]);

export function isTextSubtitle(stream: JfMediaStream): boolean {
  return stream.IsTextSubtitleStream ?? TEXT_SUBTITLE_CODECS.has((stream.Codec ?? '').toLowerCase());
}

function burnedSubtitleIndex(
  source: JfMediaSource,
  subtitleStreamIndex: number | undefined,
): number | undefined {
  if (subtitleStreamIndex === undefined || subtitleStreamIndex < 0) return undefined;
  const stream = source.MediaStreams?.find(
    (s) => s.Type === 'Subtitle' && s.Index === subtitleStreamIndex,
  );
  return stream && !isTextSubtitle(stream) ? stream.Index : undefined;
}

const DIRECT_MIME_TYPES: Record<string, string> = {
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  matroska: 'video/x-matroska',
};

export interface StreamUrlOptions {
  playSessionId: string;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  maxBitrate?: number;
  isSafari?: boolean;
  allowVideoStreamCopy?: boolean;
}

export interface StreamDescriptor {
  url: string;
  mode: 'direct' | 'hls';
  mimeType: string;
}

export function buildStreamUrl(
  itemId: string,
  mediaSource: JfMediaSource,
  options: StreamUrlOptions,
): StreamDescriptor {
  const streams = mediaSource.MediaStreams ?? [];
  const video = streams.find((s) => s.Type === 'Video');
  const firstAudio = streams.find((s) => s.Type === 'Audio');
  const audioIndex =
    options.audioStreamIndex ?? mediaSource.DefaultAudioStreamIndex ?? firstAudio?.Index;
  const burnIndex = burnedSubtitleIndex(mediaSource, options.subtitleStreamIndex);
  const basePath = `${API_BASE}/Videos/${encodeURIComponent(itemId)}`;
  const mediaSourceId = mediaSource.Id ?? itemId;

  const isSecondaryAudio = firstAudio !== undefined && audioIndex !== firstAudio.Index;
  const exceedsBitrate =
    options.maxBitrate !== undefined && (mediaSource.Bitrate ?? 0) > options.maxBitrate;

  if (
    mediaSource.SupportsDirectPlay &&
    !isSecondaryAudio &&
    !exceedsBitrate &&
    burnIndex === undefined
  ) {
    const params = new URLSearchParams({
      static: 'true',
      MediaSourceId: mediaSourceId,
      PlaySessionId: options.playSessionId,
    });
    const container = (mediaSource.Container ?? '').toLowerCase().split(',')[0];
    return {
      url: `${basePath}/stream?${params}`,
      mode: 'direct',
      mimeType: DIRECT_MIME_TYPES[container] ?? 'video/mp4',
    };
  }

  const caps = getCapabilities();
  const maxBitrate = options.maxBitrate ?? UNLIMITED_BITRATE;
  const audioBitrate = maxBitrate <= 2_000_000 ? 128_000 : 256_000;
  const videoBitrate = maxBitrate - audioBitrate;
  const allowCopy = options.allowVideoStreamCopy ?? true;

  const ranges = supportedVideoRanges(caps);
  const copyHevc =
    allowCopy &&
    burnIndex === undefined &&
    video?.Codec?.toLowerCase() === 'hevc' &&
    (caps.hevcHls || options.isSafari === true) &&
    ranges.includes(video.VideoRangeType ?? 'SDR') &&
    video.BitRate != null &&
    video.BitRate <= videoBitrate;

  const params = new URLSearchParams({
    MediaSourceId: mediaSourceId,
    PlaySessionId: options.playSessionId,
    VideoCodec: copyHevc ? 'hevc,h264' : 'h264',
    AudioCodec: copyHevc ? 'aac' : 'aac,mp3',
    SegmentContainer: copyHevc ? 'mp4' : 'ts',
    MinSegments: (options.isSafari ?? caps.safari) ? '2' : '1',
    MaxStreamingBitrate: String(maxBitrate),
    VideoBitrate: String(videoBitrate),
    AudioBitrate: String(audioBitrate),
    TranscodingMaxAudioChannels: '2',
    EnableTrickplay: 'false',
    'h264-profile': 'high,main,baseline,constrainedbaseline',
    'h264-rangetype': 'SDR',
    'h264-level': '52',
    'h264-deinterlace': 'true',
  });
  if (copyHevc) {
    params.set('hevc-profile', 'main,main10');
    params.set('hevc-rangetype', ranges.join(','));
    params.set('hevc-level', '183');
  }
  if (audioIndex !== undefined) params.set('AudioStreamIndex', String(audioIndex));
  if (burnIndex !== undefined) {
    params.set('SubtitleStreamIndex', String(burnIndex));
    params.set('SubtitleMethod', 'Encode');
  }
  const maxWidth = maxWidthForBitrate(options.maxBitrate);
  if (maxWidth && (video?.Width ?? Infinity) > maxWidth) params.set('MaxWidth', String(maxWidth));
  if (!allowCopy) params.set('AllowVideoStreamCopy', 'false');

  return {
    url: `${basePath}/master.m3u8?${params}`,
    mode: 'hls',
    mimeType: 'application/vnd.apple.mpegurl',
  };
}

export function buildSubtitleUrl(
  itemId: string,
  mediaSourceId: string,
  subtitleStreamIndex: number,
): string {
  return `${API_BASE}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${subtitleStreamIndex}/0/Stream.vtt`;
}

export function buildAudioStreamUrl(
  itemId: string,
  options: { startSeconds?: number; maxBitrate?: number } = {},
): string {
  const caps = getCapabilities();
  const containers = ['mp3', 'aac', 'm4a|aac', 'm4b|aac', 'flac', 'wav'];
  if (caps.webm) containers.push('ogg', 'oga', 'opus', 'webma');
  const params = new URLSearchParams({
    Container: containers.join(','),
    AudioCodec: 'mp3',
    TranscodingContainer: 'mp3',
    TranscodingProtocol: 'http',
    MaxStreamingBitrate: String(options.maxBitrate ?? UNLIMITED_BITRATE),
    AudioBitRate: '320000',
  });
  if (options.startSeconds) {
    params.set('StartTimeTicks', String(secondsToTicks(options.startSeconds)));
  }
  return `${API_BASE}/Audio/${encodeURIComponent(itemId)}/universal?${params}`;
}

export interface PlaybackReport {
  itemId: string;
  positionSeconds: number;
  mediaSourceId?: string;
  playSessionId?: string;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  isPaused?: boolean;
  isMuted?: boolean;
  volume?: number;
  mode?: StreamDescriptor['mode'];
}

async function report(path: string, body: unknown): Promise<void> {
  try {
    await postJson(path, body, { keepalive: true });
  } catch (error) {
    console.warn('[NodePlay] İzleme durumu bildirilemedi:', error);
  }
}

function toSessionBody(state: PlaybackReport) {
  return {
    ItemId: state.itemId,
    MediaSourceId: state.mediaSourceId,
    PlaySessionId: state.playSessionId,
    PositionTicks: secondsToTicks(state.positionSeconds),
    AudioStreamIndex: state.audioStreamIndex,
    SubtitleStreamIndex: state.subtitleStreamIndex,
    IsPaused: state.isPaused ?? false,
    IsMuted: state.isMuted ?? false,
    VolumeLevel: state.volume === undefined ? undefined : Math.round(state.volume * 100),
    PlayMethod: state.mode === 'hls' ? 'Transcode' : 'DirectPlay',
    CanSeek: true,
  };
}

export function reportPlaybackStart(state: PlaybackReport): Promise<void> {
  return report('/Sessions/Playing', toSessionBody(state));
}

export function reportPlaybackProgress(state: PlaybackReport): Promise<void> {
  return report('/Sessions/Playing/Progress', toSessionBody(state));
}

export function reportPlaybackStopped(
  state: PlaybackReport & { failed?: boolean },
): Promise<void> {
  return report('/Sessions/Playing/Stopped', {
    ItemId: state.itemId,
    MediaSourceId: state.mediaSourceId,
    PlaySessionId: state.playSessionId,
    PositionTicks: secondsToTicks(state.positionSeconds),
    Failed: state.failed ?? false,
  });
}
