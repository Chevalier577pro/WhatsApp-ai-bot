/**
 * Dates et heures en français pour la programmation de messages (aucune dépendance).
 * Tout est calculé dans le fuseau du bot (TIME_ZONE) : « demain 16h » = 16h chez toi.
 */

const DAYS = { dimanche: 0, lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5, samedi: 6 }
const MONTHS = {
  janvier: 1, janv: 1, fevrier: 2, fevr: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, juil: 7,
  aout: 8, septembre: 9, sept: 9, octobre: 10, oct: 10, novembre: 11, nov: 11, decembre: 12, dec: 12,
}
const WEEKDAY_SHORT = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

const fmtCache = new Map()
function formatter(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
      }),
    )
  }
  return fmtCache.get(tz)
}

/** Éléments de date (heure locale) d'un instant. */
export function tzParts(ms, tz = 'Europe/Paris') {
  const p = {}
  for (const { type, value } of formatter(tz).formatToParts(new Date(ms))) p[type] = value
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, s: +p.second, wd: WEEKDAY_SHORT[p.weekday] }
}

function offsetAt(ms, tz) {
  const p = tzParts(ms, tz)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000
}

/** Heure locale (année, mois, jour, heure, minute) -> instant UTC en ms (ou null si la date n'existe pas). */
export function zonedToUtc(y, m, d, h, min, tz = 'Europe/Paris') {
  const guess = Date.UTC(y, m - 1, d, h, min)
  let t = guess - offsetAt(guess, tz)
  t = guess - offsetAt(t, tz)
  const back = tzParts(t, tz)
  return back.d === d && back.m === m ? t : null
}

