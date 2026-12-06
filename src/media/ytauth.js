import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ROOT_DIR } from './tools.js'

/**
 * Coffre de cookies YouTube (.song / .video).
 *
 * Pourquoi : YouTube « renouvelle » (fait tourner) les cookies d'un compte à chaque utilisation.
 * Un cookies.txt copié dans un secret devient donc périmé au bout de quelques téléchargements,
 * et chaque redémarrage du bot repartait de la vieille version.
 *
 * Ici :
 *  - yt-dlp travaille sur une COPIE du fichier ; à la fin, la version renouvelée est sauvegardée
 *    (MongoDB / fichier) et réutilisée au prochain téléchargement et au prochain démarrage ;
 *  - un nouveau fichier peut être envoyé directement dans WhatsApp (.ytcookies), sans toucher à GitHub ;
 *  - quand YouTube invalide quand même la session, le bot le détecte, arrête de l'utiliser
 *    et prévient le propriétaire (une fois par jour au maximum).
 */

export const KV_KEY = 'yt:auth'
const ALERT_EVERY = 24 * 60 * 60_000
/** Cookies qui prouvent qu'on est connecté à un compte Google. */
const LOGIN_COOKIES = ['__Secure-1PSID', '__Secure-3PSID', 'SID', 'SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID', 'LOGIN_INFO']
const GOOGLE_DOMAIN = /(^|\.)(youtube\.com|google\.com)$/i

export const COOKIES_INVALID_RE = /cookies are no longer valid|have likely been rotated/i

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16)

// ─────────────────────────────── Format cookies.txt ───────────────────────────────

/** Cookies YouTube : texte Netscape brut ou encodé en base64 (pratique pour une variable d'environnement). */
export function decodeCookies(value) {
  let s = String(value || '').trim()
  if (!s) return null
  const looksLikeCookies = (x) => /\t|# ?Netscape|# ?HTTP Cookie File|youtube\.com/i.test(x)
  if (!looksLikeCookies(s)) {
    try {
      const decoded = Buffer.from(s.replace(/\s+/g, ''), 'base64').toString('utf8')
      if (looksLikeCookies(decoded)) s = decoded
    } catch {}
  }
  if (!s.includes('\n')) s = s.replace(/\\n/g, '\n').replace(/\\t/g, '\t')
  return looksLikeCookies(s) ? normalizeCookies(s) : null
}

/** Répare un fichier cookies.txt (tabulations remplacées par des espaces, en-tête manquant…). */
export function normalizeCookies(text) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const l = line.trim()
      if (!l || (l.startsWith('#') && !l.startsWith('#HttpOnly_')) || l.includes('\t')) return l
      const parts = l.split(/\s+/)
      return parts.length >= 7 ? [...parts.slice(0, 6), parts.slice(6).join(' ')].join('\t') : l
    })
  let out = lines.join('\n').trim()
  if (!/^# (Netscape )?HTTP Cookie File/im.test(out)) out = `# Netscape HTTP Cookie File\n${out}`
  return `${out}\n`
}

/** Lit un cookies.txt → liste de cookies { domain, name, value, expires (s, 0 = session) }. */
export function parseCookies(text) {
  const out = []
  for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    let line = raw.trim()
    if (!line) continue
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length)
    else if (line.startsWith('#')) continue
    const p = line.split('\t')
    if (p.length < 7) continue
    out.push({ domain: p[0].trim(), name: p[5], value: p.slice(6).join('\t'), expires: Number(p[4]) || 0 })
  }
  return out
}

const isGoogle = (c) => GOOGLE_DOMAIN.test(c.domain.replace(/^\./, ''))

/** Les cookies de connexion Google/YouTube encore valables (ceux d'un compte connecté). */
export function loginCookies(cookies, nowSec = Date.now() / 1000) {
  return cookies.filter((c) => isGoogle(c) && LOGIN_COOKIES.includes(c.name) && c.value && (!c.expires || c.expires > nowSec))
}

