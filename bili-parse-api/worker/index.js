/**
 * B 站视频解析 API（Cloudflare Workers）
 *
 * 兼容 https://api.xingzhige.com/API/b_parse/ 的返回结构：
 *   GET /?url=https://www.bilibili.com/video/BV1GJ411x7h7&p=1
 *
 * 可选环境变量（wrangler secret put）：
 *   BILI_COOKIE  你自己的 B 站 Cookie，建议包含 buvid3，例如
 *                "SESSDATA=xxx; bili_jct=xxx; buvid3=xxx"
 *                不配置时会自动向 B 站申请 buvid3。
 *   BILI_UA      自定义 User-Agent
 *
 * 说明：
 * - 只支持普通视频（/video/BVxxx、/video/avxxx、b23.tv 短链）。
 * - 解析出的 url 是 B 站 CDN 直链，下载时必须带 Referer: https://www.bilibili.com/
 * - 大会员/付费/充电专属视频不保证可用。
 */

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
}

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
}

const SHORT_HOST_RE = /(^|\.)(b23\.tv|bili2233\.cn|bili22\.cn|bili23\.cn|bili33\.cn)$/i
const BILI_VIDEO_RE = /\/video\/(BV1[0-9A-Za-z]{9}|av\d+)/i

let buvidCache = { value: '', expire: 0 }
const memo = new Map()

export default {
  async fetch(request, env = {}) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }

    const reqUrl = new URL(request.url)
    const rawUrl = reqUrl.searchParams.get('url')
    if (!rawUrl) {
      return json({ code: -400, msg: 'url参数为空！' })
    }

    try {
      const target = await resolveTarget(rawUrl, reqUrl.searchParams.get('p'))
      if (!target) {
        return json({ code: -400, msg: '解析失败，可能还未支持' })
      }

      const data = await parseVideo(target, env)
      if (!data) {
        return json(failure())
      }

      return json({ code: 0, msg: 'video', data }, 200, {
        'Cache-Control': 'public, max-age=300',
      })
    } catch (error) {
      console.error('parse failed:', error)
      return json(failure())
    }
  },
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  })
}

function failure() {
  return {
    code: 0,
    msg: 'video',
    data: { message: '数据获取失败', type: 'video' },
  }
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined
}

