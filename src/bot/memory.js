/**
 * Mémoire des conversations (persistée dans le KVStore sous "mem:<discussion>").
 * rôles : 'them' = l'interlocuteur | 'me' = toi (message tapé à la main) | 'bot' = réponse de l'IA
 * m (réponses 'bot' uniquement) : mode utilisé ('ai', 'meai' ou 'aai')
 */
import { fileForMemory } from '../ai/files.js'

const MAX_TEXT = 20_000 // un message normal (même très long : prompt collé, code…)
const MAX_ATTACHMENT = 70_000 // contenu d'un fichier lu (PDF, document…)
// Une discussion = une seule entrée du stockage (MongoDB limite un document à 16 Mo) : on borne sa taille totale.
const MAX_TOTAL_CHARS = 900_000

export class Memory {
  constructor(kv, getLimit = () => 20) {
    this.kv = kv
    this.getLimit = getLimit
  }

  #key(chat) {
    return `mem:${chat}`
  }

  #limit() {
    return Math.max(2, Math.min(500, Number(this.getLimit()) || 500))
  }

  /** Retire les plus anciens messages si la discussion devient trop lourde. */
  #fit(list) {
    const size = (e) => (e.t?.length || 0) + (e.f || []).reduce((n, f) => n + (f.c?.length || 0), 0) + 40
    let total = list.reduce((n, e) => n + size(e), 0)
    let start = 0
    while (total > MAX_TOTAL_CHARS && start < list.length - 1) total -= size(list[start++])
    return start ? list.slice(start) : list
  }

  get(chat) {
    return this.kv.get(this.#key(chat), [])
  }

  add(chat, entry) {
    this.addAfter(chat, entry, null)
  }

  /**
   * Ajoute une entrée juste après le dernier message daté de afterTs (ou à la fin).
   * Sert à ranger la réponse de l'IA avant les messages arrivés pendant qu'elle réfléchissait.
   */
  addAfter(chat, entry, afterTs) {
    if (!chat || (!entry?.text && !entry?.files?.length)) return
    const list = [...this.get(chat)]
    let index = list.length
    if (afterTs) {
      const next = list.findIndex((e) => e.ts > afterTs)
      if (next !== -1) index = next
    }
    const ts = index < list.length ? afterTs + 1 : Date.now()
    const item = { r: entry.r, t: String(entry.text || '').slice(0, MAX_TEXT), ts }
    if (entry.name) item.n = String(entry.name).slice(0, 60)
    if (entry.mode) item.m = String(entry.mode)
    if (entry.image) item.i = String(entry.image) // image pas encore regardée par l'IA (id du message)
    if (entry.voice) item.v = String(entry.voice) // note vocale pas encore transcrite (réf du média)
    if (entry.files?.length) item.f = entry.files.slice(0, 5).map(fileForMemory) // fichiers envoyés par l'IA
    list.splice(index, 0, item)
    this.kv.set(this.#key(chat), this.#fit(list.slice(-this.#limit())))
  }

  /** Remplace « [image] » par sa description une fois l'image regardée. */
  setImageText(chat, imageId, text) {
    const list = this.get(chat)
    const index = list.findIndex((e) => e.i === imageId)
    if (index === -1) return
    const item = { ...list[index], t: String(text).slice(0, MAX_ATTACHMENT) }
    delete item.i
    this.kv.set(this.#key(chat), this.#fit([...list.slice(0, index), item, ...list.slice(index + 1)]))
  }

  /** Remplace « [note vocale réf:…] » par sa transcription une fois la note vocale écoutée. */
  setVoiceText(chat, ref, text) {
    const list = this.get(chat)
    const index = list.findIndex((e) => e.v === ref)
    if (index === -1) return
    const item = { ...list[index], t: String(text).slice(0, MAX_ATTACHMENT) }
    delete item.v
    this.kv.set(this.#key(chat), this.#fit([...list.slice(0, index), item, ...list.slice(index + 1)]))
  }

  last(chat) {
    const list = this.get(chat)
    return list[list.length - 1]
  }

  clear(chat) {
    this.kv.del(this.#key(chat))
  }

  clearAll() {
    this.kv.deletePrefix('mem:')
  }

  count() {
    return this.kv.keys('mem:').length
  }
}