/** Analyse un cookies.txt : refuse ce qui n'est pas un compte connecté, sinon renvoie un résumé. */
export function inspectCookies(text, nowSec = Date.now() / 1000) {
  const cookies = parseCookies(text)
  if (!cookies.length) return { ok: false, error: 'Je ne trouve aucun cookie dans ce texte. Il faut un fichier cookies.txt (format Netscape).' }
  const yt = cookies.filter(isGoogle)
  if (!yt.length) return { ok: false, error: "Aucun cookie youtube.com / google.com : tu as exporté les cookies d'un autre site ?" }
  const login = loginCookies(yt, nowSec)
  if (!login.length) {
    return {
      ok: false,
      error: "Ces cookies ne contiennent pas de connexion à un compte (ou ils sont expirés). Connecte-toi à YouTube dans une fenêtre privée avant d'exporter.",
    }
  }
  const dated = login.filter((c) => c.expires).map((c) => c.expires)
  return { ok: true, count: yt.length, loginCount: login.length, expiresAt: dated.length ? Math.min(...dated) * 1000 : null }
}

// ─────────────────────────────── Coffre ───────────────────────────────

export class YtAuth {
  /**
   * @param kv     stockage du bot (get/set/del/flush) — facultatif (sans stockage : tout reste en mémoire)
   * @param seeds  { cookies, cookiesFile } venant des variables d'environnement
   * @param dir    dossier temporaire pour les copies de travail
   */
  constructor({ kv, log, seeds = {}, dir, now = () => Date.now() } = {}) {
    this.kv = kv || null
    this.log = log || { info() {}, warn() {}, error() {}, debug() {} }
    this.seeds = seeds
    this.dir = dir
    this.now = now
    this.rec = null // { cookies, seedHash, source, updatedAt, state: 'ok'|'invalid', invalidAt, notifiedAt, checkedAt }
    this.loaded = null
    this.onAlert = null // async (texte) => void
    this.renewed = 0 // nombre de fois où YouTube a renouvelé les cookies (et où on a gardé la nouvelle version)
  }

  load() {
    if (!this.loaded) this.loaded = this.#load()
    return this.loaded
  }

