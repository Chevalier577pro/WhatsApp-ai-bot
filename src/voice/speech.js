/**
 * File de parole : transforme le texte de l'IA en phrases, synthétise chaque phrase (Piper)
 * et la joue dès qu'elle est prête, sans attendre la suite. On peut couper la parole à tout moment.
 * La phrase suivante est synthétisée pendant que la phrase en cours est lue (moins de blanc).
 */
import { EventEmitter } from 'node:events'
import { splitForSpeech } from './tts.js'

export class SpeechQueue extends EventEmitter {
  /**
   * synth(text) -> Promise<Buffer pcm>  (synthèse, voix choisie)
   * play(pcm) -> Promise<void>          (joue et résout quand c'est fini ou coupé)
   * stop() -> void                      (coupe la lecture en cours)
   */
  constructor({ synth, play, stop, log, maxQueue = 30 } = {}) {
    super()
    this.synth = synth
    this.play = play
    this.stopPlayback = stop
    this.log = log
    this.maxQueue = maxQueue
    this.queue = [] // { text, pcm: null, started: false, synthPromise, synthError }
    this.current = null
    this.running = false
    this.interrupted = false
    this.speaking = false
  }

  /** Ajoute un texte (plusieurs phrases possibles). Renvoie le nombre de phrases ajoutées. */
  say(text) {
    const parts = splitForSpeech(text)
    for (const p of parts) {
      if (this.queue.length >= this.maxQueue) break
      this.queue.push({ text: p, pcm: null, started: false, synthPromise: null, synthError: null })
    }
    this.interrupted = false
    this.#prefetch()
    this.#pump()
    return parts.length
  }

  /** Coupe la parole : vide la file et arrête la phrase en cours (utile quand l'interlocuteur parle). */
  interrupt() {
    const wasActive = this.running || this.queue.length > 0 || this.speaking
    this.interrupted = true
    this.queue = []
    const cur = this.current
    if (cur && !cur.started) cur.cancelled = true
    if (this.speaking) {
      try {
        this.stopPlayback?.()
      } catch {}
    }
    if (wasActive) this.emit('interrupted')
  }

  /** Attend que toute la file soit jouée (ou coupée). */
  async drain() {
    while (this.running || (this.queue.length && !this.interrupted)) {
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  /** Se termine quand la file est vide (promesse résolue à chaque fois que la file devient vide). */
  onIdle(cb) {
    this.on('idle', cb)
  }

  /** Lance la synthèse d'une phrase (mémorisée sur l'élément, erreur conservée pour l'émetteur). */
  #prepare(item) {
    if (item.synthPromise) return item.synthPromise
    this.emit('synthesizing', item.text)
    item.synthPromise = Promise.resolve()
      .then(() => this.synth(item.text))
      .catch((err) => {
        item.synthError = err
        return null
      })
    return item.synthPromise
  }

  /** Prépare la phrase suivante pendant que la phrase en cours est lue (une seule d'avance). */
  #prefetch() {
    if (this.interrupted) return
    const next = this.queue[0]
    if (!next || next.synthPromise || next.cancelled) return
    this.#prepare(next)
  }

  async #pump() {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length && !this.interrupted) {
        const item = this.queue.shift()
        this.current = item
        try {
          if (item.cancelled) continue
          const pcm = await this.#prepare(item)
          if (this.interrupted || item.cancelled) continue
          if (item.synthError) throw item.synthError
          if (!pcm?.length) continue
          item.pcm = pcm
          item.started = true
          this.speaking = true
          this.emit('speaking', item.text)
          // Synthétise la phrase suivante pendant la lecture de celle-ci
          this.#prefetch()
          await this.play(pcm)
        } catch (err) {
          this.log?.warn?.({ err: err?.message }, 'Lecture d’une phrase impossible')
          this.emit('error', err)
        } finally {
          this.speaking = false
          this.current = null
        }
      }
    } finally {
      this.running = false
      const idle = this.queue.length === 0 || this.interrupted
      if (idle) {
        this.queue = []
        this.emit('idle')
      } else {
        this.#pump()
      }
    }
  }
}
