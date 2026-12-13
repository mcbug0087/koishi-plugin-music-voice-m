import { promises as fs } from 'node:fs'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import type { Context } from 'koishi'

import { PRESET_FULL_METING_APIS, PRESET_TRIAL_METING_APIS } from './config'
import type {
  MetingSearchItem,
  NetEasePodcastResponse,
  PluginLogger,
  RuntimeConfig,
  SongData,
} from './types'

const SEARCH_TIMEOUT_MS = 8000
const SOURCE_TIMEOUT_MS = 8000
const DOWNLOAD_TIMEOUT_MS = 15000
const REQUEST_TIMEOUT_REASON = 'music-voice-request-timeout'

interface RequestCandidate {
  label: string
  run: (signal: AbortSignal) => Promise<string>
}

// 候选请求返回“格式正确但内容为空”（例如空歌曲列表）时标记的错误。
// 空结果不应当作成功，需要继续等待其他候选返回。
class EmptyResultError extends Error {
  constructor(description: string) {
    super(`${description} 返回空结果`)
    this.name = 'EmptyResultError'
  }
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

function getHostLabel(targetUrl: string) {
  try {
    return new URL(targetUrl).host
  } catch {
    return targetUrl
  }
}

function createTimeout(ctx: Context, controller: AbortController, timeoutMs: number) {
  return ctx.setTimeout(() => controller.abort(REQUEST_TIMEOUT_REASON), timeoutMs)
}

function buildApiUrl(baseUrl: string, params: Record<string, string | number>) {
  const search = new URLSearchParams()

  for (const [key, value] of Object.entries(params)) {
    search.set(key, String(value))
  }

  // 自定义 API 可能自带查询参数，这里保留原有参数后再追加。
  const separator = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${separator}${search.toString()}`
}

function getApiBaseUrls(config: RuntimeConfig) {
  const urls = config.type === 'custom'
    ? [config.text ?? '']
    : config.allowTrialOnly
      ? PRESET_TRIAL_METING_APIS
      : PRESET_FULL_METING_APIS

  return urls.filter(Boolean)
}

async function requestText(targetUrl: string, signal: AbortSignal) {
  const response = await fetch(targetUrl, {
    method: 'GET',
    signal,
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }

  return await response.text()
}

function isMediaContentType(contentType: string | null) {
  if (!contentType) {
    return false
  }

  const normalized = contentType.toLowerCase()
  return normalized.startsWith('audio/')
    || normalized.startsWith('video/')
    || normalized.includes('application/octet-stream')
}

async function requestSource(targetUrl: string, signal: AbortSignal) {
  const response = await fetch(targetUrl, {
    method: 'GET',
    signal,
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }

  if (isMediaContentType(response.headers.get('content-type'))) {
    await response.body?.cancel()
    return response.url || targetUrl
  }

  return await response.text()
}

function buildDirectCandidates(targetUrls: string[]): RequestCandidate[] {
  return targetUrls.map((targetUrl) => ({
    label: `${getHostLabel(targetUrl)} 直连`,
    run: (signal) => requestSource(targetUrl, signal),
  }))
}

async function raceRequests<T>(
  ctx: Context,
  candidates: RequestCandidate[],
  timeoutMs: number,
  parser: (content: string) => T | null,
  description: string,
  logger: PluginLogger,
  /** 判定结果是否为空（空结果按失败处理，会继续等待其他候选）。 */
  isEmpty?: (value: T) => boolean,
) {
  if (!candidates.length) {
    throw new Error(`${description} 没有可用请求。`)
  }

  const controllers = candidates.map(() => new AbortController())
  const tasks = candidates.map(async (candidate, index) => {
    const controller = controllers[index]
    const disposeTimeout = createTimeout(ctx, controller, timeoutMs)

    try {
      logger.debug(`${description} 开始请求`, candidate.label)
      const raw = await candidate.run(controller.signal)
      const parsed = parser(raw)

      if (parsed === null) {
        throw new Error('返回结果不可用')
      }

      // 空结果视为失败，让 Promise.any 继续等待其他候选返回。
      if (isEmpty?.(parsed)) {
        throw new EmptyResultError(candidate.label)
      }

      logger.debug(`${description} 命中`, candidate.label)
      return parsed
    } catch (error) {
      // 空结果需要保留原始错误类型，便于汇总时区分“搜不到”与“请求失败”。
      if (error instanceof EmptyResultError) {
        logger.debug(`${description} 返回空结果`, candidate.label)
        throw error
      }

      if (controller.signal.aborted && controller.signal.reason === REQUEST_TIMEOUT_REASON) {
        throw new Error(`${candidate.label} 请求超时`)
      }

      if (controller.signal.aborted) {
        throw new Error(`${candidate.label} 已取消`)
      }

      throw new Error(`${candidate.label} 请求失败：${getErrorMessage(error)}`)
    } finally {
      disposeTimeout()
    }
  })

  try {
    return await Promise.any(tasks)
  } catch (error) {
    // 全部候选失败：若每个候选都只是返回空结果，则视为没有搜索到可用内容。
    if (error instanceof AggregateError && error.errors.length > 0
      && error.errors.every((item: unknown) => item instanceof EmptyResultError)) {
      logger.debug(`${description} 全部返回空结果`, error.errors.length)
      throw new EmptyResultError(description)
    }

    logger.error(`${description} 全部失败`, error)
    throw error
  } finally {
    for (const controller of controllers) {
      controller.abort()
    }
  }
}

function normalizeSourceUrl(value: unknown) {
  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()

  if (!trimmed) {
    return null
  }

  try {
    const url = new URL(trimmed)

    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return trimmed
    }
  } catch {
    // 忽略，交由上层继续尝试其他候选。
  }

  return null
}

function parseSearchResponse(content: string): SongData[] | null {
  try {
    const parsed = JSON.parse(content) as unknown

    if (!Array.isArray(parsed)) {
      return null
    }

    return parsed.flatMap<SongData>((item) => {
      if (!item || typeof item !== 'object') {
        return []
      }

      const song = item as MetingSearchItem
      const name = song.name ?? song.title
      const sourceUrl = normalizeSourceUrl(song.url)

      if (!name || !sourceUrl) {
        return []
      }

      return [{
        name,
        artists: song.artist ?? song.author ?? '',
        sourceUrl,
      }]
    })
  } catch {
    return null
  }
}

/**
 * 部分 Meting-API 会忽略 page/limit 并固定返回首屏数据。
 * 当返回条数超过单页大小时，改为在本地按页切片。
 */
function slicePage(songs: SongData[], limit: number, page: number) {
  if (songs.length <= limit) {
    return songs
  }

  const start = (page - 1) * limit
  return songs.slice(start, start + limit)
}

function tryParseUrl(content: string) {
  const trimmed = content.trim()

  if (!trimmed) {
    return null
  }

  const directUrl = normalizeSourceUrl(trimmed)

  if (directUrl) {
    return directUrl
  }

  try {
    const parsed = JSON.parse(trimmed) as { url?: unknown }
    return normalizeSourceUrl(parsed.url)
  } catch {
    return null
  }
}

function resolveExtension(contentType: string | null) {
  if (!contentType) {
    return '.mp3'
  }

  if (contentType.includes('audio/mpeg')) return '.mp3'
  if (contentType.includes('audio/mp4')) return '.m4a'
  if (contentType.includes('audio/wav')) return '.wav'
  if (contentType.includes('audio/flac')) return '.flac'

  return '.mp3'
}

async function fetchArrayBuffer(ctx: Context, targetUrl: string, timeoutMs: number) {
  const controller = new AbortController()
  const disposeTimeout = createTimeout(ctx, controller, timeoutMs)

  try {
    const response = await fetch(targetUrl, {
      method: 'GET',
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }

    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type'),
    }
  } finally {
    disposeTimeout()
    controller.abort()
  }
}

/**
 * 通过 Meting-API 的 type=search 搜索歌曲。
 * 返回结果直接携带音源地址，无需再按歌曲 ID 解析直链。
 */
export async function searchNetEase(
  ctx: Context,
  config: RuntimeConfig,
  keyword: string,
  limit: number,
  page: number,
  logger: PluginLogger,
) {
  const targetUrls = getApiBaseUrls(config).map((baseUrl) => buildApiUrl(baseUrl, {
    server: 'netease',
    type: 'search',
    id: keyword,
    page,
    limit,
    br: config.br,
  }))

  try {
    const songs = await raceRequests(
      ctx,
      targetUrls.map<RequestCandidate>((targetUrl) => ({
        label: `${getHostLabel(targetUrl)} 直连`,
        run: (signal) => requestText(targetUrl, signal),
      })),
      SEARCH_TIMEOUT_MS,
      parseSearchResponse,
      '网易云搜索',
      logger,
      // 空歌曲列表视为无效结果，交由其他候选 API 继续尝试。
      (result) => !result.length,
    )

    return slicePage(songs, limit, page)
  } catch (error) {
    // 所有候选都只返回空列表时，按“未搜索到歌曲”返回空数组，由上层提示更换关键词。
    if (error instanceof EmptyResultError) {
      return []
    }

    throw error
  }
}

export async function resolveSongSource(
  ctx: Context,
  config: RuntimeConfig,
  songId: number,
  logger: PluginLogger,
) {
  // Meting 需要显式指定网易云源；搜索与直链解析使用同一组 API。
  const targetUrls = getApiBaseUrls(config).map((baseUrl) => buildApiUrl(baseUrl, {
    server: 'netease',
    type: 'url',
    id: songId,
    br: config.br,
  }))

  return await raceRequests(
    ctx,
    buildDirectCandidates(targetUrls),
    SOURCE_TIMEOUT_MS,
    tryParseUrl,
    '歌曲直链获取',
    logger,
  )
}

export async function resolvePodcastSource(
  ctx: Context,
  config: RuntimeConfig,
  podcastUrl: string,
  logger: PluginLogger,
) {
  const url = new URL(podcastUrl)
  const programId = url.searchParams.get('id')

  if (!programId || !/^\d+$/.test(programId)) {
    throw new Error('网易云播客链接缺少有效的节目 ID')
  }

  const controller = new AbortController()
  const disposeTimeout = createTimeout(ctx, controller, SOURCE_TIMEOUT_MS)

  try {
    // 通过节目详情接口拿到对应音频 ID。
    const response = await fetch(
      `https://music.163.com/api/dj/program/detail?id=${programId}`,
      {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://music.163.com/',
        },
      },
    )

    if (!response.ok) {
      throw new Error(`节目详情 HTTP ${response.status}`)
    }

    const data = await response.json() as NetEasePodcastResponse
    const songId = data.program?.mainSong?.id

    if (!songId) {
      throw new Error('节目详情中没有找到音频 ID')
    }

    logger.debug('网易云播客节目已解析', { programId, songId })

    return await resolveSongSource(ctx, config, songId, logger)
  } finally {
    disposeTimeout()
    controller.abort()
  }
}

export async function fetchSongBuffer(ctx: Context, targetUrl: string) {
  const result = await fetchArrayBuffer(ctx, targetUrl, DOWNLOAD_TIMEOUT_MS)
  return result.buffer
}

export interface SongFileDownload {
  filePath: string
  /** 按响应 MIME 推断出的扩展名，例如 .mp3。 */
  extension: string
}

export async function downloadSongFile(ctx: Context, targetUrl: string) {
  const result = await fetchArrayBuffer(ctx, targetUrl, DOWNLOAD_TIMEOUT_MS)
  const extension = resolveExtension(result.contentType)
  // 临时文件保持随机名，避免并发下载时互相覆盖。
  const filename = `${crypto.randomBytes(8).toString('hex')}${extension}`
  const filePath = path.join(os.tmpdir(), filename)

  await fs.writeFile(filePath, result.buffer)
  return { filePath, extension } satisfies SongFileDownload
}