  async #readSeed() {
    for (const file of [this.seeds.cookiesFile, '/etc/secrets/cookies.txt', path.join(ROOT_DIR, 'cookies.txt')]) {
      if (!file) continue
      try {
        const content = await fsp.readFile(file, 'utf8')
        if (content.trim()) return normalizeCookies(content)
      } catch {}
    }
    if (this.seeds.cookies) {
      const decoded = decodeCookies(this.seeds.cookies)
      if (decoded) return decoded
      this.log.warn('YT_COOKIES ne ressemble pas à un fichier cookies.txt : ignoré')
    }
    return null
  }

  async #load() {
    const seed = await this.#readSeed()
    const seedHash = seed ? sha(seed) : ''
    let rec = this.kv?.get(KV_KEY) || null
    if (rec && typeof rec.cookies !== 'string') rec = null
    if (seed && (!rec || (rec.seedHash || '') !== seedHash)) {
      // Nouveau secret / nouveau fichier : il remplace la version sauvegardée.
      rec = { cookies: seed, seedHash, source: 'env', updatedAt: this.now(), state: 'ok' }
      this.#save(rec)
    }
    this.rec = rec
    return rec
  }

  #save(rec) {
    this.rec = rec
    try {
      this.kv?.set(KV_KEY, rec)
    } catch (err) {
      this.log.warn({ err: err?.message }, 'Cookies YouTube non sauvegardés')
    }
  }

  async #flush() {
    try {
      await this.kv?.flush?.()
    } catch {}
  }

  // ── état ──

  get state() {
    if (!this.rec || this.rec.source === 'cleared') return 'none'
    return this.rec.state === 'invalid' ? 'invalid' : 'ok'
  }

  get usable() {
    return this.state === 'ok'
  }

  describe() {
    const rec = this.rec
    if (!rec) return { state: 'none' }
    const info = inspectCookies(rec.cookies)
    return {
      state: this.state,
      source: rec.source,
      updatedAt: rec.updatedAt,
      invalidAt: rec.invalidAt || null,
      checkedAt: rec.checkedAt || null,
      expiresAt: info.ok ? info.expiresAt : null,
      persistent: this.kv?.kind === 'mongodb',
    }
  }

  // ── import manuel (.ytcookies) ──

  /** Enregistre un nouveau cookies.txt (texte brut ou base64). Lève une erreur lisible s'il est inutilisable. */
  async setCookies(input, source = 'whatsapp') {
    await this.load()
    const text = decodeCookies(input) || (parseCookies(input).length ? normalizeCookies(input) : null)
    if (!text) throw new Error("Ce n'est pas un fichier cookies.txt (format Netscape).")
    const info = inspectCookies(text, this.now() / 1000)
    if (!info.ok) throw new Error(info.error)
    const seed = await this.#readSeed()
    // seedHash = le secret actuel : tant qu'il ne change pas, il ne remplacera PAS ce fichier plus récent.
    this.#save({ cookies: text, seedHash: seed ? sha(seed) : '', source, updatedAt: this.now(), state: 'ok' })
    await this.#flush()
    return info
  }

  async clear() {
    await this.load()
    const seed = await this.#readSeed()
    this.rec = null
    // On garde une trace vide du secret actuel pour qu'il ne revienne pas tout seul au prochain démarrage.
    if (seed) this.kv?.set(KV_KEY, { cookies: '', seedHash: sha(seed), source: 'cleared', updatedAt: this.now(), state: 'invalid' })
    else this.kv?.del(KV_KEY)
    await this.#flush()
  }

  // ── utilisation par yt-dlp ──

  /** Copie de travail du fichier de cookies (yt-dlp la réécrit). null si aucun cookie utilisable. */
  async acquire() {
    await this.load()
    if (!this.usable || !this.rec.cookies) return null
    await fsp.mkdir(this.dir, { recursive: true })
    const file = path.join(this.dir, `cookies-${process.pid}-${crypto.randomBytes(4).toString('hex')}.txt`)
    const original = this.rec.cookies
    await fsp.writeFile(file, original, { mode: 0o600 })
    return { file, original, dispose: () => fsp.rm(file, { force: true }).catch(() => {}) }
  }

  /**
   * À appeler après un yt-dlp lancé avec cette copie : garde la version renouvelée par YouTube,
   * ou constate que la session est morte.
   */
  async settle(lease, output = '') {
    if (!lease || !this.rec) return
    if (COOKIES_INVALID_RE.test(output)) return this.#markInvalid('YouTube a renouvelé la session')
    let text = null
    try {
      text = await fsp.readFile(lease.file, 'utf8')
    } catch {}
    if (!text) return
    const nowSec = this.now() / 1000
    if (!inspectCookies(text, nowSec).ok) {
      // Plus aucun cookie de connexion dans le fichier : YouTube a fermé la session.
      if (inspectCookies(lease.original, nowSec).ok) return this.#markInvalid('la session a été fermée')
      return
    }
    const next = normalizeCookies(text)
    // Si le fichier a été remplacé entre-temps (.ytcookies), on ne l'écrase pas.
    if (next !== this.rec.cookies && this.rec.cookies === lease.original) {
      this.renewed++
      this.#save({ ...this.rec, cookies: next, updatedAt: this.now() })
    }
  }

  async #markInvalid(reason) {
    if (!this.rec || this.rec.state === 'invalid') return
    this.log.warn({ reason }, 'Cookies YouTube invalides')
    this.#save({ ...this.rec, state: 'invalid', invalidAt: this.now() })
    await this.alert(
      [
        '🔐 *Cookies YouTube expirés*',
        `${reason} : YouTube a fermé la session. Le bot continue sans cookies, mais certaines vidéos peuvent être refusées.`,
        '',
        '👉 Exporte de nouveaux cookies depuis une *fenêtre privée* (détails : *.ytcookies*), puis envoie le fichier ici avec la légende *.ytcookies*. Rien d\'autre à faire (pas besoin de GitHub).',
      ].join('\n'),
    )
  }

  /** Prévient le propriétaire (au plus une fois par jour). */
  async alert(text) {
    if (!this.onAlert || !this.rec) return
    if (this.rec.notifiedAt && this.now() - this.rec.notifiedAt < ALERT_EVERY) return
    this.#save({ ...this.rec, notifiedAt: this.now() })
    try {
      await this.onAlert(text)
    } catch (err) {
      this.log.warn({ err: err?.message }, 'Alerte cookies YouTube non envoyée')
    }
  }

  /** Mémorise le résultat d'un test de validité. */
  noteChecked(ok) {
    if (!this.rec) return
    this.#save({ ...this.rec, checkedAt: this.now(), ...(ok ? { notifiedAt: undefined } : {}) })
  }
}
