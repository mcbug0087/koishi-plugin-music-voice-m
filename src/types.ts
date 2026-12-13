export type RecallTarget = 'generationTip' | 'songList'

export type SilentMessage =
  | 'promptTimeout'
  | 'exitPrompt'
  | 'invalidNumber'
  | 'getSongFailed'

export type RateLimitScope = 'user' | 'channel' | 'platform'

export type RequestMode = 'apis' | 'custom'

export type AudioQuality = 128 | 192 | 320 | 2000

export type SendType = 'text' | 'audio' | 'audiobuffer' | 'video' | 'file'

export type ListMode = 'text' | 'image'

export interface MusicVoiceConfig {
  commandName: string
  commandAlias: string
  generationTip: string
  recallTargets?: RecallTarget[]
  silentMessages?: SilentMessage[]
  waitForTimeout: number
  listMode: ListMode
  preferQQMarkdown?: boolean
  textChannel?: string
  backgroundChannel?: string
  searchListCount: number
  nextPageCommand: string
  prevPageCommand: string
  exitCommandList: string[]
  menuExitCommandTip: boolean
  enableRateLimit: boolean
  rateLimitScope?: RateLimitScope
  rateLimitInterval?: number
  type: RequestMode
  text?: string
  allowTrialOnly: boolean
  br: AudioQuality
  srcToWhat: SendType
  loggerinfo: boolean
}

export type RuntimeConfig = MusicVoiceConfig

export interface SongData {
  name: string
  artists: string
  /** Meting-API 直接返回的歌曲音源地址。 */
  sourceUrl: string
}

/** 兼容 qijie233 的 name/artist 与 upstream 的 title/author 两种字段命名。 */
export interface MetingSearchItem {
  name?: string
  title?: string
  artist?: string
  author?: string
  url?: string
}

export interface NetEasePodcastResponse {
  program?: {
    mainSong?: { id?: number }
  }
}

export interface PluginLogger {
  debug: (...args: unknown[]) => void
  warn: (message: string, error?: unknown) => void
  error: (message: string, error?: unknown) => void
}
