/**
 * Une conversation téléphonique avec l'IA (appel WhatsApp réel via baileys-voip) :
 *  - écoute en continu l'audio de l'interlocuteur (PCM s16le mono 16 kHz),
 *  - détecte les phrases (VAD simple : niveau sonore + silence),
 *  - transcrit (whisper.cpp ou API), fait répondre l'IA en flux, synthétise la voix (Piper) et joue,
 *  - laisse l'interlocuteur couper la parole (barge-in) comme avec ChatGPT.
 * Le média (media) est abstrait pour être testable hors ligne :
 *   media.on('pcm', Buffer) · media.play(pcm) -> Promise · media.stopPlayback() · media.close()
 */
import { EventEmitter } from 'node:events'
import { rms, hasSpeech } from './audio.js'
import { SpeechQueue } from './speech.js'

export const FRAME_MS = 60
export const FRAME_BYTES = 1920 // 60 ms de s16le mono 16 kHz

export const CALL_DEFAULTS = {
  silenceMs: 600, // silence qui marque la fin d'une phrase (600 ms = réactif comme ChatGPT)
  threshold: 0.016, // niveau RMS d'une trame « voix »
  bargeInMs: 320, // durée de parole qui coupe l'IA
  bargeIn: true,
  minUtteranceMs: 240,
  maxUtteranceMs: 15_000,
  maxDurationMs: 20 * 60_000,
  idleMs: 45_000, // raccroche après ce temps sans parole de l'interlocuteur
  greeting: true,
  goodbye: 'Bon, je vais te laisser. Bonne journée, à bientôt !',
  hangupLine: 'Très bien, au revoir !',
}

const flatten = (text) =>
  String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** Commande vocale « raccroche », « au revoir », « bonne journée »… -> raccrochage demandé pendant l'appel. */
export function parseHangupCommand(text) {
  const s = flatten(text)
  if (!s) return false
  if (/\b(pas|non|jamais)\b/.test(s)) return false
  return /^(raccroche|raccrocher|raccroches|raccrochez|raccrochons|raccroche l appel|raccroche moi|tu peux raccrocher|arrete l appel|arrete la communication|coupe l appel|coupe la communication|hang up|au revoir|bonne journee|bonne soiree|bonne nuit|a bientot|a plus|bye|ciao|tchao)( .*)?$/.test(
    s,
  )
}

/** Commande vocale « cherche sur Internet … » / « recherche sur le web … » -> requête ('' si rien n'est précisé), ou null. */
export function parseVoiceSearch(text) {
  const raw = String(text ?? '').trim()
  const m = raw.match(
    /^(?:cherche|recherche|cherches|recherches|va chercher|vas chercher|regarde)\s+(?:sur\s+(?:internet|le\s+web|le\s+net|google)|en\s+ligne)\b[\s,:;–-]*(.*)$/i,
  )
  if (!m) return null
  const query = m[1].replace(/[.!?…]+$/g, '').trim()
  return query.length >= 2 ? query : ''
}

export class CallSession extends EventEmitter {
  constructor({ media, dialog, tts, transcriber, voice = 'femme', log, config = {}, onTranscript = null }) {
    super()
    this.media = media
    this.dialog = dialog
    this.tts = tts
    this.transcriber = transcriber
    this.voice = voice
    this.log = log
    this.cfg = { ...CALL_DEFAULTS, ...config }
    this.onTranscript = onTranscript
    this.ended = false
    this.hangingUp = false // raccrochage demandé à voix haute (« raccroche ») : on finit la phrase d'au revoir
    this.generation = 0
    this.generating = false
    this.chain = Promise.resolve()
    this.startedAt = 0
    this.lastActivityAt = 0

    // VAD / capture
    this.preRoll = [] // dernières trames (300 ms)
    this.bargeFrames = []
    this.bargeMs = 0
    this.capturing = false
    this.capture = []
    this.captureVoicedMs = 0
    this.captureSilenceMs = 0
    this.captureSpeech = false
    this.pcmCarry = null // morceaux de 20 ms en attente d'une trame complète de 60 ms
    this.noiseFloor = 0.003 // bruit de fond estimé (RMS), seuil de parole adaptatif
    this.turn = null // mesure de latence du tour en cours

    this.speech = new SpeechQueue({
      synth: (text) => this.tts.synthesize(text, this.voice),
      play: (pcm) => this.media.play(pcm),
      stop: () => this.media.stopPlayback(),
      log,
    })
    this.speech.on('speaking', (text) => {
      this.#markAudio()
      this.emit('speaking', text)
    })
    this.speech.on('error', (err) => this.emit('error', err))

    this._onPcm = (chunk) => this.#onPcm(chunk)
    this._onMediaEnd = (reason) => this.stop(reason || 'peer')
  }

