/**
 * Recherche Internet gratuite, sans clé ni compte : DuckDuckGo, Bing, puis Wikipédia.
 *
 * Le modèle n'a pas besoin de savoir faire des requêtes : il écrit simplement <web>sa recherche</web>.
 * Le bot fait la recherche lui-même, puis redonne les résultats au modèle qui rédige la réponse.
 * Ça marche donc avec TOUS les modèles (NVIDIA, Z.ai, Gemini, Groq…), au chat comme au téléphone.
 */
export const MAX_SEARCHES = 2 // recherches Internet au plus pour une même réponse

const TAG_NAMES = ['web', 'cherche', 'recherche', 'search']
const TAG_ALT = TAG_NAMES.join('|')
const OPEN_RE = new RegExp(`<\\s*(?:${TAG_ALT})\\s*>`, 'i')
const PAIR_RE = new RegExp(`<\\s*(?:${TAG_ALT})\\s*>([\\s\\S]*?)<\\s*\\/\\s*(?:${TAG_ALT})\\s*>`, 'i')
const PAIR_ALL_RE = new RegExp(`<\\s*(?:${TAG_ALT})\\s*>([\\s\\S]*?)<\\s*\\/\\s*(?:${TAG_ALT})\\s*>`, 'gi')
const STRAY_RE = new RegExp(`<\\s*\\/?\\s*(?:${TAG_ALT})\\s*>`, 'gi')

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  ccedil: 'ç',
  ugrave: 'ù',
  ecirc: 'ê',
  ocirc: 'ô',
  icirc: 'î',
  acirc: 'â',
  euml: 'ë',
  iuml: 'ï',
  uuml: 'ü',
  oelig: 'œ',
  deg: '°',
  euro: '€',
  times: '×',
  middot: '·',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
}

const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi

function codePoint(n) {
  try {
    return String.fromCodePoint(n)
  } catch {
    return ' '
  }
}

/** « &amp; », « &#233; », « &#x27; » -> caractères normaux. */
export function decodeEntities(text) {
  return String(text || '').replace(ENTITY_RE, (all, name) => {
    if (name[0] === '#') {
      const hex = name[1] === 'x' || name[1] === 'X'
      const n = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(n) ? codePoint(n) : ' '
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? ' '
  })
}

/** HTML -> texte simple sur une ligne (titres, extraits de résultats). */
export function cleanHtmlText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|td|blockquote|section|article)\s*>/gi, ' ')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

/** HTML d'une page -> texte lisible (paragraphes conservés). */
export function htmlToText(html) {
  let s = String(html || '')
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style|noscript|template|svg|canvas|iframe|form|nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  const main = s.match(/<article\b[\s\S]*?<\/article\s*>/i) || s.match(/<main\b[\s\S]*?<\/main\s*>/i)
  if (main && cleanHtmlText(main[0]).length > 200) s = main[0]
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote|pre)\s*>/gi, '\n')
  s = decodeEntities(s.replace(/<[^>]*>/g, ' '))
  return s
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function cutText(text, max) {
  const t = String(text || '').trim()
  if (t.length <= max) return t
  const slice = t.slice(0, max)
  const cut = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'), slice.lastIndexOf(' '))
  return `${slice.slice(0, cut > max * 0.5 ? cut : max).trim()}…`
}

/** URL http(s) publique seulement : jamais localhost ni une adresse interne (anti-SSRF). */
export function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false
    if (host.includes(':')) return false // IPv6 : jamais nécessaire pour une page d'article
    const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (ip) {
      const [a, b] = [Number(ip[1]), Number(ip[2])]
      if (a === 0 || a === 10 || a === 127 || a >= 224) return false
      if (a === 169 && b === 254) return false // métadonnées cloud
      if (a === 172 && b >= 16 && b <= 31) return false
      if (a === 192 && b === 168) return false
      if (a === 100 && b >= 64 && b <= 127) return false
    }
    return true
  } catch {
    return false
  }
}

