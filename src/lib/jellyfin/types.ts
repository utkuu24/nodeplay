export interface JfPublicSystemInfo {
  LocalAddress?: string | null;
  ServerName?: string | null;
  Version?: string | null;
  ProductName?: string | null;
  OperatingSystem?: string | null;
  Id?: string | null;
  StartupWizardCompleted?: boolean | null;
}

export interface JfUserPolicy {
  IsAdministrator?: boolean;
  IsHidden?: boolean;
  IsDisabled?: boolean;
  EnableCollectionManagement?: boolean;
  EnableSubtitleManagement?: boolean;
  EnableMediaPlayback?: boolean;
  EnableAudioPlaybackTranscoding?: boolean;
  EnableVideoPlaybackTranscoding?: boolean;
  EnablePlaybackRemuxing?: boolean;
  ForceRemoteSourceTranscoding?: boolean;
  EnableContentDeletion?: boolean;
  EnableContentDownloading?: boolean;
  EnableAllFolders?: boolean;
  EnabledFolders?: string[] | null;
  BlockedMediaFolders?: string[] | null;
  EnableAllDevices?: boolean;
  EnabledDevices?: string[] | null;
  MaxActiveSessions?: number;
  RemoteClientBitrateLimit?: number;
}

export type LanguageMode = 'auto' | 'dub' | 'original';

export interface JfUserConfiguration {
  AudioLanguagePreference?: string | null;
  PlayDefaultAudioTrack?: boolean;
  SubtitleLanguagePreference?: string | null;
  DisplayMissingEpisodes?: boolean;
  GroupedFolders?: string[];
  SubtitleMode?: string;
  DisplayCollectionsView?: boolean;
  EnableLocalPassword?: boolean;
  OrderedViews?: string[];
  LatestItemsExcludes?: string[];
  MyMediaExcludes?: string[];
  HidePlayedInLatest?: boolean;
  RememberAudioSelections?: boolean;
  RememberSubtitleSelections?: boolean;
  EnableNextEpisodeAutoPlay?: boolean;
  LanguageMode?: LanguageMode;
  CastReceiverId?: string | null;
}

export interface JfUser {
  Id: string;
  Name: string;
  ServerId?: string | null;
  ServerName?: string | null;
  PrimaryImageTag?: string | null;
  PrimaryImageAspectRatio?: number | null;
  HasPassword?: boolean;
  HasConfiguredPassword?: boolean;
  HasConfiguredEasyPassword?: boolean;
  EnableAutoLogin?: boolean | null;
  LastLoginDate?: string | null;
  LastActivityDate?: string | null;
  Configuration?: JfUserConfiguration | null;
  Policy?: JfUserPolicy | null;
}

export interface JfUserItemData {
  Rating?: number | null;
  PlayedPercentage?: number | null;
  UnplayedItemCount?: number | null;
  PlaybackPositionTicks: number;
  PlayCount: number;
  IsFavorite: boolean;
  Likes?: boolean | null;
  LastPlayedDate?: string | null;
  Played: boolean;
  Key?: string | null;
  ItemId?: string | null;
}

export interface JfPerson {
  Id: string;
  Name: string;
  Role?: string | null;
  Type?: string;
  PrimaryImageTag?: string | null;
}

export interface JfNameGuidPair {
  Id: string;
  Name?: string | null;
}

export interface JfChapterInfo {
  StartPositionTicks: number;
  Name?: string | null;
  ImageTag?: string | null;
  ImageDateModified?: string;
}

export type JfMediaStreamType =
  | "Audio"
  | "Video"
  | "Subtitle"
  | "EmbeddedImage"
  | "Data"
  | "Lyric";

export type JfSubtitleDeliveryMethod =
  | "Encode"
  | "Embed"
  | "External"
  | "Hls"
  | "Drop";

