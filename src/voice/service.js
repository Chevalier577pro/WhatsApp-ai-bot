/**
 * Service d'appels IA : de vrais appels vocaux WhatsApp (via baileys-voip, la pile d'appels de Baileys).
 *  - répond automatiquement aux appels entrants des discussions où .autoaicall est activé ;
 *  - passe des appels (.aicall) et fait parler l'IA (voix choisie dans les réglages) ;
 *  - l'IA écoute, comprend, répond en flux et se tait quand on lui coupe la parole.
 * Tout fonctionne sans service payant : voix Piper + écoute gratuite (Groq / Gemini, ou whisper.cpp hors ligne).
 */
import { EventEmitter } from 'node:events'
import { jidToNumber } from '../utils/phone.js'
import { isQuietNow } from '../utils/when.js'
import { PcmPacer } from './audio.js'
import { canonicalChat, chatIds, isGroupJid, isPnJid, normalizeJid } from '../bot/message.js'
import { LocalTTS } from './tts.js'
import { Transcriber } from './stt.js'
import { CallDialog } from './dialog.js'
import { callModelChain } from './callai.js'
import { CallSession } from './call.js'
import { ensurePiper, ensureVoiceModel, ensureWhisper, ensureWhisperModel } from './tools.js'
import { voicePreset } from './voices.js'

const MAX_CONCURRENT = 3
const PREPARE_TIMEOUT_MS = 90_000
let voipModule = null

/** Rejette si la promesse ne se termine pas dans le délai (le minuteur ne bloque pas l'arrêt du bot). */
function withTimeout(promise, ms, message) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

async function loadVoip() {
  if (!voipModule) voipModule = await import('baileys-voip')
  return voipModule
}

/** Numéro tapé (.aicall +33 6 12 34 56 78 / 0612345678 / 33612345678) -> chiffres internationaux. */
export function parseCallNumber(raw) {
  let s = String(raw ?? '').trim()
  if (!s) return ''
  s = s.replace(/[\s.\-()]/g, '')
  if (s.startsWith('+')) s = s.slice(1)
  else if (s.startsWith('00')) s = s.slice(2)
  s = s.replace(/\D/g, '')
  if (s.startsWith('0')) {
    if (s.length !== 10) throw new Error('Numéro français invalide : il faut 10 chiffres (ex : 06 12 34 56 78) ou +33…')
    s = `33${s.slice(1)}`
  } else if (s.startsWith('330') && s.length === 12) {
    s = `33${s.slice(3)}` // +33 06 12 34 56 78 -> +33 6 12 34 56 78
  }
  if (s.length < 8 || s.length > 15) throw new Error('Numéro invalide : indique le pays (ex : +33 6 12 34 56 78 ou +33612345678).')
  return s
}

