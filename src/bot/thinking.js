/**
 * Raisonnement en direct : un message WhatsApp « 💭 Réflexion… » est MODIFIÉ en temps réel pendant que l'IA réfléchit,
 * puis SUPPRIMÉ (pour tout le monde) dès que la réponse est envoyée.
 * Réglage « liveThinking » (activé par défaut) : .pensee on/off ou menu.
 */
const HEADER = '💭 *Réflexion en cours…*'
const STATUS_HEADER = '⏳ *Traitement en cours…*'
const MAX_CHARS = 1200 // on garde la fin du raisonnement : c'est la partie qui évolue
const EDIT_EVERY_MS = 2500 // WhatsApp n'aime pas les modifications trop rapprochées
const MAX_EDIT_FAILS = 3

/** Texte affiché : en-tête, état éventuel, puis la fin du raisonnement en citation WhatsApp. */
export function formatThinking(reasoning, status = '', max = MAX_CHARS) {
  let body = String(reasoning || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  if (body.length > max) {
    body = body.slice(-max)
    const cut = body.search(/\s/)
    body = `…${cut > -1 && cut < 40 ? body.slice(cut + 1) : body}`
  }
  const lines = [!body && status ? STATUS_HEADER : HEADER]
  if (status) lines.push(`_${status}_`)
  if (body) lines.push('', ...body.split('\n').map((l) => `> ${l}`))
  return lines.join('\n')
}

export class LiveThinking {
  constructor({ wa, chat, log, quoted, editEveryMs = EDIT_EVERY_MS } = {}) {
    this.wa = wa
    this.chat = chat
    this.log = log
    this.quoted = quoted
    this.editEveryMs = editEveryMs
    this.reasoning = ''
    this.status = ''
    this.key = null
    this.shown = ''
    this.lastEdit = 0
    this.fails = 0
    this.closed = false
    this.timer = null
    this.work = Promise.resolve() // une seule opération WhatsApp à la fois (envoi, modifications, suppression)
  }

  /** Raisonnement complet jusqu'ici (appelé à chaque morceau reçu). */
  update(reasoning) {
    if (this.closed) return
    this.reasoning = String(reasoning || '')
    this.#schedule()
  }

  /** Ligne d'état (« Analyse de la vidéo… », « Génération… »). */
  setStatus(status) {
    if (this.closed) return
    this.status = String(status || '')
    this.#schedule()
  }

  #render() {
    return formatThinking(this.reasoning, this.status)
  }

  #schedule() {
    if (this.closed || this.timer) return
    const wait = this.key ? Math.max(0, this.lastEdit + this.editEveryMs - Date.now()) : 0
    this.timer = setTimeout(() => {
      this.timer = null
      this.work = this.work.then(() => this.#flush()).catch(() => {})
    }, wait)
    this.timer.unref?.()
  }

  async #flush() {
    if (this.closed || this.fails >= MAX_EDIT_FAILS) return
    const text = this.#render()
    if (text === this.shown) return
    try {
      if (!this.key) {
        const sent = await this.wa.send(this.chat, { text }, this.quoted ? { quoted: this.quoted } : {})
        this.key = sent?.key || null
      } else {
        await this.wa.send(this.chat, { text, edit: this.key })
      }
      this.shown = text
      this.lastEdit = Date.now()
      this.fails = 0
    } catch (err) {
      this.fails++
      this.log?.debug?.({ err: err?.message }, 'Raisonnement en direct : modification impossible')
    }
    // du nouveau texte est arrivé pendant l'envoi
    if (!this.closed && this.#render() !== this.shown && this.fails < MAX_EDIT_FAILS) this.#schedule()
  }

  /** Arrête les modifications et supprime le message (pour tout le monde). Sans effet s'il n'a jamais été envoyé. */
  async finish() {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = null
    await this.work.catch(() => {})
    if (!this.key) return
    const key = this.key
    this.key = null
    try {
      await this.wa.deleteForEveryone(this.chat, key)
    } catch (err) {
      this.log?.debug?.({ err: err?.message }, 'Raisonnement en direct : suppression impossible')
    }
  }
}