// 把 b23.tv 等短链还原成普通视频地址
async function resolveTarget(rawUrl, pageParam) {
  let current = String(rawUrl).trim()

  if (!/^https?:\/\//i.test(current)) {
    if (/^(BV1[0-9A-Za-z]{9}|av\d+)$/i.test(current)) {
      current = `https://www.bilibili.com/video/${current}`
    } else {
      return null
    }
  }

  let page = Number.parseInt(pageParam || '', 10) || 0

  for (let hop = 0; hop < 4; hop += 1) {
    let url
    try {
      url = new URL(current)
    } catch {
      return null
    }

    const host = url.hostname.toLowerCase()

    if (SHORT_HOST_RE.test(host)) {
      const response = await fetch(url.toString(), {
        redirect: 'manual',
        headers: { 'User-Agent': DEFAULT_UA },
        signal: timeoutSignal(10000),
      })

      const location = response.headers.get('location')
      if (location) {
        current = new URL(location, url).toString()
        continue
      }

      // 少数短链不返回 302，而是在 HTML 里放跳转地址
      const text = await response.text()
      const match = text.match(/https?:\/\/[^"'<\s]+/i)
      if (!match) return null
      current = match[0]
      continue
    }

    if (!/(^|\.)bilibili\.com$/i.test(host)) {
      return null
    }

    const match = url.pathname.match(BILI_VIDEO_RE)
    if (!match) return null

    if (page <= 0) {
      page =
        Number.parseInt(url.searchParams.get('p') || url.searchParams.get('page') || '', 10) || 0
    }

    const pageNo = page > 0 ? page : 1
    const id = match[1]

    if (/^av/i.test(id)) {
      return { aid: id.slice(2), page: pageNo }
    }
    return { bvid: `BV${id.slice(2)}`, page: pageNo }
  }

  return null
}

async function parseVideo(target, env) {
  const memoKey = `${target.bvid || `av${target.aid}`}:${target.page}`
  const cached = memo.get(memoKey)
  if (cached && cached.expire > Date.now()) {
    return cached.data
  }

  const viewUrl = target.bvid
    ? `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(target.bvid)}`
    : `https://api.bilibili.com/x/web-interface/view?aid=${encodeURIComponent(target.aid)}`

  const view = await biliGet(viewUrl, env)
  if (!view || view.code !== 0 || !view.data) return null

  const video = view.data
  const pages =
    Array.isArray(video.pages) && video.pages.length > 0
      ? video.pages
      : [{ cid: video.cid, page: 1 }]

  const page = Math.min(Math.max(target.page || 1, 1), pages.length)
  const cid = pages[page - 1] && pages[page - 1].cid
  if (!cid) return null

  const playUrl =
    'https://api.bilibili.com/x/player/playurl' +
    `?bvid=${encodeURIComponent(video.bvid)}&cid=${cid}` +
    '&qn=64&fnval=1&fnver=0&fourk=1&platform=html5&high_quality=1'

  const play = await biliGet(playUrl, env)
  const directUrl = play && play.data && play.data.durl && play.data.durl[0]
    ? play.data.durl[0].url
    : ''
  if (!directUrl) return null

  const stat = video.stat || {}
  const owner = video.owner || {}

  const data = {
    bvid: video.bvid || '',
    aid: Number(video.aid) || 0,
    cid: Number(cid) || 0,
    video: {
      title: video.title || '',
      fm: toHttps(video.pic || ''),
      lx: '',
      desc: video.desc || '',
      max_qxd:
        (play.data.accept_description && play.data.accept_description[0]) || '高清 720P',
      url: toHttps(directUrl),
    },
    owner: {
      name: owner.name || '',
      mid: Number(owner.mid) || 0,
      face: toHttps(owner.face || ''),
    },
    stat: {
      view: Number(stat.view) || 0,
      reply: Number(stat.reply) || 0,
      favorite: Number(stat.favorite) || 0,
      like: Number(stat.like) || 0,
      coin: Number(stat.coin) || 0,
      share: Number(stat.share) || 0,
      danmuku: Number(stat.danmaku) || 0,
      ctime: Number(video.ctime) || 0,
      time: formatDate(video.pubdate || video.ctime || 0),
    },
    type: 'video',
  }

  if (memo.size > 500) memo.clear()
  memo.set(memoKey, { data, expire: Date.now() + 60000 })
  return data
}

function toHttps(url) {
  return String(url).replace(/^http:/i, 'https:')
}

function formatDate(timestamp) {
  const ts = Number(timestamp)
  if (!ts) return ''
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ts * 1000))
}

function bilibiliHeaders(env, cookie) {
  return {
    'User-Agent': env.BILI_UA || DEFAULT_UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Cookie: cookie,
  }
}

// 不带 Cookie 请求 B 站接口会被 412，先申请 buvid3 并缓存 6 小时
async function getBuvid(env, force = false) {
  const fixed = String(env.BILI_COOKIE || '').trim()
  if (fixed && /buvid3=/.test(fixed)) return ''

  const now = Date.now()
  if (!force && buvidCache.value && buvidCache.expire > now) {
    return buvidCache.value
  }

  try {
    const response = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: bilibiliHeaders(env, ''),
      signal: timeoutSignal(8000),
    })
    const payload = await response.json()
    const b3 = payload && payload.data && payload.data.b_3
    const b4 = payload && payload.data && payload.data.b_4
    const value = [b3 && `buvid3=${b3}`, b4 && `buvid4=${b4}`].filter(Boolean).join('; ')

    buvidCache = { value, expire: now + 6 * 60 * 60 * 1000 }
    return value
  } catch (error) {
    console.error('get buvid failed:', error)
    return ''
  }
}

async function getCookie(env, force = false) {
  const fixed = String(env.BILI_COOKIE || '').trim()
  const buvid = await getBuvid(env, force)
  if (!fixed) return buvid
  if (!buvid || /buvid3=/.test(fixed)) return fixed
  return `${fixed}; ${buvid}`
}

async function biliGet(url, env) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cookie = await getCookie(env, attempt > 0)

    let response
    try {
      response = await fetch(url, {
        headers: bilibiliHeaders(env, cookie),
        signal: timeoutSignal(12000),
      })
    } catch (error) {
      console.error('bilibili request failed:', error)
      return null
    }

    const text = await response.text()
    if (response.status === 412 || text.includes('-412')) {
      continue
    }

    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  return null
}