  get busy() {
    return this.speech.running || this.speech.queue.length > 0 || this.generating
  }

  /** Démarre l'appel : accueil de l'IA puis écoute continue. */
  async start() {
    if (this.startedAt) return
    this.startedAt = Date.now()
    this.lastActivityAt = this.startedAt
    this.media.on('pcm', this._onPcm)
    this.media.on('end', this._onMediaEnd)
    this.durationTimer = setTimeout(() => this.stop('duration'), Math.max(5000, this.cfg.maxDurationMs))
    this.durationTimer.unref?.()
    this.idleTimer = setInterval(() => this.#checkIdle(), 5000)
    this.idleTimer.unref?.()

    // Prépare la voix en arrière-plan (téléchargement au premier appel) pendant l'accueil
    if (this.cfg.greeting) {
      const gen = this.generation
      this.generating = true
      let greeting = ''
      try {
        greeting = await this.dialog.greet({
          onSentence: (sentence) => {
            if (gen !== this.generation || this.ended) return
            this.speech.say(sentence)
          },
        })
      } catch (err) {
        this.log?.warn?.({ err: err?.message }, 'Accueil de l’appel impossible')
      } finally {
        this.generating = false
      }
      // L'accueil fait partie de la transcription de l'appel (s'il n'a pas été coupé)
      if (greeting && !this.ended && gen === this.generation) {
        this.emit('transcript', { role: 'assistant', text: greeting })
        try {
          this.onTranscript?.('assistant', greeting)
        } catch {}
      }
    }
    this.emit('ready')
  }

  // ---------- VAD / réception audio ----------

  /**
   * L'audio entrant du moteur arrive en tranches de 20 ms (640 octets), pas en trames de 60 ms :
   * on recolle les morceaux dans un tampon et on ne traite que des trames complètes de 60 ms.
   * (Avant, chaque tranche de 20 ms était jetée et l'IA n'entendait jamais l'interlocuteur.)
   */
  #onPcm(chunk) {
    if (this.ended || !chunk?.length) return
    this.pcmCarry = this.pcmCarry?.length ? Buffer.concat([this.pcmCarry, chunk]) : Buffer.from(chunk)
    let off = 0
    while (this.pcmCarry.length - off >= FRAME_BYTES) {
      this.#onFrame(this.pcmCarry.subarray(off, off + FRAME_BYTES))
      off += FRAME_BYTES
    }
    if (this.ended) return
    this.pcmCarry = off < this.pcmCarry.length ? this.pcmCarry.subarray(off) : null
  }