export function formatCallDuration(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000))
  const m = Math.floor(s / 60)
  return m ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`
}

/** Limite de caractères de la transcription envoyée dans « Moi » (message WhatsApp max : 65 536). */
export const MAX_TRANSCRIPT_CHARS = 12_000

/**
 * Transcription lisible d'un appel : ce que l'interlocuteur a dit (👤) et ce que l'IA a répondu (🤖).
 * -> '' s'il n'y a eu aucune parole.
 */
export function formatCallTranscript({ peerName = '', transcript = [], limit = MAX_TRANSCRIPT_CHARS } = {}) {
  const lines = []
  for (const t of Array.isArray(transcript) ? transcript : []) {
    const text = String(t?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const who = t.role === 'assistant' ? '🤖 IA' : `👤 ${peerName || 'Interlocuteur'}`
    lines.push(`${who} : ${text}`)
  }
  if (!lines.length) return ''
  let body = lines.join('\n')
  if (limit > 0 && body.length > limit) body = `${body.slice(0, limit).trimEnd()}…\n_(transcription coupée : trop longue)_`
  return `📝 *Transcription de l’appel*\n${body}`
}

/**
 * Adaptateur entre un appel baileys-voip et CallSession :
 *  - audio entrant : le flux du receiver (tranches PCM de 20 ms) est réémis en 'pcm' ;
 *  - audio sortant : un cadenceur pousse une trame de 60 ms toutes les 60 ms, parole ou silence.
 *    baileys-voip n'envoie rien quand on ne lui pousse pas de trame : sans ce flux continu,
 *    l'autre côté détecte une coupure, affiche « Reconnexion… » et raccroche au bout de quelques secondes.
 */
export class VoipMedia extends EventEmitter {
  constructor({ baileysVoip, call, log }) {
    super()
    this.voip = baileysVoip
    this.call = call
    this.log = log
    this.closed = false
    this.pacer = new PcmPacer({
      push: (frame) => {
        if (this.closed) return
        const wasm = call.wasm
        if (!wasm || typeof wasm.pushPcm !== 'function') return
        // On ne pousse qu'une fois le média établi (sinon les trames s'accumulent dans une file limitée à 16)
        if (typeof wasm.mediaConnected === 'function' && !wasm.mediaConnected()) return
        wasm.pushPcm(frame)
      },
      onError: (err) => this.log?.warn?.({ err: err?.message }, 'Envoi audio impossible'),
    })
    this.pacer.start()
    // Tout l'audio de l'appel (s16le mono 16 kHz), sans fin automatique sur silence : c'est CallSession qui découpe.
    this.tx = call.receiver.subscribe(undefined, { end: { behavior: 'manual' } })
    this.tx.on('data', (chunk) => {
      if (!this.closed) this.emit('pcm', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    this.tx.on('error', () => {})
    call.on('debug', (event) => {
      // Journalisé seulement en niveau debug (LOG_LEVEL=debug) : utile pour diagnostiquer un appel
      this.log?.debug?.({ event }, 'Appel : événement moteur')
    })
    call.on('error', (err) => {
      this.log?.warn?.({ err: err?.message }, 'Erreur média pendant l’appel')
      this.emit('end', 'media')
    })
    call.on('stateChange', (from, to) => {
      if (to.status === baileysVoip.CallStatus.Ended) this.emit('end', 'peer')
    })
  }

  /** Joue un bloc PCM s16le mono 16 kHz ; la promesse se résout quand il est fini (ou coupé). */
  play(pcm) {
    if (this.closed || !pcm?.length) return Promise.resolve()
    return this.pacer.play(pcm)
  }

  /** Coupe la phrase en cours (barge-in). Le silence continue d'être envoyé pour garder l'appel vivant. */
  stopPlayback() {
    this.pacer.flush()
  }

  /** Raccroche et libère les ressources. */
  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.pacer.stop()
    } catch {}
    try {
      this.tx.destroy()
    } catch {}
    try {
      Promise.resolve(this.call.hangup?.()).catch(() => {})
    } catch {}
  }
}

export class CallService extends EventEmitter {
  constructor({ wa, settings, config, client, log, bot = null }) {
    super()
    this.wa = wa
    this.settings = settings
    this.config = config
    this.client = client
    this.log = log
    this.bot = bot
    this.vc = config?.voice || {}
    this.calls = null
    this.sock = null
    this.voip = null
    this.active = new Map() // id -> { id, call, media, session, chat, jid, originChat, peerName, direction, transcript, … }
    this.tts = new LocalTTS({ log, ffmpegPath: config?.media?.ffmpegPath })
    this.transcriber = new Transcriber({
      mode: this.vc.stt || 'auto',
      client, // NvidiaClient du chat (ancien mode « api » uniquement)
      model: this.vc.nvidiaSttModel || '',
      groqKey: this.vc.groqApiKey || '',
      groqModel: this.vc.sttModel || 'whisper-large-v3-turbo',
      groqBaseUrl: this.vc.groqBaseUrl || undefined,
      geminiKey: this.vc.geminiApiKey || '',
      geminiModel: this.vc.geminiSttModel || 'gemini-transcribe-1',
      geminiBaseUrl: this.vc.geminiBaseUrl || undefined,
      whisperModel: this.vc.whisperModel || 'base',
      language: settings?.get?.('callLanguage') || 'fr',
      log,
    })
    this.ready = false
    this._prepared = false
    this._preparing = null
    this._serial = Promise.resolve()
  }

  /** Sérialise attach/detach pour qu'une reconnexion rapide ne laisse jamais deux gestionnaires actifs. */
  #enqueue(task) {
    const run = this._serial.then(task, task)
    this._serial = run.catch(() => {})
    return run
  }

  /** Branche le gestionnaire d'appels sur le socket Baileys courant (null = débranche). */
  attach(sock) {
    return this.#enqueue(async () => {
      await this.#detachNow()
      if (!sock) return
      const voip = await loadVoip()
      this.voip = voip
      this.sock = sock
      const calls = voip.createCallManager(sock)
      this.calls = calls
      calls.on('error', (err) => this.log?.warn?.({ err: err?.message }, 'Gestion des appels : erreur'))
      calls.on('incoming', (offer) => {
        this.#onIncoming(offer).catch((err) => this.log?.warn?.({ err: err?.message }, 'Appel entrant : erreur'))
      })
      this.ready = true
      this.emit('ready')
    })
  }

  detach() {
    return this.#enqueue(() => this.#detachNow())
  }

  async #detachNow() {
    this.ready = false
    for (const entry of [...this.active.values()]) {
      try {
        entry.session?.stop('socket')
      } catch {}
      try {
        Promise.resolve(entry.call?.hangup?.()).catch(() => {})
      } catch {}
    }
    this.active.clear()
    const calls = this.calls
    this.calls = null
    this.sock = null
    if (calls) {
      try {
        await calls.destroy()
      } catch {}
    }
  }

  /** Télécharge (une seule fois) la voix + la reconnaissance vocale pour que le 1er appel soit instantané. */
  async prepare({ silent = false } = {}) {
    if (this._prepared) return
    if (this._preparing) return this._preparing
    this._preparing = (async () => {
      const preset = voicePreset(this.settings?.get?.('voice') || 'femme')
      const log = silent ? null : this.log
      const jobs = [ensurePiper({ log }), ensureVoiceModel(preset.model, { log })]
      // whisper.cpp hors ligne ne sert que si aucun service cloud gratuit n'est configuré : inutile de le télécharger sinon
      if (!this.transcriber.providers().some((p) => p !== 'local')) jobs.push(ensureWhisper({ log }), ensureWhisperModel(this.vc.whisperModel || 'base', { log }))
      await Promise.all(jobs)
      this._prepared = true
      this.emit('prepared')
    })().finally(() => {
      this._preparing = null
    })
    return this._preparing
  }

  /** Prépare les outils vocaux en arrière-plan (au démarrage / à la connexion) et pré-synthétise l'accueil. */
  warmup() {
    if (this._prepared) return
    this.prepare({ silent: true })
      .then(async () => {
        // L'accueil est pré-synthétisé pour que l'IA parle dès le décroché (zéro attente du modèle ni de Piper)
        try {
          const voice = this.settings?.get?.('voice') || 'femme'
          await this.tts.synthesize('Allô ?', voice)
          await this.tts.synthesize('Allô, bonjour !', voice)
        } catch {}
        const stt = this.transcriber.mode === 'local' ? 'whisper.cpp hors ligne' : `écoute ${this.transcriber.providers().join(' → ')}`
        this.log?.info?.(`📞 Voix et reconnaissance vocale prêtes (${stt}).`)
      })
      .catch((err) => this.log?.warn?.({ err: err?.message }, 'Préparation des outils vocaux impossible'))
  }

  #activeCount() {
    return this.active.size
  }

  async #callerIds(offer) {
    const list = []
    const add = (raw) => {
      const jid = normalizeJid(raw)
      if (jid && !isGroupJid(jid) && !list.includes(jid)) list.push(jid)
    }
    for (const raw of [offer?.callerPn, offer?.caller, offer?.from]) add(raw)
    // Un appelant identifié seulement par son LID : on retrouve son numéro (alias appris ou annuaire Baileys)
    for (const jid of [...list]) {
      if (!jid.endsWith('@lid')) continue
      add(this.bot?.resolveAlias?.(jid))
      try {
        add(await this.wa?.pnForLid?.(jid))
      } catch {}
    }
    return list
  }

  #chatFor(jids) {
    const pn = jids.find(isPnJid)
    return pn || canonicalChat(jids[0])
  }

  #peerLabel(chat, fallback = '') {
    const name = this.bot?.label?.(chat)
    if (name && name !== '?' && name !== 'Toi-même') return name
    if (fallback) return fallback
    const jid = isPnJid(chat) ? chat : null
    return jid ? jidToNumber(jid) : 'ton contact'
  }

  async #waitActive(call, timeoutMs) {
    if (call.state?.status === 'active') return
    await new Promise((resolve, reject) => {
      let done = false
      const finish = (err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try {
          call.off?.('active', onActive)
          call.off?.('ended', onEnded)
        } catch {}
        err ? reject(err) : resolve()
      }
      const onActive = () => finish()
      const onEnded = () => finish(new Error('L’appel s’est terminé avant d’avoir été établi.'))
      const timer = setTimeout(() => finish(new Error('PERSONNE N’A DÉCROCHÉ')), timeoutMs)
      timer.unref?.()
      call.on('active', onActive)
      call.on('ended', onEnded)
      call.once?.('stateChange', (from, to) => {
        if (to?.status === 'active') onActive()
        if (to?.status === 'ended') onEnded()
      })
    })
  }

  // ---------- appels entrants (.autoaicall) ----------

  async #onIncoming(offer) {
    if (offer.isGroup) return // seuls les appels 1:1 sont pris par l'IA
    const jids = await this.#callerIds(offer)
    if (!jids.length) return
    const chat = this.#chatFor(jids)
    const ids = [...new Set([...jids, chat, ...chatIds(offer.callerPn || offer.caller, offer.caller)])]
    if (!this.settings.isCallEnabled(ids)) return // .autoaicall off ici : le téléphone sonne normalement
    // Plage silencieuse / mode nuit (.nuit) : l'IA ne décroche pas, ton téléphone sonne normalement
    if (isQuietNow(this.settings.get('quietHours'), { timeZone: this.settings.get('timeZone') || this.config?.timeZone || 'Europe/Paris' })) {
      this.log?.info?.({ chat }, 'Appel entrant ignoré : plage silencieuse (.nuit)')
      return
    }
    if (this.#activeCount() >= MAX_CONCURRENT) {
      this.log?.warn?.({ chat }, 'Appel entrant ignoré : trop d’appels IA en cours')
      return
    }
    this.emit('incoming-auto', { chat })
    // Prépare les outils vocaux AVANT de décrocher (la sonnerie continue chez l'appelant ; 90 s max)
    try {
      await withTimeout(this.prepare(), PREPARE_TIMEOUT_MS, 'téléchargement des outils vocaux trop long')
    } catch (err) {
      this.log?.warn?.({ err: err?.message }, 'Outils vocaux indisponibles : appel entrant laissé sonner')
      return
    }
    let call
    try {
      call = await offer.accept()
    } catch (err) {
      this.log?.warn?.({ err: err?.message }, 'Impossible de décrocher l’appel')
      return
    }
    try {
      await this.#waitActive(call, 30_000)
      await this.#beginSession({
        call,
        direction: 'incoming',
        jid: jids.find(isPnJid) || jids[0],
        chat,
        originChat: chat,
        peerName: offer.name || this.#peerLabel(chat),
      })
    } catch (err) {
      this.log?.warn?.({ err: err?.message }, 'Échec de l’appel entrant IA')
      try {
        await call.hangup()
      } catch {}
    }
  }

  // ---------- appels sortants (.aicall) ----------

  /**
   * Appelle un contact par son JID (ex : 33612345678@s.whatsapp.net) et branche l'IA.
   * `originChat` : discussion où la commande a été tapée (pour .aicall stop).
   */
  async place({ jid, originChat = null, self = false }) {
    if (!this.ready || !this.calls) throw new Error("Les appels WhatsApp ne sont pas disponibles pour l'instant (connexion en cours…).")
    const target = normalizeJid(jid)
    if (!target || isGroupJid(target)) throw new Error('Appelle un contact (pas un groupe).')
    if (this.active.size >= MAX_CONCURRENT) throw new Error(`Trop d'appels en cours (${MAX_CONCURRENT} maximum).`)
    const existing = [...this.active.values()].find((c) => c.jid === target || c.chat === target)
    if (existing) throw new Error(`Un appel est déjà en cours avec ${existing.peerName || 'ce contact'} (tape *.aicall stop* pour raccrocher).`)
    try {
      await withTimeout(this.prepare(), PREPARE_TIMEOUT_MS, 'téléchargement des outils vocaux trop long')
    } catch (err) {
      throw new Error(`Préparation de la voix impossible : ${err?.message || err}`)
    }
    const chat = this.#chatFor([target])
    const peerName = this.#peerLabel(chat)
    this.emit('dialing', { chat, target, originChat })
    let call
    try {
      call = await this.calls.place(target)
    } catch (err) {
      throw new Error(`Impossible de lancer l'appel : ${err?.message || err}`)
    }
    const entry = {
      id: call.id || `call-${Date.now()}`,
      call,
      jid: target,
      chat,
      originChat: originChat || chat,
      self,
      peerName,
      direction: 'outgoing',
      startedAt: Date.now(),
      transcript: [],
      pending: true,
    }
    this.active.set(entry.id, entry)
    try {
      await this.#waitActive(call, Math.max(15, this.vc.ringTimeoutSec || 45) * 1000)
    } catch (err) {
      const cancelled = !this.active.has(entry.id) // raccroché entre-temps (.aicall stop)
      this.active.delete(entry.id)
      try {
        await call.hangup()
      } catch {}
      if (cancelled) throw new Error('Appel annulé.')
      const msg = String(err?.message || err)
      if (msg === 'PERSONNE N’A DÉCROCHÉ') throw new Error(`Personne ne répond (${peerName} n'a pas décroché).`)
      throw new Error(`Appel interrompu : ${msg}`)
    }
    if (!this.active.has(entry.id)) {
      // raccroché entre-temps (.aicall stop)
      try {
        await call.hangup()
      } catch {}
      return entry
    }
    entry.pending = false
    try {
      await this.#beginSession({
        call,
        direction: 'outgoing',
        jid: target,
        chat,
        originChat: entry.originChat,
        peerName,
        existingEntry: entry,
      })
    } catch (err) {
      this.active.delete(entry.id)
      try {
        await call.hangup()
      } catch {}
      throw err
    }
    return entry
  }

  // ---------- session de conversation ----------

  async #beginSession({ call, direction, jid, chat, originChat, peerName, existingEntry = null }) {
    const media = new VoipMedia({ baileysVoip: this.voip, call, log: this.log })
    const spokenName = /^\+?[\d\s.\-()]+$/.test(peerName || '') ? '' : peerName
    const chain = callModelChain({
      client: this.client,
      primary: this.settings.get('callModel') || '',
      backup: this.vc.backupModel || '',
    })
    const dialog = new CallDialog({
      client: this.client,
      settings: this.settings,
      ownerName: this.settings.get('ownerName') || '',
      peerName: spokenName,
      direction,
      timeZone: this.settings.get('timeZone') || this.config?.timeZone || 'Europe/Paris',
      language: this.settings.get('callLanguage') || 'fr',
      model: this.settings.get('callModel') || '',
      fallbackModel: this.settings.get('model') || '',
      altModel: chain.altModel, // secours rapide gratuit configuré (Gemini Flash-Lite par défaut)
      extraModels: chain.extraModels, // autres services gratuits configurés, puis anciens modèles rapides NVIDIA
      log: this.log,
    })
    const session = new CallSession({
      media,
      dialog,
      tts: this.tts,
      transcriber: this.transcriber,
      voice: this.settings.get('voice') || 'femme',
      log: this.log,
      config: {
        greeting: !!this.settings.get('callGreeting'),
        bargeIn: !!this.settings.get('callBargeIn'),
        silenceMs: Math.max(200, Number(this.settings.get('callSilenceMs')) || 600),
        maxDurationMs: Math.max(1, this.vc.maxMinutes || 20) * 60_000,
      },
    })
    const entry = existingEntry || {
      id: call.id || `call-${Date.now()}`,
      call,
      jid,
      chat,
      originChat: originChat || chat,
      peerName,
      direction,
      startedAt: Date.now(),
      transcript: [],
    }
    entry.call = call
    entry.media = media
    entry.session = session
    entry.chat = chat
    entry.originChat = originChat || entry.originChat || chat
    entry.peerName = peerName
    entry.pending = false
    this.active.set(entry.id, entry)

    session.on('transcript', ({ role, text }) => {
      entry.transcript.push({ role, text })
      if (entry.transcript.length > 600) entry.transcript.shift()
    })
    session.on('speaking', (text) => this.emit('speaking', { id: entry.id, text }))
    session.on('error', (err) => this.log?.warn?.({ err: err?.message }, 'Erreur pendant l’appel'))
    session.on('end', ({ reason, durationMs }) => {
      this.active.delete(entry.id)
      const { summary, report } = this.#report(entry, reason, durationMs)
      this.emit('end', { ...entry, reason, durationMs, summary, report })
      this.log?.info?.({ chat: entry.chat, direction, reason, durationMs }, 'Appel IA terminé')
      const selfJid = this.wa?.selfJid?.()
      if (selfJid && report) this.wa?.send?.(selfJid, { text: report }).catch(() => {})
    })
    this.emit('start', entry)
    this.warmup()
    try {
      await session.start()
    } catch (err) {
      this.log?.warn?.({ err: err?.message }, 'Démarrage de l’appel IA impossible')
      session.stop('error')
    }
    return entry
  }

  #summary(entry, reason, durationMs, { excerpt = true } = {}) {
    const label = entry.peerName || this.#peerLabel(entry.chat)
    const title = entry.direction === 'outgoing' ? '📞 Appel IA' : '📞 Appel reçu (IA)'
    const end =
      reason === 'peer' ? 'interlocuteur raccroché' : reason === 'local' ? 'raccroché' : reason === 'idle' ? 'sans réponse' : reason === 'duration' ? 'durée max atteinte' : reason === 'socket' ? 'connexion coupée' : reason === 'error' ? 'erreur' : 'terminé'
    const said = entry.transcript.filter((t) => t.role === 'user').length
    const last = excerpt ? [...entry.transcript].reverse().find((t) => t.role === 'user') : null
    const extra = last ? `\nDernière phrase de l’interlocuteur : « ${String(last.text).replace(/\s+/g, ' ').slice(0, 140)} »` : ''
    return `${title} avec ${label} terminé (${formatCallDuration(durationMs)}${said ? `, ${said} réponse${said > 1 ? 's' : ''} de l’interlocuteur` : ''}) — ${end}.${extra}`
  }

  /** Message envoyé dans « Moi » à la fin de l'appel : résumé + transcription complète (si réglage activé). */
  #report(entry, reason, durationMs) {
    const label = entry.peerName || this.#peerLabel(entry.chat)
    const transcript = this.settings.get('callTranscript') ? formatCallTranscript({ peerName: label, transcript: entry.transcript }) : ''
    const summary = this.#summary(entry, reason, durationMs, { excerpt: !transcript })
    return { summary, report: transcript ? `${summary}\n\n${transcript}` : summary }
  }

  /** Un résumé lisible d'un appel actif (pour .aicall statut). */
  describeActive(ids = null, self = false) {
    const list = [...this.active.values()].filter((c) => self || !ids || ids.some((id) => id === c.chat || id === c.jid || id === c.originChat))
    return list.map((c) => ({
      id: c.id,
      chat: c.chat,
      jid: c.jid,
      peerName: c.peerName,
      direction: c.direction,
      pending: !!c.pending,
      durationMs: Date.now() - c.startedAt,
      turns: c.transcript.filter((t) => t.role === 'user').length,
      summary: c.peerName || this.#peerLabel(c.chat),
    }))
  }

  /** Raccroche les appels correspondant à cette discussion (ou tous depuis « Moi »). */
  stop({ ids = [], self = false } = {}) {
    let count = 0
    for (const entry of [...this.active.values()]) {
      const match = self || ids.some((id) => id === entry.chat || id === entry.jid || id === entry.originChat)
      if (!match) continue
      count++
      this.active.delete(entry.id)
      try {
        entry.session?.stop('local')
      } catch {}
      try {
        Promise.resolve(entry.call?.hangup?.()).catch(() => {})
      } catch {}
    }
    return count
  }
}