function normalizeQuery(raw) {
  let q = cleanHtmlText(raw)
  q = q.replace(/^[\s"'«»“”‘’([{]+/, '').replace(/[\s"'«»“”‘’)\]}]+$/, '')
  q = q.replace(/^(?:recherche|cherche|rechercher|search)\s*:?\s*/i, '')
  return q.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** Requête demandée par le modèle (<web>…</web>), ou ''. */
export function parseSearchQuery(raw) {
  const m = String(raw || '').match(PAIR_RE)
  if (!m) return ''
  const q = normalizeQuery(m[1])
  return q.length >= 2 ? q : ''
}

/** Enlève les balises de recherche d'un texte (pour ne jamais les lire à voix haute ni les envoyer). */
export function stripSearchTags(raw) {
  const s = String(raw || '')
  if (!s.includes('<')) return s
  return s
    .replace(PAIR_ALL_RE, ' ')
    .replace(STRAY_RE, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Pendant la génération : le modèle est-il en train d'écrire une recherche ?
 * -> { state: 'none' }            : texte normal, on peut parler
 *    { state: 'wait' }            : balise en cours d'écriture, attendre la suite
 *    { state: 'query', query }    : recherche complète, à exécuter
 */
export function scanSearchIntent(raw) {
  const s = String(raw || '')
  const pair = s.match(PAIR_RE)
  if (pair) {
    const query = normalizeQuery(pair[1])
    return query.length >= 2 ? { state: 'query', query } : { state: 'none' }
  }
  const open = s.match(OPEN_RE)
  if (open) {
    const rest = s.slice(open.index + open[0].length)
    if (rest.length <= 200) return { state: 'wait' }
    return { state: 'none' } // trop long pour être une requête : ce n'était pas une recherche
  }
  // Le modèle commence tout juste à écrire « < », « <w », « <we », « <web »
  const start = s.match(/^\s*<\s*([a-z]{0,8})$/i)
  if (start) {
    const word = start[1].toLowerCase()
    if (!word || TAG_NAMES.some((n) => n.startsWith(word))) return { state: 'wait' }
  }
  return { state: 'none' }
}

/** Consigne ajoutée au prompt : quand et comment demander une recherche. */
export function buildSearchRule({ voice = false } = {}) {
  if (voice) {
    return "Recherche Internet : si on te demande une information récente, précise ou vérifiable que tu ne connais pas avec certitude (actualité, météo, score, prix, horaire, sortie, événement, personne peu connue…), ne réponds pas au hasard : écris UNIQUEMENT <web>ta recherche</web>, sans rien autour. Exemple : <web>météo Paris demain</web>. Les résultats te seront donnés et tu répondras ensuite à la voix, en une ou deux phrases. Pour une question de culture générale, un calcul ou une simple conversation, réponds directement, sans balise."
  }
  return "Recherche Internet : tu peux chercher sur Internet en écrivant <web>ta recherche</web> (requête courte et précise, en français, ex : <web>résultat France Espagne 2026</web>). Le bot fait la recherche et te donne les résultats, puis tu réponds. Utilise-la dès qu'on te demande une information récente, précise ou vérifiable que tu ne connais pas avec certitude : actualité, météo, score, prix, horaire, sortie, événement, personne ou lieu peu connu, ou quand on te demande explicitement de chercher sur Internet. N'écris jamais la balise pour une question de culture générale, un calcul, une traduction, une rédaction ou une simple conversation. Quand les résultats arrivent, réponds directement à la personne en t'appuyant dessus, cite la source (nom du site ou lien) si c'est utile, et ne mentionne jamais la balise. Deux recherches au maximum pour une même réponse."
}

/** Résultats -> texte lisible par le modèle (sources numérotées + extraits de pages). */
export function formatSearchResults(found, { maxChars = 3500, links = true } = {}) {
  const query = found?.query || ''
  const results = Array.isArray(found?.results) ? found.results : []
  const lines = [`[Résultats de recherche Internet pour « ${query} » — ${results.length} résultat(s)]`]
  results.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title}${links && r.url ? ` — ${r.url}` : ''}`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
    if (r.extract) lines.push(`   Extrait de la page : ${r.extract}`)
  })
  return cutText(lines.join('\n'), maxChars)
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

async function fetchText(fetchImpl, url, { timeoutMs = 6000, signal, accept = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', maxBytes = 600_000 } = {}) {
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  if (signal) {
    if (signal.aborted) ctl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => ctl.abort(), Math.max(1000, timeoutMs))
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept, 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.6' },
    })
    if (!res?.ok) throw new Error(`HTTP ${res?.status || '?'}`)
    const text = await res.text()
    return { text: String(text || '').slice(0, maxBytes), type: String(res.headers?.get?.('content-type') || ''), url: res.url || url }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

function attr(attrs, name) {
  const m = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return m ? m[1] ?? m[2] ?? m[3] ?? '' : ''
}

/** Lien de redirection DuckDuckGo (« /l/?uddg=… ») -> vraie adresse. */
function ddgUrl(href) {
  let h = decodeEntities(String(href || '').trim())
  if (!h) return ''
  if (h.startsWith('//')) h = `https:${h}`
  try {
    const u = new URL(h, 'https://duckduckgo.com')
    if (/(^|\.)duckduckgo\.com$/i.test(u.hostname) && u.searchParams.get('uddg')) return u.searchParams.get('uddg')
    if (!/^https?:$/.test(u.protocol)) return ''
    if (/(^|\.)duckduckgo\.com$/i.test(u.hostname) && /\/y\.js$/.test(u.pathname)) return '' // publicité
    return u.toString()
  } catch {
    return ''
  }
}

/** Page de résultats HTML de DuckDuckGo. */
export function parseDdgHtml(html) {
  const src = String(html || '')
  const anchors = [...src.matchAll(/<a\b([^>]*class="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi)]
  const out = []
  for (let i = 0; i < anchors.length; i++) {
    const m = anchors[i]
    const url = ddgUrl(attr(m[1], 'href'))
    if (!url) continue
    const from = (m.index || 0) + m[0].length
    const to = i + 1 < anchors.length ? anchors[i + 1].index : Math.min(src.length, from + 4000)
    const chunk = src.slice(from, to)
    const snip = chunk.match(/<(?:a|div|span)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i)
    out.push({ title: cleanHtmlText(m[2]), url, snippet: snip ? cleanHtmlText(snip[1]) : '' })
  }
  return out.filter((r) => r.title)
}

/** Page de résultats « lite » de DuckDuckGo. */
export function parseDdgLite(html) {
  const src = String(html || '')
  const anchors = [...src.matchAll(/<a\b([^>]*class=['"][^'"]*result-link[^'"]*['"][^>]*)>([\s\S]*?)<\/a>/gi)]
  const out = []
  for (let i = 0; i < anchors.length; i++) {
    const m = anchors[i]
    const url = ddgUrl(attr(m[1], 'href'))
    if (!url) continue
    const from = (m.index || 0) + m[0].length
    const to = i + 1 < anchors.length ? anchors[i + 1].index : Math.min(src.length, from + 4000)
    const snip = src.slice(from, to).match(/<td\b[^>]*class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i)
    out.push({ title: cleanHtmlText(m[2]), url, snippet: snip ? cleanHtmlText(snip[1]) : '' })
  }
  return out.filter((r) => r.title)
}

/** Page de résultats Bing (li.b_algo). */
export function parseBing(html) {
  const src = String(html || '')
  const out = []
  for (const block of src.split(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1)) {
    const a = block.match(/<h2\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i)
    if (!a) continue
    const url = decodeEntities(attr(a[1], 'href'))
    if (!/^https?:\/\//i.test(url) || /(^|\.)bing\.com\//i.test(url)) continue
    const p = block.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i) || block.match(/<div\b[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
    out.push({ title: cleanHtmlText(a[2]), url, snippet: p ? cleanHtmlText(p[1]) : '' })
  }
  return out.filter((r) => r.title)
}

async function wikipediaSearch(query, { fetchImpl, timeoutMs, signal, limit, lang = 'fr' }) {
  const api =
    `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&utf8=1&list=search` +
    `&srsearch=${encodeURIComponent(query)}&srlimit=${limit}`
  const { text } = await fetchText(fetchImpl, api, { timeoutMs, signal, accept: 'application/json' })
  const data = JSON.parse(text)
  return (data?.query?.search || [])
    .map((h) => ({
      title: cleanHtmlText(h?.title),
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(h?.title || '').replace(/ /g, '_'))}`,
      snippet: cleanHtmlText(h?.snippet),
    }))
    .filter((r) => r.title && r.url)
}

async function pageExtract(url, { fetchImpl, timeoutMs = 4500, signal, maxChars = 900 } = {}) {
  if (!isSafeHttpUrl(url)) return ''
  const { text, type } = await fetchText(fetchImpl, url, { timeoutMs, signal })
  if (type && !/text\/html|application\/xhtml|text\/plain/i.test(type)) return ''
  const plain = /text\/plain/i.test(type) ? text : htmlToText(text)
  const clean = plain.replace(/\s+\n/g, '\n').trim()
  return clean.length >= 120 ? cutText(clean, maxChars) : ''
}

/**
 * Cherche sur Internet et renvoie { query, provider, results, ms }.
 * results : [{ title, url, snippet, extract? }]
 */
export async function webSearch(query, {
  limit = 5,
  pages = 2,
  timeoutMs = 6000,
  deadlineMs = 14_000,
  signal = null,
  fetchImpl = globalThis.fetch,
  log = null,
} = {}) {
  const q = normalizeQuery(query)
  if (q.length < 2) throw new Error('Recherche trop courte.')
  if (typeof fetchImpl !== 'function') throw new Error('Recherche Internet indisponible.')
  const started = Date.now()
  const providers = [
    ['duckduckgo', (o) => ddgSearch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, o)],
    ['duckduckgo-lite', (o) => ddgLite(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, o)],
    ['bing', (o) => bingSearch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=fr`, o)],
    ['wikipedia', (o) => wikipediaSearch(q, o)],
  ]
  let results = []
  let provider = ''
  let lastErr = null
  for (const [name, run] of providers) {
    if (Date.now() - started > deadlineMs) break
    try {
      const found = await run({ fetchImpl, timeoutMs, signal, limit })
      if (found?.length) {
        results = found
        provider = name
        break
      }
    } catch (err) {
      if (signal?.aborted) throw err
      lastErr = err
    }
  }
  if (!results.length) {
    throw new Error(`Recherche Internet impossible${lastErr ? ` (${lastErr.message})` : ' : aucun résultat'}`)
  }
  results = results
    .filter((r) => isSafeHttpUrl(r.url))
    .slice(0, Math.max(1, Math.min(8, Number(limit) || 5)))
  if (pages > 0 && results.length) {
    const targets = results.slice(0, Math.min(pages, results.length))
    await Promise.all(
      targets.map(async (r) => {
        if (Date.now() - started > deadlineMs) return
        try {
          const extract = await pageExtract(r.url, { fetchImpl, timeoutMs: Math.min(timeoutMs, 4500), signal })
          if (extract) r.extract = extract
        } catch {}
      }),
    )
  }
  const out = { query: q, provider, results, ms: Date.now() - started }
  log?.info?.({ query: q, provider, results: results.length, ms: out.ms }, 'Recherche Internet')
  return out
}

async function ddgSearch(url, opts) {
  const { text } = await fetchText(opts.fetchImpl, url, opts)
  return parseDdgHtml(text)
}

async function ddgLite(url, opts) {
  const { text } = await fetchText(opts.fetchImpl, url, opts)
  return parseDdgLite(text)
}

async function bingSearch(url, opts) {
  const { text } = await fetchText(opts.fetchImpl, url, opts)
  return parseBing(text)
}