export interface JfMediaStream {
  Codec?: string | null;
  CodecTag?: string | null;
  Language?: string | null;
  ColorRange?: string | null;
  ColorSpace?: string | null;
  ColorTransfer?: string | null;
  ColorPrimaries?: string | null;
  DvVersionMajor?: number | null;
  DvVersionMinor?: number | null;
  DvProfile?: number | null;
  DvLevel?: number | null;
  Rotation?: number | null;
  Comment?: string | null;
  Title?: string | null;
  Hdr10PlusPresentFlag?: boolean | null;
  VideoRange?: string | null;
  VideoRangeType?: string | null;
  VideoDoViTitle?: string | null;
  AudioSpatialFormat?: string | null;
  LocalizedUndefined?: string | null;
  LocalizedDefault?: string | null;
  LocalizedForced?: string | null;
  LocalizedExternal?: string | null;
  LocalizedHearingImpaired?: string | null;
  LocalizedLanguage?: string | null;
  LocalizedOriginal?: string | null;
  DisplayTitle?: string | null;
  CanDelete?: boolean;
  IsInterlaced?: boolean;
  IsAVC?: boolean | null;
  ChannelLayout?: string | null;
  BitRate?: number | null;
  BitDepth?: number | null;
  Channels?: number | null;
  SampleRate?: number | null;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsHearingImpaired?: boolean;
  IsOriginal?: boolean;
  Height?: number | null;
  Width?: number | null;
  AverageFrameRate?: number | null;
  RealFrameRate?: number | null;
  ReferenceFrameRate?: number | null;
  Profile?: string | null;
  Type: JfMediaStreamType;
  AspectRatio?: string | null;
  Index: number;
  Score?: number | null;
  IsExternal?: boolean;
  DeliveryMethod?: JfSubtitleDeliveryMethod | null;
  DeliveryUrl?: string | null;
  IsExternalUrl?: boolean | null;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  Path?: string | null;
  PixelFormat?: string | null;
  Level?: number | null;
  IsAnamorphic?: boolean | null;
}

export interface JfMediaSource {
  Protocol?: string;
  Id?: string | null;
  Path?: string | null;
  Type?: string;
  Container?: string | null;
  Size?: number | null;
  Name?: string | null;
  IsRemote?: boolean;
  ETag?: string | null;
  RunTimeTicks?: number | null;
  ReadAtNativeFramerate?: boolean;
  SupportsTranscoding?: boolean;
  SupportsDirectStream?: boolean;
  SupportsDirectPlay?: boolean;
  IsInfiniteStream?: boolean;
  RequiresOpening?: boolean;
  OpenToken?: string | null;
  RequiresClosing?: boolean;
  LiveStreamId?: string | null;
  BufferMs?: number | null;
  RequiresLooping?: boolean;
  SupportsProbing?: boolean;
  VideoType?: string | null;
  IsoType?: string | null;
  Video3DFormat?: string | null;
  MediaStreams?: JfMediaStream[] | null;
  Formats?: string[] | null;
  Bitrate?: number | null;
  RequiredHttpHeaders?: Record<string, string> | null;
  TranscodingUrl?: string | null;
  TranscodingSubProtocol?: string | null;
  TranscodingContainer?: string | null;
  DefaultAudioStreamIndex?: number | null;
  DefaultSubtitleStreamIndex?: number | null;
  HasSegments?: boolean;
}

export type JfImageType =
  | "Primary"
  | "Art"
  | "Backdrop"
  | "Banner"
  | "Logo"
  | "Thumb"
  | "Disc"
  | "Box"
  | "Screenshot"
  | "Menu"
  | "Chapter"
  | "BoxRear"
  | "Profile";

export type JfImageBlurHashes = Partial<
  Record<JfImageType, Record<string, string>>
>;

