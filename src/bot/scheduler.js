import { formatWhen } from '../utils/when.js'

const TICK_MS = 10_000
const GRACE_MS = 6 * 3_600_000 // un envoi manqué (bot arrêté) est encore envoyé s'il a moins de 6 h de retard
const MAX_JOBS = 300
const GUEST_MAX = 10 // programmations en attente par discussion pour les contacts

export const JOB_ICON = { text: '💬', ai: '🤖', cmd: '⚙️', call: '📞' }

const newId = (list) => {
  const used = new Set(list.map((j) => j.id))
  for (;;) {
    const id = Math.random().toString(36).slice(2, 6)
    if (!used.has(id)) return id
  }
}

/**
 * Messages, demandes à l'IA, commandes et appels programmés (stockés dans le KVStore sous « jobs »).
 * job = { id, type: 'text' | 'ai' | 'cmd' | 'call', chat (destinataire / contact à appeler), body, at (ms), perm: 'owner' | 'guest',
 *         origin (discussion qui l'a demandé), by, name, createdAt }
 */
export class Scheduler {
  constructor({ bot, kv, log, timeZone }) {
    this.bot = bot
    this.kv = kv
    this.log = log
    this.timeZone = timeZone || 'Europe/Paris'
    this.timer = null
    this.running = false
  }

  all() {
    return this.kv.get('jobs', [])
  }

  #save(list) {
    this.kv.set('jobs', list.length ? list : null)
  }

  add({ type = 'text', chat, body, at, perm = 'owner', origin, by = '', name = '' }) {
    const text = String(body || '').trim()
    if (!chat) throw new Error('destinataire manquant')
    if (!text) throw new Error('le contenu est vide')
    if (!Number.isFinite(at)) throw new Error('date invalide')
    const list = this.all()
    if (list.length >= MAX_JOBS) throw new Error('trop de programmations en attente')
    if (perm === 'guest' && list.filter((j) => j.perm === 'guest' && j.origin === (origin || chat)).length >= GUEST_MAX) {
      throw new Error(`maximum ${GUEST_MAX} programmations en attente ici (annule-en une avec ${this.bot.prefix}unprogram)`)
    }
    const job = { id: newId(list), type, chat, body: text, at, perm, origin: origin || chat, by, name, createdAt: Date.now() }
    this.#save([...list, job].sort((a, b) => a.at - b.at))
    return job
  }

  /** Programmations en attente (celles d'une discussion seulement si origin est donné). */
  list({ origin } = {}) {
    return this.all().filter((j) => !origin || j.origin === origin)
  }

  cancel(id, { origin } = {}) {
    const wanted = String(id || '').trim().replace(/^#|^n°/i, '').toLowerCase()
    const list = this.all()
    const job = list.find((j) => j.id === wanted && (!origin || j.origin === origin))
    if (!job) return null
    this.#save(list.filter((j) => j.id !== job.id))
    return job
  }

  cancelAll({ origin } = {}) {
    const list = this.all()
    const keep = list.filter((j) => origin && j.origin !== origin)
    this.#save(keep)
    return list.length - keep.length
  }

  describe(job) {
    const body = job.body.length > 60 ? `${job.body.slice(0, 59)}…` : job.body
    return `*${job.id}* — ${formatWhen(job.at, this.timeZone)}\n   ${JOB_ICON[job.type] || '💬'} « ${body.replace(/\n/g, ' ')} » → ${job.name || this.bot.label(job.chat)}`
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => this.tick().catch((err) => this.log.error({ err: err?.message }, 'Erreur du planificateur')), TICK_MS)
    this.timer.unref?.()
  }

  stop() {
    clearInterval(this.timer)
    this.timer = null
  }

  /** Envoie tout ce qui est dû (appelé toutes les 10 s, et utilisable directement dans les tests). */
  async tick(now = Date.now()) {
    if (this.running || !this.bot.wa.connected) return
    const due = this.all().filter((j) => j.at <= now)
    if (!due.length) return
    this.running = true
    try {
      const ids = new Set(due.map((j) => j.id))
      this.#save(this.all().filter((j) => !ids.has(j.id))) // retirés AVANT l'envoi : jamais envoyés deux fois
      for (const job of due) await this.#run(job, now)
    } finally {
      this.running = false
    }
  }

  async #run(job, now) {
    try {
      if (now - job.at > GRACE_MS) {
        await this.bot.notifyOwner(`⚠️ *Programmation manquée* (n°${job.id}) : le bot était arrêté à l'heure prévue (${formatWhen(job.at, this.timeZone)}).\n${JOB_ICON[job.type]} « ${job.body.slice(0, 200)} » → ${job.name || this.bot.label(job.chat)}`)
        return
      }
      this.log.info({ id: job.id, type: job.type }, 'Programmation exécutée')
      await this.bot.agent.runJob(job)
    } catch (err) {
      this.log.warn({ id: job.id, err: err?.message }, 'Programmation en échec')
      await this.bot.notifyOwner(`⚠️ *Programmation n°${job.id} non exécutée* (${job.name || this.bot.label(job.chat)}) : ${err?.message || err}`)
    }
  }
}
