// 学习模式取文：抓 HTML、抽标题与正文段落。不解析 JS 渲染页，抓不到就明说。
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  hellip: '…', mdash: '—', ndash: '–', middot: '·', times: '×', copy: '©',
}

const ARTICLE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36'

export function decodeEntities(text) {
  return String(text)
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
}

function pick(html, regexes) {
  for (const regex of regexes) {
    const hit = regex.exec(html)
    if (hit) return decodeEntities(hit[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  }
  return null
}

function bestContainer(html) {
  const candidates = [
    /<div[^>]+id=["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i,
    /<article[^>]*>([\s\S]*?)<\/article>/i,
    /<div[^>]+class=["'][^"']*(?:article|post|content|rich_media)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /<main[^>]*>([\s\S]*?)<\/main>/i,
  ]
  let best = null
  for (const regex of candidates) {
    const hit = regex.exec(html)
    if (!hit) continue
    if (!best || hit[1].length > best.length) best = hit[1]
  }
  return best || html
}

// ── 图片 ──────────────────────────────────────────────────────
// 正文里的 <img> 抽成独占一行的 markdown 图片：阅读视图按原位置内联显示，
// 段落索引照旧按「块」数，标记不会因为多了一张图而错位。
const IMAGE_TOKEN = '\u0001'
const IMAGE_LINE = /^!\[([^\]]*)\]\((\S+?)\)$/
const JUNK_IMAGE_ATTR = /(emoji|emoticon|icon|avatar|qrcode|logo|badge|wx_follow)/i
const JUNK_IMAGE_PATH = /(^|[/._-])(emojis?|emoticons?|icons?|avatars?|qrcodes?|logos?|badges?)([/._-]|$)/i

/** 只有整行就是 `![alt](url)` 才算图片，混在文字里的不算。 */
export function isImageLine(line) {
  return IMAGE_LINE.test(String(line || '').trim())
}

export function parseImageLine(line) {
  const hit = IMAGE_LINE.exec(String(line || '').trim())
  return hit ? { alt: hit[1], url: hit[2] } : null
}

/** 交给模型的上下文不要带图片行——那里只有 URL，没有信息。 */
export function textOnly(paragraphs) {
  return (paragraphs || []).filter((line) => !isImageLine(line))
}

function attrsOf(tag) {
  const map = {}
  const regex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  let hit = regex.exec(tag)
  while (hit) {
    map[hit[1].toLowerCase()] = decodeEntities(hit[2] ?? hit[3] ?? hit[4] ?? '')
    hit = regex.exec(tag)
  }
  return map
}

/** 头像、表情、二维码、图标这类装饰图不算「正文配图」。 */
function junkImage(attrs, url) {
  if (JUNK_IMAGE_ATTR.test(attrs.class || '') || JUNK_IMAGE_ATTR.test(attrs.id || '')) return true
  let pathname = ''
  try {
    pathname = new URL(url).pathname
  } catch {
    pathname = String(url)
  }
  if (/\.svg$/i.test(pathname)) return true
  if (JUNK_IMAGE_PATH.test(pathname)) return true
  const width = Number(attrs['data-w'] || attrs.width || 0)
  const height = Number(attrs['data-h'] || attrs.height || 0)
  if (width && width < 60) return true
  if (height && height < 60) return true
  const styleWidth = /width\s*:\s*(\d+)px/i.exec(attrs.style || '')
  if (styleWidth && Number(styleWidth[1]) < 60) return true
  return false
}

/** 把 <img> 换成带分隔符的占位，后面按行还原成 markdown 图片。 */
function replaceImages(html, base) {
  return String(html).replace(/<img\b[^>]*>/gi, (tag) => {
    const attrs = attrsOf(tag)
    // 公众号、知乎这类懒加载把真地址放在 data-src 里，src 只是占位图。
    const raw = attrs['data-src'] || attrs['data-original'] || attrs['data-actualsrc'] || attrs['data-lazy-src'] || attrs['data-croporisrc'] || attrs.src
    if (!raw || /^data:/i.test(raw)) return ' '
    let url
    try {
      url = new URL(raw.trim(), base || undefined).href
    } catch {
      return ' '
    }
    if (!/^https?:/i.test(url)) return ' '
    if (junkImage(attrs, url)) return ' '
    const alt = String(attrs.alt || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80)
    return `\n\n${IMAGE_TOKEN}${alt}${IMAGE_TOKEN}${url}\n\n`
  })
}

function blocksOf(line) {
  const blocks = []
  const regex = /\u0001([^\u0001]*)\u0001(\S+)/g
  let last = 0
  let hit = regex.exec(line)
  while (hit) {
    const before = line.slice(last, hit.index).trim()
    if (before) blocks.push({ type: 'text', value: before })
    blocks.push({ type: 'image', alt: hit[1], url: hit[2] })
    last = hit.index + hit[0].length
    hit = regex.exec(line)
  }
  const tail = line.slice(last).trim()
  if (tail) blocks.push({ type: 'text', value: tail })
  return blocks
}

export function extractParagraphs(fragment, base = null) {
  const cleaned = replaceImages(fragment, base)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|li|h[1-6]|blockquote|tr|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(cleaned)
  const seen = new Set()
  const paragraphs = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/[ \t\u00a0]+/g, ' ').trim()
    if (!line) continue
    for (const block of blocksOf(line)) {
      if (block.type === 'image') {
        const key = `img:${block.url}`
        // 同一张图连着出现（有的站 lazy-load 会渲染两次）只留一张。
        if (seen.has(key)) continue
        seen.add(key)
        paragraphs.push(`![${block.alt}](${block.url})`)
        continue
      }
      if (block.value.length < 8) continue
      if (/^(分享|点赞|在看|收藏|阅读原文|广告|微信扫一扫|关注该公众号)/.test(block.value)) continue
      const key = block.value.slice(0, 40)
      if (seen.has(key)) continue
      seen.add(key)
      paragraphs.push(block.value)
    }
  }
  return paragraphs
}

export async function fetchArticle(url) {
  let target
  try {
    target = new URL(url)
  } catch {
    throw Object.assign(new Error('这不是一个合法的链接'), { status: 400 })
  }
  if (!/^https?:$/.test(target.protocol)) throw Object.assign(new Error('只支持 http/https 链接'), { status: 400 })

  let res
  try {
    res = await fetch(target, {
      redirect: 'follow',
      headers: {
        'user-agent': ARTICLE_UA,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    throw Object.assign(new Error(`抓取失败：${error?.message || error}`), { status: 502 })
  }
  if (!res.ok) throw Object.assign(new Error(`抓取失败：HTTP ${res.status}`), { status: 502 })
  const contentType = res.headers.get('content-type') || ''
  if (!/html|text\/plain/i.test(contentType)) {
    throw Object.assign(new Error(`这个链接不是网页（${contentType || '未知类型'}）`), { status: 415 })
  }
  const html = (await res.text()).slice(0, 4_000_000)

  const title = pick(html, [
    /<h1[^>]+id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i,
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i,
    /<h1[^>]*>([\s\S]*?)<\/h1>/i,
    /<title[^>]*>([\s\S]*?)<\/title>/i,
  ])
  const site = pick(html, [
    /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+name=["']application-name["'][^>]+content=["']([^"']+)["']/i,
  ]) || target.hostname
  const author = pick(html, [
    /<meta[^>]+name=["']author["'][^>]+content=["']([^"']+)["']/i,
    /<a[^>]+id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i,
  ])
  const publishedAt = pick(html, [
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<em[^>]+id=["']publish_time["'][^>]*>([\s\S]*?)<\/em>/i,
  ])

  const paragraphs = dropTitleLine(title, extractParagraphs(bestContainer(html), target.href))
  // 图片行只有 URL，不算「正文有多少字」。
  const textLength = textOnly(paragraphs).reduce((sum, line) => sum + line.length, 0)
  return {
    url: target.href,
    title: title || target.hostname,
    site,
    author: author || null,
    publishedAt: publishedAt || null,
    paragraphs,
    textLength,
    // 正文太短通常是登录墙或 JS 渲染页，界面要提示改开原文
    thin: textLength < 400,
  }
}

/** 正文里重复一遍标题是页面的排版，不是内容：只去掉与标题相同的那一段（图片行跳过）。 */
export function dropTitleLine(title, paragraphs) {
  const list = Array.isArray(paragraphs) ? paragraphs : []
  const index = list.findIndex((line) => !isImageLine(line))
  const head = String(index >= 0 ? list[index] : '').replace(/\s+/g, ' ').trim()
  const name = String(title || '').replace(/\s+/g, ' ').trim()
  if (!head || !name || list.length < 2) return paragraphs
  const same = head === name || (head.length > 6 && name.includes(head)) || (name.length > 6 && head.includes(name))
  return same ? [...list.slice(0, index), ...list.slice(index + 1)] : paragraphs
}

// ── 学习 tab：段落、句子、定位 ────────────────────────────────
// 阅读视图和标记必须用同一套段落：文章一旦进 raw，段落以 raw 为准；
// 学习 tab 第一次标记时写 raw 也用 `\n\n` 连接，保证切回来还是同一批。

/** raw 正文 → 段落数组：去掉标题行、抓取说明行；图片行保留（阅读视图要按位置显示）。 */
export function rawParagraphs(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n')
  const kept = []
  let headingSeen = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!headingSeen && /^#\s+/.test(trimmed)) {
      headingSeen = true
      continue
    }
    if (/^>\s*(抓取于|\[Source:|原文[:：]|由 Inbox)/.test(trimmed)) continue
    kept.push(line)
  }
  return kept
    .join('\n')
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean)
}

/** 中文按句号/问号/叹号/分号切句，尾引号和括号并进前一句。 */
export function splitSentences(text) {
  const source = String(text || '')
  const out = []
  let buffer = ''
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    buffer += ch
    if ('。！？；!?;'.includes(ch)) {
      while (i + 1 < source.length && '”"’）)」』】'.includes(source[i + 1])) {
        buffer += source[i + 1]
        i += 1
      }
      if (buffer.trim()) out.push(buffer.trim())
      buffer = ''
    }
  }
  if (buffer.trim()) out.push(buffer.trim())
  return out
}

/**
 * 标记定位：引文能在段落里找到就是准的；找不到（原文被重新抓过、段落顺序变了）
 * 就退回记下来的 para 序号，range 标 null，界面只按段落高亮。
 */
export function relocateMark(mark, paragraphs) {
  const quote = String(mark?.quote || '').trim()
  if (quote) {
    const hits = []
    for (let index = 0; index < paragraphs.length; index += 1) {
      const at = paragraphs[index].indexOf(quote)
      if (at >= 0) hits.push({ para: index, range: [at, at + quote.length] })
    }
    const preferred = hits.length > 1 && Number.isInteger(mark?.para) ? hits.find((hit) => hit.para === mark.para) : null
    const hit = preferred || hits[0]
    if (hit) return { ...hit, rangeReliable: true }
  }
  return { para: Math.max(0, Number(mark?.para) || 0), range: null, rangeReliable: false }
}

// ── 图片代理 ──────────────────────────────────────────────────
// 正文图片由插件代取：公众号图有防盗链，浏览器直连会 403；顺带挡住内网地址。
const IMAGE_CACHE = new Map()
const IMAGE_CACHE_MAX_BYTES = 48 * 1024 * 1024
const IMAGE_MAX_BYTES = 12 * 1024 * 1024
let imageCacheBytes = 0

function privateHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '[::1]' || host === '0.0.0.0') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  if (/^\[?f[cd][0-9a-f]{2}:/i.test(host)) return true
  return false
}

function sniffImageType(buffer) {
  if (!buffer || buffer.length < 12) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  const head = buffer.slice(0, 4).toString('ascii')
  if (head === 'GIF8') return 'image/gif'
  if (head === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (head.slice(0, 2) === 'BM') return 'image/bmp'
  if (head === 'II*\u0000' || head === 'MM\u0000*') return 'image/tiff'
  return null
}

function trimImageCache() {
  while (imageCacheBytes > IMAGE_CACHE_MAX_BYTES && IMAGE_CACHE.size > 1) {
    const oldest = IMAGE_CACHE.entries().next().value
    if (!oldest) break
    IMAGE_CACHE.delete(oldest[0])
    imageCacheBytes -= oldest[1].body.length
  }
}

/** 取一张正文图片：带 referer 与浏览器 UA，失败交给调用方回 4xx/5xx。 */
export async function fetchImage(url, referer = null) {
  let target
  try {
    target = new URL(String(url || ''))
  } catch {
    throw Object.assign(new Error('图片地址不合法'), { status: 400 })
  }
  if (!/^https?:$/.test(target.protocol)) throw Object.assign(new Error('只支持 http/https 图片'), { status: 400 })
  if (privateHost(target.hostname)) throw Object.assign(new Error('这个地址不允许代取'), { status: 400 })

  const cached = IMAGE_CACHE.get(target.href)
  if (cached) return cached

  const headers = {
    'user-agent': ARTICLE_UA,
    accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5',
  }
  if (referer) {
    try {
      const ref = new URL(String(referer))
      if (/^https?:$/.test(ref.protocol)) headers.referer = ref.href
    } catch {
      // referer 不合法就不带，别让一张图拖垮整个请求
    }
  }

  let res
  try {
    res = await fetch(target, { redirect: 'follow', headers, signal: AbortSignal.timeout(15000) })
  } catch (error) {
    throw Object.assign(new Error(`图片抓取失败：${error?.message || error}`), { status: 502 })
  }
  if (!res.ok) throw Object.assign(new Error(`图片抓取失败：HTTP ${res.status}`), { status: 502 })
  const declared = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const body = Buffer.from(await res.arrayBuffer())
  if (!body.length) throw Object.assign(new Error('图片是空的'), { status: 502 })
  if (body.length > IMAGE_MAX_BYTES) throw Object.assign(new Error('图片太大，不代取'), { status: 413 })
  const type = /^image\//.test(declared) ? declared : sniffImageType(body)
  if (!type) throw Object.assign(new Error(`这个地址不是图片（${declared || '未知类型'}）`), { status: 415 })

  const entry = { body, type }
  IMAGE_CACHE.set(target.href, entry)
  imageCacheBytes += body.length
  trimImageCache()
  return entry
}