export interface JfItem {
  Id: string;
  Name: string;
  OriginalTitle?: string | null;
  ServerId?: string | null;
  Etag?: string | null;
  Type: string;
  MediaType?: string | null;
  CollectionType?: string | null;
  Overview?: string | null;
  Taglines?: string[] | null;
  Genres?: string[] | null;
  GenreItems?: JfNameGuidPair[] | null;
  Tags?: string[] | null;
  Studios?: JfNameGuidPair[] | null;
  People?: JfPerson[] | null;
  ProductionYear?: number | null;
  PremiereDate?: string | null;
  EndDate?: string | null;
  DateCreated?: string | null;
  DateLastMediaAdded?: string | null;
  OfficialRating?: string | null;
  CommunityRating?: number | null;
  CriticRating?: number | null;
  RunTimeTicks?: number | null;
  CumulativeRunTimeTicks?: number | null;
  AspectRatio?: string | null;
  PrimaryImageAspectRatio?: number | null;
  Container?: string | null;
  Path?: string | null;
  IsFolder?: boolean | null;
  IsHD?: boolean | null;
  Width?: number | null;
  Height?: number | null;
  HasSubtitles?: boolean | null;
  HasTurkishAudio?: boolean;
  HasTurkishSubtitles?: boolean;
  OnlineSource?: { Kind: "youtube" | "archive"; Url: string } | null;
  ParentId?: string | null;
  SeriesId?: string | null;
  SeriesName?: string | null;
  SeriesPrimaryImageTag?: string | null;
  SeriesThumbImageTag?: string | null;
  SeasonId?: string | null;
  SeasonName?: string | null;
  IndexNumber?: number | null;
  IndexNumberEnd?: number | null;
  ParentIndexNumber?: number | null;
  ChildCount?: number | null;
  RecursiveItemCount?: number | null;
  MovieCount?: number | null;
  SeriesCount?: number | null;
  EpisodeCount?: number | null;
  Status?: string | null;
  SortName?: string | null;
  LocationType?: string | null;
  VideoType?: string | null;
  ProviderIds?: Record<string, string | null> | null;
  ImageTags?: Partial<Record<JfImageType, string>> | null;
  BackdropImageTags?: string[] | null;
  ScreenshotImageTags?: string[] | null;
  ParentLogoItemId?: string | null;
  ParentLogoImageTag?: string | null;
  ParentBackdropItemId?: string | null;
  ParentBackdropImageTags?: string[] | null;
  ParentThumbItemId?: string | null;
  ParentThumbImageTag?: string | null;
  ParentPrimaryImageItemId?: string | null;
  ParentPrimaryImageTag?: string | null;
  ImageBlurHashes?: JfImageBlurHashes | null;
  UserData?: JfUserItemData | null;
  MediaSources?: JfMediaSource[] | null;
  MediaStreams?: JfMediaStream[] | null;
  Chapters?: JfChapterInfo[] | null;
  CanDelete?: boolean | null;
  CanDownload?: boolean | null;
  LocalTrailerCount?: number | null;
  SpecialFeatureCount?: number | null;
  OriginalLanguage?: string | null;
}

export interface JfLibraryView extends JfItem {
  CollectionType?: string | null;
  IsFolder?: boolean | null;
}

export interface JfItemsResponse<T extends JfItem = JfItem> {
  Items: T[];
  TotalRecordCount: number;
  StartIndex?: number;
}

export interface JfPlaybackInfo {
  MediaSources: JfMediaSource[];
  PlaySessionId?: string | null;
  ErrorCode?: string | null;
}

export interface JfAuthResult {
  User: JfUser;
  AccessToken: string;
  ServerId?: string | null;
}

export interface JfItemsQueryParams {
  parentId?: string;
  includeItemTypes?: string | string[];
  excludeItemTypes?: string | string[];
  recursive?: boolean;
  sortBy?: string | string[];
  sortOrder?: "Ascending" | "Descending";
  startIndex?: number;
  limit?: number;
  searchTerm?: string;
  genres?: string | string[];
  years?: number | number[];
  filters?: string | string[];
  isFavorite?: boolean;
  isPlayed?: boolean;
  mediaTypes?: string | string[];
  fields?: string | string[];
  enableUserData?: boolean;
  enableImages?: boolean;
  imageTypeLimit?: number;
  enableImageTypes?: string | string[];
  enableTotalRecordCount?: boolean;
  nameStartsWith?: string;
  personIds?: string | string[];
  studioIds?: string | string[];
  genreIds?: string | string[];
  ids?: string | string[];
}

export interface AuthLoginResponse {
  authenticated: true;
  user: JfUser;
  deviceId: string;
}

export type AuthMeResponse =
  | {
      authenticated: true;
      user: JfUser;
      deviceId: string;
      serverInfo: JfPublicSystemInfo | null;
    }
  | {
      authenticated: false;
      serverInfo?: JfPublicSystemInfo | null;
      error?: string;
    };

export interface AuthLogoutResponse {
  authenticated: false;
  loggedOut: true;
}