  #resetCapture() {
    this.capturing = false
    this.capture = []
    this.captureVoicedMs = 0
    this.captureSilenceMs = 0
    this.captureSpeech = false
  }

  #onFrame(frame) {
    const level = rms(frame)
    // Seuil adaptatif : au-dessus du bruit de fond (plafonné) pour ne pas partir sur un « hum »
    const busy = this.busy
    const minLevel = Math.max(this.cfg.threshold || 0, Math.min(0.05, (this.noiseFloor || 0) * 3))
    const voiced = level >= minLevel
    if (!voiced && !this.capturing && !busy) {
      this.noiseFloor = Math.max(0.001, Math.min(0.02, (this.noiseFloor || 0.003) * 0.95 + level * 0.05))
    }

    if (this.capturing) {
      this.capture.push(frame)
      if (voiced) {
        this.captureVoicedMs += FRAME_MS
        this.captureSilenceMs = 0
        this.captureSpeech = true
      } else if (this.captureSpeech) {
        this.captureSilenceMs += FRAME_MS
      } else if (this.capture.length > 6) {
        this.capture.shift() // silence avant la parole : on ne garde que 360 ms
      }
      const spokenMs = this.capture.length * FRAME_MS
      if (
        (this.captureSpeech && this.captureSilenceMs >= this.cfg.silenceMs) ||
        this.captureVoicedMs >= this.cfg.maxUtteranceMs ||
        spokenMs >= this.cfg.maxUtteranceMs + 4000
      ) {
        this.#finishUtterance()
      }
      return
    }

    if (voiced) {
      this.lastActivityAt = Date.now()
      if (busy) {
        this.preRoll = []
        if (!this.cfg.bargeIn) return
        this.bargeFrames.push(frame)
        this.bargeMs += FRAME_MS
        if (this.bargeMs >= this.cfg.bargeInMs) this.#bargeIn()
        return
      }
      // Début de phrase : on démarre la capture avec un peu de pré-roll pour ne pas couper le premier son
      this.capturing = true
      this.capture = [...this.preRoll, frame]
      this.captureVoicedMs = FRAME_MS
      this.captureSilenceMs = 0
      this.captureSpeech = true
      this.preRoll = []
      return
    }

    // Silence
    this.bargeFrames = []
    this.bargeMs = 0
    this.preRoll.push(frame)
    if (this.preRoll.length > 5) this.preRoll.shift()
  }

  #bargeIn() {
    if (this.hangingUp) return
    const frames = this.bargeFrames
    this.bargeFrames = []
    this.bargeMs = 0
    this.preRoll = []
    // Coupe l'IA et invalide sa génération en cours (le modèle aussi arrête de générer)
    this.turn?.abort?.abort()
    this.generation++
    this.emit('bargein')
    this.speech.interrupt()
    this.capturing = true
    this.capture = [...frames]
    this.captureVoicedMs = frames.length * FRAME_MS
    this.captureSilenceMs = 0
    this.captureSpeech = true
  }

  #finishUtterance() {
    const pcm = Buffer.concat(this.capture)
    const voicedMs = this.captureVoicedMs
    this.#resetCapture()
    if (this.hangingUp) return
    if (voicedMs < this.cfg.minUtteranceMs) return
    if (!hasSpeech(pcm, { threshold: this.cfg.threshold, minFrames: 2 })) return
    this.lastActivityAt = Date.now()
    this.#enqueueUtterance(pcm)
  }

  // ---------- traitement d'une phrase ----------

  #enqueueUtterance(pcm) {
    if (this.hangingUp || this.ended) return
    const gen = this.generation
    const abort = new AbortController()
    const turn = { endedAt: performance.now(), sttMs: null, llmMs: null, ttsMs: null, firstAudioMs: null, abort }
    this.turn = turn
    this.chain = this.chain
      .then(() => this.#processUtterance(pcm, gen, turn))
      .catch((err) => this.log?.warn?.({ err: err?.message }, 'Traitement d’une phrase impossible'))
  }

  /** La voix de l'IA vient de commencer : on mesure le délai total depuis la fin de la phrase. */
  #markAudio() {
    const turn = this.turn
    if (!turn || turn.firstAudioMs != null) return
    turn.firstAudioMs = performance.now() - turn.endedAt
    turn.ttsMs = Math.max(0, turn.firstAudioMs - (turn.sttMs || 0) - (turn.llmMs || 0))
    const timing = {
      sttMs: Math.round(turn.sttMs || 0),
      llmMs: Math.round(turn.llmMs || 0),
      ttsMs: Math.round(turn.ttsMs || 0),
      totalMs: Math.round(turn.firstAudioMs),
      silenceMs: this.cfg.silenceMs, // attendu avant la voix (fin de phrase)
      perceivedMs: Math.round(turn.firstAudioMs + (this.cfg.silenceMs || 0)), // délai ressenti depuis le dernier mot
    }
    this.log?.info?.(timing, 'Appel : délai avant la voix de l’IA')
    this.emit('latency', timing)
  }

  async #processUtterance(pcm, gen, turn) {
    if (this.ended || gen !== this.generation) return
    this.emit('listening', pcm)
    let text = ''
    try {
      text = await this.transcriber.transcribe(pcm)
    } catch (err) {
      this.log?.warn?.({ err: err?.message }, 'Transcription impossible')
      this.emit('stt-error', err)
    }
    if (this.ended || gen !== this.generation) return
    if (!text) return
    turn.sttMs = performance.now() - turn.endedAt
    this.emit('transcript', { role: 'user', text })
    try {
      this.onTranscript?.('user', text)
    } catch {}
    // Commande vocale « raccroche » / « au revoir » : l'IA dit au revoir puis raccroche
    if (parseHangupCommand(text)) return this.#hangupByVoice()
    this.generating = true
    let reply = ''
    let spoken = ''
    const startedAt = performance.now()
    try {
      const query = parseVoiceSearch(text)
      if (query === '') {
        // « cherche sur Internet » sans rien préciser : on demande quoi chercher
        reply = 'Que veux-tu que je cherche sur Internet ?'
        spoken = reply
        this.speech.say(reply)
      } else {
        reply = await this.dialog.respond(text, {
          signal: turn.abort.signal,
          search: query || null, // « cherche sur Internet … » : recherche forcée, même si la recherche auto est coupée
          onSentence: (sentence) => {
            if (this.ended || gen !== this.generation) return
            if (turn.llmMs == null) turn.llmMs = performance.now() - startedAt
            spoken += (spoken ? ' ' : '') + sentence
            this.speech.say(sentence)
          },
        })
      }
    } finally {
      this.generating = false
    }
    // Si l'interlocuteur a coupé la parole en plein milieu, on garde au moins ce qui a été dit
    const said = (gen === this.generation ? reply : '') || spoken
    if (said && !this.ended) {
      this.emit('transcript', { role: 'assistant', text: said })
      try {
        this.onTranscript?.('assistant', said)
      } catch {}
    }
  }

  // ---------- fin d'appel ----------

  /** « Raccroche » / « au revoir » dit à voix haute : l'IA répond au revoir puis raccroche. */
  async #hangupByVoice() {
    if (this.hangingUp || this.ended) return
    this.hangingUp = true
    this.cfg.idleMs = 0
    this.lastActivityAt = Date.now()
    const line = this.cfg.hangupLine
    try {
      if (line) {
        this.speech.say(line)
        this.emit('transcript', { role: 'assistant', text: line })
        try {
          this.onTranscript?.('assistant', line)
        } catch {}
        await this.speech.drain()
      }
    } catch {}
    if (!this.ended) this.stop('local')
  }

  #checkIdle() {
    if (this.ended || !this.cfg.idleMs) return
    if (this.busy || this.capturing) {
      this.lastActivityAt = Date.now()
      return
    }
    if (Date.now() - this.lastActivityAt < this.cfg.idleMs) return
    if (this.cfg.goodbye) {
      this.speech.say(this.cfg.goodbye)
      this.cfg.idleMs = 0 // on ne repasse pas ici
      this.lastActivityAt = Date.now()
      const started = Date.now()
      const wait = () => {
        if (this.ended) return
        if (!this.busy) return this.stop('idle')
        if (Date.now() - started > 15_000) return this.stop('idle')
        setTimeout(wait, 300).unref?.()
      }
      setTimeout(wait, 1500).unref?.()
      return
    }
    this.stop('idle')
  }

  /** Termine l'appel (idempotent). reason : 'peer' | 'local' | 'duration' | 'idle' | 'error' | … */
  stop(reason = 'local') {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.durationTimer)
    clearInterval(this.idleTimer)
    try {
      this.media.off?.('pcm', this._onPcm)
      this.media.off?.('end', this._onMediaEnd)
    } catch {}
    this.generation++
    this.turn?.abort?.abort()
    this.speech.interrupt()
    this.#resetCapture()
    this.pcmCarry = null
    try {
      this.media.close()
    } catch {}
    this.emit('end', { reason, durationMs: this.startedAt ? Date.now() - this.startedAt : 0 })
  }
}