const addDays = ({ y, m, d }, n) => {
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

const UNIT_MS = [
  [/^(s|sec|secs|seconde|secondes)$/, 1000],
  [/^(m|mn|min|mins|minute|minutes)$/, 60_000],
  [/^(h|heure|heures)$/, 3_600_000],
  [/^(j|jour|jours)$/, 86_400_000],
  [/^(sem|semaine|semaines)$/, 7 * 86_400_000],
]

/** « 30 », « 30 min », « 1h », « 1h30 », « une heure », « demi-heure » -> minutes (ou null). */
export function parseDurationMinutes(input) {
  const s = norm(input).replace(/^(pendant|pour|durant|dans)\s+/, '')
  if (!s) return null
  if (/^(une |1 )?demi[- ]?heure$/.test(s)) return 30
  if (/^(une|1) heure et demie?$/.test(s)) return 90
  let m = s.match(/^(\d+)\s*h(?:eures?)?\s*(\d{1,2})?\s*(?:min(?:utes?)?)?$/)
  if (m) return Number(m[1]) * 60 + Number(m[2] || 0)
  m = s.match(/^(\d+(?:[.,]\d+)?|une?)\s*(min(?:ute)?s?|mn|m|heures?|h)?$/)
  if (m) {
    const n = /^une?$/.test(m[1]) ? 1 : Number(m[1].replace(',', '.'))
    const unit = m[2] || 'min'
    return Math.round(/^h/.test(unit) ? n * 60 : n)
  }
  return null
}

/** Durée relative (« dans 2h », « dans 1h30 », « dans 3 jours »…) -> millisecondes, ou null. */
function parseRelative(s) {
  const m = s.match(/\b(?:dans|in)\s+(.+)$/)
  if (!m) return null
  const rest = m[1]
  if (/\bdemi[- ]?heure\b/.test(rest)) return 30 * 60_000
  const hm = rest.match(/^(\d+)\s*h(?:eures?)?\s*(?:et\s*)?(\d{1,2})\s*(?:min(?:utes?)?)?\b/)
  if (hm) return (Number(hm[1]) * 60 + Number(hm[2])) * 60_000
  const words = { un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5 }
  let total = 0
  let found = false
  for (const u of rest.matchAll(/(\d+(?:[.,]\d+)?|une?|deux|trois|quatre|cinq)\s*([a-z]+)/g)) {
    const n = words[u[1]] ?? Number(u[1].replace(',', '.'))
    const unit = UNIT_MS.find(([re]) => re.test(u[2]))
    if (!unit || !Number.isFinite(n)) continue
    total += n * unit[1]
    found = true
  }
  if (/\bet demie?\b/.test(rest) && found) total += total >= 3_600_000 ? 1_800_000 : 30_000
  return found ? total : null
}

export const MAX_HORIZON_MS = 366 * 86_400_000

/**
 * Comprend une date/heure en français ou au format « AAAA-MM-JJ HH:mm ».
 * -> { at } (ms) ou { error: 'format' | 'past' | 'far' | 'date' }
 */
export function parseWhen(input, { now = Date.now(), tz = 'Europe/Paris' } = {}) {
  let s = norm(input)
  if (!s) return { error: 'format' }
  const today = tzParts(now, tz)
  const check = (at) => {
    if (at === null) return { error: 'date' }
    if (at <= now + 5_000) return { error: 'past' }
    if (at - now > MAX_HORIZON_MS) return { error: 'far' }
    return { at }
  }

  // « 2026-12-25 10:00 » (format donné par l'IA)
  const iso = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t]+(\d{1,2})(?::|h)(\d{2})?)?/)
  if (iso) return check(zonedToUtc(+iso[1], +iso[2], +iso[3], +(iso[4] ?? 9), +(iso[5] ?? 0), tz))

  const rel = parseRelative(s)
  if (rel !== null) return check(now + rel)

  // date explicite : 25/12, 25/12/2026, 25 décembre, le 3 mai 2027
  let date = null
  const slash = s.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/)
  const named = s.match(/\b(?:le\s+)?(\d{1,2})(?:er)?\s+(janvier|janv|fevrier|fevr|mars|avril|mai|juin|juillet|juil|aout|septembre|sept|octobre|oct|novembre|nov|decembre|dec)\b(?:\s+(\d{4}))?/)
  const found = slash || named
  if (found) {
    const yy = found[3] || ''
    const Y = yy ? (yy.length === 2 ? 2000 + +yy : +yy) : null
    date = { y: Y ?? today.y, m: slash ? +slash[2] : MONTHS[named[2]], d: +found[1], fixedYear: Y !== null }
    s = s.replace(found[0], ' ')
  }

  // moment de la journée
  let hour = null
  let minute = 0
  const hm = s.match(/\b(\d{1,2})\s*(?:h|:)\s*(\d{2})?\b/)
  if (hm && +hm[1] < 24 && (hm[2] === undefined || +hm[2] < 60)) {
    hour = +hm[1]
    minute = hm[2] ? +hm[2] : 0
    if (/\b(pm|du soir|de l'apres-midi|de l'apres midi)\b/.test(s) && hour < 12) hour += 12
  } else if (/\bmidi\b/.test(s)) hour = 12
  else if (/\bminuit\b/.test(s)) hour = 0
  else if (/\bce soir\b|\ble soir\b/.test(s)) hour = 20
  else if (/\bapres[- ]?midi\b/.test(s)) hour = 15
  else if (/\bmatin\b/.test(s)) hour = 9
  const hasTime = hour !== null

  // jour
  let day = null
  let step = null
  if (/\bapres[- ]?demain\b/.test(s)) step = 2
  else if (/\bdemain\b/.test(s)) step = 1
  else if (/\b(aujourd'?hui|ajd|ce soir|cet apres[- ]?midi|ce matin|ce midi)\b/.test(s)) step = 0
  if (step !== null) day = addDays(today, step)
  const wdName = Object.keys(DAYS).find((n) => new RegExp(`\\b${n}s?\\b`).test(s))
  if (!day && wdName) {
    let diff = (DAYS[wdName] - today.wd + 7) % 7
    const next = /\bprochain\b/.test(s)
    const nowMin = today.h * 60 + today.min
    if (diff === 0 && (next || !hasTime || hour * 60 + minute <= nowMin)) diff = 7
    day = addDays(today, diff)
  }

  if (date) {
    let at = zonedToUtc(date.y, date.m, date.d, hour ?? 9, minute, tz)
    if (at !== null && at <= now && !date.fixedYear) at = zonedToUtc(date.y + 1, date.m, date.d, hour ?? 9, minute, tz)
    return check(at)
  }
  if (day) return check(zonedToUtc(day.y, day.m, day.d, hour ?? 9, minute, tz))
  if (hasTime) {
    let at = zonedToUtc(today.y, today.m, today.d, hour, minute, tz)
    if (at !== null && at <= now + 5_000) {
      const t = addDays(today, 1)
      at = zonedToUtc(t.y, t.m, t.d, hour, minute, tz)
    }
    return check(at)
  }
  return { error: 'format' }
}

const FORMATS = new Map()
function intl(tz, withYear) {
  const key = `${tz}|${withYear}`
  if (!FORMATS.has(key)) {
    FORMATS.set(key, new Intl.DateTimeFormat('fr-FR', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', ...(withYear ? { year: 'numeric' } : {}) }))
  }
  return FORMATS.get(key)
}

/** « mercredi 13 mai à 16:00 » (avec l'année si ce n'est pas l'année en cours). */
export function formatWhen(ms, tz = 'Europe/Paris', now = Date.now()) {
  const p = tzParts(ms, tz)
  const withYear = p.y !== tzParts(now, tz).y
  const hh = String(p.h).padStart(2, '0')
  const mm = String(p.min).padStart(2, '0')
  return `${intl(tz, withYear).format(new Date(ms))} à ${hh}:${mm}`
}

/** « 2026-05-13 16:00 » en heure locale (utilisé dans les consignes de l'IA). */
export function formatLocalIso(ms, tz = 'Europe/Paris') {
  const p = tzParts(ms, tz)
  const z = (n) => String(n).padStart(2, '0')
  return `${p.y}-${z(p.m)}-${z(p.d)} ${z(p.h)}:${z(p.min)}`
}

export const WHEN_HELP = 'Exemples : *16h30* • *demain 9h* • *dans 2h* • *vendredi 18h* • *25/12 à 10h* • *2026-12-25 10:00*'

const quietTime = (m) => {
  const h = Math.floor(m / 60)
  const min = m % 60
  return `${h}h${min ? String(min).padStart(2, '0') : ''}`
}

/**
 * Comprend une plage horaire silencieuse : « 22h-8h », « 22h30-7h », « 23:00 à 6:30 », « minuit-8h ».
 * -> { start, end, label } (minutes depuis minuit ; end peut valoir 1440 = minuit) ou null.
 */
export function parseQuietRange(input) {
  const raw = norm(input)
    .replace(/^(?:de|depuis)\s+/, '')
    .replace(/^entre\s+/, '')
    .replace(/\bminuit\b/g, '0h')
    .replace(/\bmidi\b/g, '12h')
    .replace(/\s+et\s+/, '-')
    .replace(/\s+(?:a|au|jusqu'a|jusque)\s+/g, '-')
    .trim()
  const m = raw.match(/^(\d{1,2})(?:\s*(?:h|:)\s*(\d{2})?)?\s*(?:-|–|—)\s*(\d{1,2})(?:\s*(?:h|:)\s*(\d{2})?)?$/)
  if (!m) return null
  const toMin = (h, min, isEnd) => {
    const hh = Number(h)
    const mm = min === undefined ? 0 : Number(min)
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || mm < 0 || mm > 59) return null
    if (hh === 24 && mm === 0 && isEnd) return 1440
    if (hh < 0 || hh > 23) return null
    return hh * 60 + mm
  }
  const start = toMin(m[1], m[2], false)
  const end = toMin(m[3], m[4], true)
  if (start === null || end === null || start === end) return null
  return { start, end, label: `${quietTime(start)}-${quietTime(end)}` }
}

/** La plage silencieuse est-elle active maintenant ? (heure locale du fuseau) */
export function isQuietNow(range, { timeZone = 'Europe/Paris', now = Date.now() } = {}) {
  const parsed = typeof range === 'string' ? parseQuietRange(range) : range
  if (!parsed) return false
  const p = tzParts(now, timeZone)
  const cur = p.h * 60 + p.min
  const { start, end } = parsed
  if (start === end) return false
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}
