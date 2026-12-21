import {
  canonicalChat,
  chatIds,
  describe,
  extractContent,
  isGroupJid,
  isLidJid,
  isPnJid,
  normalizeJid,
  targetsMe,
  unwrapMessage,
} from './message.js'
import { Memory } from './memory.js'
import { jidToNumber } from '../utils/phone.js'
import { TTLCache } from '../utils/ttlCache.js'
import { createCommands } from './commands.js'
import { splitReply } from '../ai/engine.js'
import { fitImage } from '../media/image.js'
import { formatForAI, readFile } from '../ai/reader.js'
import { createAgent } from './agent.js'
import { Scheduler } from './scheduler.js'
import { LiveThinking } from './thinking.js'
import { hasSpecialists } from '../ai/specialists.js'
import { mediaKind, prepareForOmni, toWhatsAppVideo, DEFAULT_MAX_B64 } from '../media/prepare.js'
import { LocalTTS, cleanForSpeech } from '../voice/tts.js'
import { Transcriber } from '../voice/stt.js'
import { whisperBinary } from '../voice/tools.js'
import { pcmToVoiceNote, decodeToPcm, VOICE_NOTE_MIME } from '../voice/note.js'
import { isQuietNow } from '../utils/when.js'
import crypto from 'node:crypto'
import fs from 'node:fs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const VOICE_NOTE_MAX_CHARS = 900 // au-delà, la réponse part en texte (une note vocale reste courte)
const FRESH_MS = 10 * 60_000 // on ne répond pas aux vieux messages reçus pendant une coupure
const PENDING_MS = 5 * 60_000
const ATTACHMENTS_PER_REPLY = 12 // images et fichiers lus au plus avant une réponse
const ATTACHMENT_PARALLEL = 3
const MEDIA_TTL_MS = 3 * 60 * 60_000 // médias reçus que l'IA de compréhension peut encore analyser
const MEDIA_PER_ANALYSIS = 4 // médias analysés ensemble dans une même demande
const GUEST_GENERATION_COOLDOWN_MS = 60_000 // un contact ne relance pas une génération avant ce délai
const MEDIA_LABEL = { image: 'image', video: 'vidéo', audio: 'audio' }

/** « [vidéo réf:a3f9c1 · 12 s] légende » : le média reçu + sa référence (l'IA par défaut la confie à l'IA de compréhension). */
export function describeMedia(content, media) {
  const label = content?.media || MEDIA_LABEL[media.kind] || 'média'
  const secs = media.seconds > 0 ? ` · ${Math.round(media.seconds)} s` : ''
  const head = `[${label} réf:${media.ref}${secs}]`
  return content?.text ? `${head} ${content.text}` : head
}

function timestampMs(t) {
  if (t == null) return Date.now()
  const sec = typeof t === 'number' ? t : typeof t?.toNumber === 'function' ? t.toNumber() : Number(t)
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : Date.now()
}

/**
 * Logique du bot : lit les messages, gère les commandes (toi uniquement) et les réponses de l'IA.
 */
export class Bot {
  constructor({ wa, kv, settings, ai, config, log, media, calls = null }) {
    this.wa = wa
    this.kv = kv
    this.settings = settings
    this.ai = ai
    this.config = config
    this.log = log
    this.calls = calls // service d'appels vocaux IA (branché par index.js)
    this.prefix = config.prefix || '.'
    this.memory = new Memory(kv, () => settings.get('memory'))
    this.timers = new Map() // discussion -> minuteur avant réponse
    this.busy = new Set() // discussions où l'IA est en train d'écrire
    this.again = new Map() // discussions à relancer après la réponse en cours
    this.lastIncoming = new Map() // dernier message reçu (pour le citer en groupe)
    this.pending = new Map() // réponses attendues par le menu
    this.errorNotified = new Map()
    this.images = new TTLCache({ ttlMs: 30 * 60_000, max: 200 }) // fichiers reçus, lus seulement si l'IA répond
    this.medias = new TTLCache({ ttlMs: MEDIA_TTL_MS, max: 150 }) // images / vidéos / audios reçus (réf -> message), analysés à la demande
    this.lastMedia = new Map() // discussion -> référence du dernier média reçu
    this.generatedAt = new Map() // discussion -> dernière génération (limite pour les contacts)
    this.startedAt = Date.now()
    this.media = media || null // .song / .video (créé au premier usage s'il n'est pas fourni)
    // Notes vocales : réponses en vocal (voix Piper) et transcription des notes vocales reçues
    this.tts = null // LocalTTS créé au premier usage (ou celui des appels)
    this.transcriber = null // Transcriber créé au premier usage si le service d'appels n'en fournit pas
    this.lastVoiceNote = new Map() // discussion -> le dernier message reçu était une note vocale (.vocal auto)
    this.voiceDecode = decodeToPcm // remplaçables dans les tests
    this.voiceEncode = pcmToVoiceNote
    this.scheduler = new Scheduler({ bot: this, kv, log, timeZone: config.timeZone })
    this.agent = createAgent(this) // commandes lancées par l'IA, programmation
    this.commands = createCommands(this)
  }

  attach() {
    this.wa.on('messages', (event) => {
      this.onUpsert(event).catch((err) => this.log.error({ err: err?.message }, 'Erreur messages.upsert'))
    })
    this.wa.on('open', (info) => {
      this.onOpen(info).catch((err) => this.log.error({ err: err?.message }, 'Erreur à la connexion'))
    })
    this.scheduler.start() // messages programmés
    this.tempTimer = setInterval(() => this.sweepTemp().catch((err) => this.log.warn({ err: err?.message }, 'Fin de session IA')), 20_000)
    this.tempTimer.unref?.()
  }

  // ---------- notes vocales & plage silencieuse ----------

  /** Plage silencieuse / mode nuit (.nuit) : ni réponse aux messages ni appel décroché. */
  isQuiet(now = Date.now()) {
    return isQuietNow(this.settings.get('quietHours'), { timeZone: this.config?.timeZone || 'Europe/Paris', now })
  }

  /** Voix Piper des notes vocales (celle des appels si le service d'appels est branché). */
  voiceTts() {
    if (!this.tts) this.tts = this.calls?.tts || new LocalTTS({ log: this.log, ffmpegPath: this.config?.media?.ffmpegPath })
    return this.tts
  }

  /** Écoute des notes vocales : celle des appels, sinon un Transcriber avec les clés gratuites (Groq / Gemini / whisper.cpp). */
  voiceTranscriber() {
    if (this.calls?.transcriber) return this.calls.transcriber
    if (this.transcriber) return this.transcriber
    const vc = this.config?.voice || {}
    if (!(vc.groqApiKey || vc.geminiApiKey) && !fs.existsSync(whisperBinary())) return null // rien pour écouter
    this.transcriber = new Transcriber({
      mode: vc.stt || 'auto',
      groqKey: vc.groqApiKey || '',
      groqModel: vc.sttModel || 'whisper-large-v3-turbo',
      groqBaseUrl: vc.groqBaseUrl || undefined,
      geminiKey: vc.geminiApiKey || '',
      geminiModel: vc.geminiSttModel || 'gemini-transcribe-1',
      geminiBaseUrl: vc.geminiBaseUrl || undefined,
      whisperModel: vc.whisperModel || 'base',
      language: this.settings.get('callLanguage') || 'fr',
      log: this.log,
    })
    return this.transcriber
  }

  /** Réponse envoyée en note vocale (voix Piper -> OGG/Opus). -> false (envoi en texte) si trop long ou voix indisponible. */
  async sendVoiceNote(chat, text, options = {}) {
    if (cleanForSpeech(text).length > VOICE_NOTE_MAX_CHARS) return false
    try {
      const pcm = await this.voiceTts().synthesize(text, this.settings.get('voice') || 'femme')
      if (!pcm?.length) return false
      const audio = await this.voiceEncode(pcm, { ffmpegPath: this.config?.media?.ffmpegPath })
      if (!audio?.length) return false
      await this.wa.send(chat, { audio, mimetype: VOICE_NOTE_MIME, ptt: true }, options)
      return true
    } catch (err) {
      this.log.warn({ err: err?.message }, 'Note vocale en réponse impossible : envoi en texte')
      return false
    }
  }

  /**
   * Transcrit les notes vocales reçues (les 4 dernières pas encore écoutées) pour que l'IA les comprenne :
   * « [note vocale réf:a3f9c1 · 5 s] » devient « [note vocale transcrite · 5 s] Bonjour, tu peux… »
   * dans l'historique envoyé à l'IA et dans la mémoire de la discussion.
   */
  async seeVoiceNotes(ctx, history, toOwner = false) {
    if (this.settings.get('voiceNotes') === false) return history
    const rx = /^\[note vocale réf:([0-9a-f]+)/
    const todo = []
    for (let i = history.length - 1; i >= 0 && todo.length < 4; i--) {
      const e = history[i]
      const m = rx.exec(e.t || '')
      if (!m || e.r === 'bot') continue
      if (e.r === 'me' && !toOwner) continue // discussion avec un contact : on n'écoute que ses notes vocales
      todo.push({ i, ref: m[1], seconds: e.t.match(/ · (\d+) s\]/)?.[1] || '' })
    }
    if (!todo.length) return history
    const transcriber = this.voiceTranscriber()
    if (!transcriber) return history
    const ffmpegPath = this.config?.media?.ffmpegPath
    const seen = new Map()
    const worker = async (item) => {
      const media = this.medias.get(item.ref)
      if (!media || media.kind !== 'audio' || media.chat !== ctx.chat) return
      try {
        const raw = await this.wa.downloadMedia(media.msg)
        const pcm = await this.voiceDecode(raw, { ffmpegPath })
        const text = String((await transcriber.transcribe(pcm)) || '').trim()
        if (!text) return
        const seconds = Number(media.seconds) > 0 ? ` · ${Math.round(media.seconds)} s` : ''
        const entry = `[note vocale transcrite${seconds}] ${text}`
        this.memory.setVoiceText(ctx.chat, item.ref, entry)
        seen.set(item.i, entry)
      } catch (err) {
        this.log.warn({ err: err?.message }, 'Note vocale non transcrite')
      }
    }
    await Promise.all(todo.map(worker))
    return history.map((e, idx) => (seen.has(idx) ? { ...e, t: seen.get(idx) } : e))
  }

  /** Prévient quand l'IA activée par un contact (.ai) arrive au bout de sa durée. */
  async sweepTemp() {
    if (!this.wa.connected) return
    const done = new Set()
    for (const id of this.settings.sweepTemp()) {
      const chat = this.resolveAlias(id)
      if (done.has(chat)) continue
      done.add(chat)
      this.cancel(chat)
      const hint = this.settings.get('publicAi') ? ` Écris *${this.prefix}ai* pour la relancer.` : ''
      await this.wa.send(chat, { text: `⏱️ Fin de la session IA.${hint}` }).catch(() => {})
    }
  }

  /** Message dans ta discussion perso (« Moi »). */
  async notifyOwner(text) {
    const self = this.wa.selfJid()
    if (!self) return
    await this.wa.send(self, { text }).catch(() => {})
  }

  ownerName() {
    return this.settings.get('ownerName') || this.wa.me?.name || ''
  }

  isSelf(ids) {
    const mine = this.wa.myIds()
    return ids.some((id) => mine.includes(normalizeJid(id)))
  }

  // ---------- noms & alias (LID <-> numéro) ----------

  learnAlias(a, b) {
    const x = normalizeJid(a)
    const y = normalizeJid(b)
    const pair = isLidJid(x) && isPnJid(y) ? [x, y] : isLidJid(y) && isPnJid(x) ? [y, x] : null
    if (!pair) return
    const aliases = this.kv.get('aliases', {})
    if (aliases[pair[0]] === pair[1]) return
    aliases[pair[0]] = pair[1]
    const keys = Object.keys(aliases)
    if (keys.length > 1000) delete aliases[keys[0]]
    this.kv.set('aliases', aliases)
  }

  resolveAlias(id) {
    return (isLidJid(id) && this.kv.get('aliases', {})[id]) || id
  }

  setLabel(chat, name) {
    if (!chat || !name) return
    const labels = this.kv.get('labels', {})
    const value = String(name).slice(0, 60)
    if (labels[chat] === value) return
    labels[chat] = value
    const keys = Object.keys(labels)
    if (keys.length > 500) delete labels[keys[0]]
    this.kv.set('labels', labels)
  }

  label(chat) {
    if (!chat) return '?'
    if (this.isSelf([chat])) return 'Toi-même'
    const id = this.resolveAlias(chat)
    const labels = this.kv.get('labels', {})
    if (labels[id]) return labels[id]
    if (isGroupJid(id)) return 'Groupe'
    return jidToNumber(id)
  }

  activeModes(ids) {
    const out = []
    if (this.settings.isActive('meai', ids)) out.push('meai')
    if (this.settings.isActive('ai', ids)) out.push('ai')
    return out
  }

  activeList() {
    const { ai, meai, aai, aicall } = this.settings.activeChats()
    const dedupe = (ids) => [...new Set(ids.map((id) => this.resolveAlias(id)))]
    return { ai: dedupe(ai), meai: dedupe(meai), aai: dedupe(aai), aicall: dedupe(aicall) }
  }

  /** L'IA peut-elle répondre ? .aai (te répondre aussi à toi) exige .ai ou .meai actif dans la discussion. */
  canReply(ids, mode) {
    const modes = this.activeModes(ids)
    if (mode === 'aai') return modes.length > 0 && this.settings.isActive('aai', ids)
    return modes.includes(mode)
  }

  // ---------- menu : réponses attendues ----------

  setPending(chat, state) {
    this.pending.set(chat, { ...state, expires: Date.now() + PENDING_MS })
  }

  getPending(chat) {
    const p = this.pending.get(chat)
    if (!p) return null
    if (p.expires < Date.now()) {
      this.pending.delete(chat)
      return null
    }
    return p
  }

  clearPending(chat) {
    this.pending.delete(chat)
  }

  /** Où envoyer les réponses aux commandes : ta discussion perso si le mode discret est actif. */
  replyChat(ctx) {
    const self = this.wa.selfJid()
    return this.settings.get('discreet') && !ctx.self && self ? self : ctx.chat
  }

  async reply(ctx, text, { here = false, files = [] } = {}) {
    const target = here ? ctx.chat : this.replyChat(ctx)
    const redirected = target !== ctx.chat
    const body = redirected ? `📍 _${this.label(ctx.chat)}_\n${text}` : text
    const discreet = this.settings.get('discreet') && !ctx.self
    const options = !redirected && !discreet && ctx.msg ? { quoted: ctx.msg } : {}
    return this.sendAll(target, { text: body, files }, options).catch((err) => this.log.warn({ err: err?.message }, 'Envoi impossible'))
  }

  /** Texte (en plusieurs messages s'il est très long) puis fichiers ; seul le premier message cite. Renvoie le premier envoyé. */
  async sendAll(chat, { text = '', files = [] }, options = {}) {
    let opts = options
    let first
    for (const part of splitReply(text)) {
      const sent = await this.wa.send(chat, { text: part }, opts)
      first ??= sent
      opts = {}
    }
    for (const f of files || []) {
      const caption = f.truncated ? `⚠️ Fichier peut-être incomplet : la réponse a atteint la limite de longueur (${this.prefix}tokens).` : undefined
      const sent = await this.wa.send(chat, { document: f.content, mimetype: f.mimetype, fileName: f.name, ...(caption ? { caption } : {}) }, opts)
      first ??= sent
      opts = {}
    }
    return first
  }

  // ---------- réception ----------

  async onOpen({ firstLogin, sessionId } = {}) {
    if (!firstLogin || !sessionId) return
    const self = this.wa.selfJid()
    if (!self) return
    await sleep(3000)
    const name = this.settings.get('botName')
    const intro = [
      `✅ *${name} est connecté à ton WhatsApp !*`,
      '',
      'Le message suivant contient ton *SESSION_ID*. Garde-le secret : il donne accès à ton compte.',
      '👉 Colle-le dans le secret *SESSION_ID* de ton dépôt GitHub (Settings → Secrets and variables → Actions) pour que le bot se reconnecte tout seul après chaque redémarrage.',
      '',
      `Tape *${this.prefix}help* ici pour voir toutes les commandes (ou *${this.prefix}menu* pour le menu numéroté).`,
    ].join('\n')
    await this.wa.send(self, { text: intro }).catch(() => {})
    await this.wa.send(self, { text: sessionId }).catch(() => {})
  }

  async onUpsert({ messages, type } = {}) {
    if (type !== 'notify') return
    for (const msg of messages || []) {
      try {
        await this.onMessage(msg)
      } catch (err) {
        this.log.error({ err: err?.message, stack: err?.stack }, 'Erreur de traitement du message')
      }
    }
  }

  async onMessage(msg) {
    const key = msg?.key
    const remote = key?.remoteJid
    if (!remote || !msg.message) return
    if (remote === 'status@broadcast' || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) return
    if (this.wa.isBotMessage(key.id)) return // message envoyé par le bot lui-même
    const content = extractContent(msg.message)
    if (content.ignore) return

    this.learnAlias(remote, key.remoteJidAlt)
    const chat = this.resolveAlias(canonicalChat(remote, key.remoteJidAlt))
    const ids = chatIds(remote, key.remoteJidAlt, chat)
    const ctx = {
      msg,
      key,
      chat,
      ids,
      content,
      text: content.text,
      isGroup: isGroupJid(chat),
      self: this.isSelf(ids),
      fromMe: !!key.fromMe,
      fresh: Date.now() - timestampMs(msg.messageTimestamp) < FRESH_MS,
    }
    if (ctx.fromMe) await this.onOwnerMessage(ctx)
    else await this.onIncoming(ctx)
  }

  /** Message tapé par toi (depuis ton téléphone ou un autre appareil). */
  async onOwnerMessage(ctx) {
    const { text, chat } = ctx
    const p = this.prefix
    // Réponse « 1 » / « 2 » en citant une miniature de .song / .video
    if (text && !text.startsWith(p) && ctx.content?.contextInfo?.stanzaId && (await this.commands.handleReply?.(ctx))) return
    const pending = this.getPending(chat)
    if (pending && text && !text.startsWith(p)) {
      if (await this.commands.handlePending(ctx, pending)) return
    }
    if (text && text.startsWith(p) && text.length > p.length) {
      if (await this.commands.run(ctx)) return
    }
    const modes = this.activeModes(ctx.ids)
    if (!modes.length) return
    const image = this.rememberImage(ctx)
    const media = this.registerMedia(ctx)
    this.lastVoiceNote.set(chat, ctx.content?.type === 'audioMessage' && ctx.content?.media === 'note vocale')
    this.memory.add(chat, { r: 'me', text: media ? describeMedia(ctx.content, media) : describe(ctx.content), image, voice: media?.voiceNote ? media.ref : undefined })
    const wants = text || image || media?.triggers
    if (this.isQuiet()) return // plage silencieuse (.nuit) : message gardé en mémoire, aucune réponse
    // Dans ta discussion perso (« Moi ») avec .ai actif : tu discutes en privé avec ton IA
    if (ctx.self && modes.includes('ai') && wants && ctx.fresh) return this.schedule(ctx, 'ai', 0)
    this.cancel(chat) // tu as répondu toi-même : on annule la réponse automatique prévue
    // .aai : l'IA te répond aussi à toi, dans cette discussion (privée ou groupe)
    if (!ctx.self && wants && ctx.fresh && this.canReply(ctx.ids, 'aai')) this.schedule(ctx, 'aai')
  }

  /** Message reçu d'un contact ou d'un groupe. */
  async onIncoming(ctx) {
    const { chat, msg, key, content, isGroup } = ctx
    // .song / .video : accessibles à tout le monde, même sans IA active
    if (content.text) {
      const p = this.prefix
      if (!content.text.startsWith(p) && ctx.content?.contextInfo?.stanzaId && (await this.commands.handleReply?.(ctx))) return
      if (!content.text.startsWith(p)) {
        const pendingKey = this.commands.publicPendingKey(ctx)
        const pending = this.getPending(pendingKey)
        if (pending && (await this.commands.handlePublicPending(ctx, pending, pendingKey))) return
      }
      if (content.text.startsWith(p) && content.text.length > p.length && (await this.commands.runPublic(ctx))) return
    }
    const modes = this.activeModes(ctx.ids)
    if (!modes.length) return
    const mode = modes.includes('meai') ? 'meai' : 'ai'
    if (isGroup) this.learnAlias(key.participant, key.participantAlt)
    const sender = isGroup ? canonicalChat(key.participant, key.participantAlt) : chat
    const name = msg.pushName || (sender ? jidToNumber(sender) : 'Contact')
    if (!isGroup && msg.pushName) this.setLabel(chat, msg.pushName)
    const image = this.rememberImage(ctx)
    const media = this.registerMedia(ctx)
    this.memory.add(chat, { r: 'them', name, text: media ? describeMedia(content, media) : describe(content), image, voice: media?.voiceNote ? media.ref : undefined })
    this.lastIncoming.set(chat, msg)
    if (content.type === 'audioMessage') this.lastVoiceNote.set(chat, content.media === 'note vocale')
    else if (content.text) this.lastVoiceNote.set(chat, false)
    if (this.isQuiet()) return // plage silencieuse (.nuit) : message gardé en mémoire, aucune réponse
    if ((!content.text && !image && !media?.triggers) || !ctx.fresh) return // autre média sans texte : gardé en mémoire, pas de réponse
    if (
      isGroup &&
      this.settings.get('groupMode') === 'mention' &&
      !this.settings.isTemp(ctx.ids) &&
      !targetsMe(content.contextInfo, content.text, this.wa.myIds(), this.wa.me?.number)
    ) {
      return
    }
    this.schedule(ctx, mode)
  }

  // ---------- images et fichiers reçus ----------

  /**
   * Garde un fichier reçu (document, ou image envoyée comme document) : l'IA le lit seulement au moment de répondre.
   * Les images, vidéos et audios passent par registerMedia (IA de compréhension).
   * -> id du message, ou null (pas un fichier lisible, ou lecture désactivée).
   */
  rememberImage(ctx) {
    const type = ctx.content?.type
    if (!ctx.key?.id || type !== 'documentMessage') return null
    if (!this.settings.get('docs')) return null
    const node = unwrapMessage(ctx.msg.message)?.documentMessage
    if (mediaKind(type, node) && !/^image\//i.test(node?.mimetype || '')) return null // vidéo / audio : voir registerMedia
    const kind = /^image\//i.test(node?.mimetype || '') ? 'image' : 'doc'
    if (kind === 'image' && !this.settings.get('vision')) return null
    this.images.set(ctx.key.id, { msg: ctx.msg, caption: ctx.content.text || '', kind })
    return ctx.key.id
  }

  /**
   * Enregistre une image, vidéo ou note vocale reçue sous une référence courte (réf:a3f9c1) visible dans la mémoire :
   * l'IA par défaut la confie ensuite, à la demande, à l'IA de compréhension audio / vidéo / image.
   * -> { ref, kind, seconds, triggers, voiceNote } ou null.
   * triggers : le média seul déclenche une réponse (image ; note vocale dans « Moi », ou chez un contact si .ecoute on).
   */
  registerMedia(ctx) {
    if (!this.settings.get('vision') || !ctx.key?.id) return null
    const type = ctx.content?.type
    const node = unwrapMessage(ctx.msg.message)?.[type]
    const kind = mediaKind(type, node)
    if (!kind || (type === 'documentMessage' && kind === 'image')) return null // images en document : lues comme des fichiers
    const ref = crypto.randomBytes(3).toString('hex')
    const seconds = Number(node?.seconds) || 0
    const voiceNote = type === 'audioMessage' && !!node?.ptt
    this.medias.set(ref, { msg: ctx.msg, kind, chat: ctx.chat, seconds, mimetype: node?.mimetype || '', voiceNote })
    this.lastMedia.set(ctx.chat, ref)
    if (this.lastMedia.size > 300) this.lastMedia.delete(this.lastMedia.keys().next().value)
    const listen = voiceNote && this.settings.get('voiceNotes') !== false
    return { ref, kind, seconds, voiceNote, triggers: kind === 'image' || (kind === 'audio' && !!ctx.self) || (listen && this.voiceTranscriber() !== null) }
  }

  /** Décrit une image avec le modèle de vision. -> texte pour l'IA. */
  async describePicture(raw, mimetype, caption, ffmpeg) {
    const { image, mimetype: mime } = await fitImage(raw, mimetype, ffmpeg)
    const { text } = await this.ai.describeImage({ image, mimetype: mime, caption })
    return text ? `[image : ${text}]${caption ? ` ${caption}` : ''}` : ''
  }

  /** Lit un fichier reçu (PDF, texte, Word…). -> texte pour l'IA. */
  async readDocument({ msg, caption = '' }, ffmpeg) {
    const node = unwrapMessage(msg.message)?.documentMessage
    const name = node?.fileName || 'fichier'
    const size = Number(node?.fileLength) || 0
    const maxMb = this.config.docMaxMb || 30
    const fail = (error) => formatForAI({ fileName: name, size, result: { label: 'fichier', text: '', error }, caption })
    if (size > maxMb * 1048576) return fail(`trop volumineux pour être lu (maximum ${maxMb} Mo)`)
    const raw = await this.wa.downloadMedia(msg)
    const result = await readFile({ buffer: raw, mimetype: node?.mimetype, fileName: name, maxChars: this.config.docMaxChars || 60000 })
    if (result.kind === 'image') {
      if (!this.settings.get('vision')) return fail('image : la vision est désactivée')
      return (await this.describePicture(raw, node?.mimetype, caption, ffmpeg)) || fail('image illisible')
    }
    return formatForAI({ fileName: name, size: size || raw.length, result, caption })
  }

  /** Contenu complet d'un fichier joint à un message (sert à `.prompt` + fichier). */
  async readAttachmentFile(ctx) {
    const node = unwrapMessage(ctx.msg?.message)?.documentMessage
    if (!node) return null
    const raw = await this.wa.downloadMedia(ctx.msg)
    return readFile({ buffer: raw, mimetype: node.mimetype, fileName: node.fileName, maxChars: 5_000_000 })
  }

  /** Lit les images et fichiers récents pas encore vus (une tentative chacun) et remplace « [image] » / « [document] » par leur contenu. */
  async seeImages(ctx, history) {
    const todo = history.filter((e) => e.i && this.images.has(e.i)).slice(-ATTACHMENTS_PER_REPLY)
    if (!todo.length) return history
    const ffmpeg = await Promise.resolve(this.media?.ffmpeg?.()).catch(() => null)
    const seen = new Map()
    let next = 0
    const worker = async () => {
      while (next < todo.length) {
        const e = todo[next++]
        const item = this.images.get(e.i)
        if (!item) continue
        this.images.delete(e.i)
        try {
          const text =
            item.kind === 'doc'
              ? await this.readDocument(item, ffmpeg)
              : await this.describePicture(
                  await this.wa.downloadMedia(item.msg),
                  unwrapMessage(item.msg.message)?.imageMessage?.mimetype || unwrapMessage(item.msg.message)?.documentMessage?.mimetype,
                  item.caption,
                  ffmpeg,
                )
          if (!text) continue
          this.memory.setImageText(ctx.chat, e.i, text)
          seen.set(e.i, text)
        } catch (err) {
          await this.notifyError(err, ctx, item.kind === 'doc' ? 'Fichier non lu' : 'Image non analysée')
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(ATTACHMENT_PARALLEL, todo.length) }, worker))
    return history.map((e) => (seen.has(e.i) ? { ...e, t: seen.get(e.i) } : e))
  }

  // ---------- réponses de l'IA ----------

  schedule(ctx, mode, delaySec = this.settings.get('replyDelay')) {
    const { chat } = ctx
    clearTimeout(this.timers.get(chat))
    const ms = Math.max(0, Math.min(120, Number(delaySec) || 0)) * 1000
    this.timers.set(
      chat,
      setTimeout(() => {
        this.timers.delete(chat)
        this.respond(ctx, mode).catch((err) => this.log.error({ err: err?.message }, 'Erreur de réponse IA'))
      }, ms),
    )
  }

  cancel(chat) {
    clearTimeout(this.timers.get(chat))
    this.timers.delete(chat)
    this.again.delete(chat)
  }

  cancelAll() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.again.clear()
  }

  async chatInfo(ctx) {
    if (ctx.isGroup) {
      const meta = await this.wa.groupMetadata(ctx.chat)
      if (meta?.subject) this.setLabel(ctx.chat, meta.subject)
      return { isGroup: true, name: meta?.subject || this.label(ctx.chat) }
    }
    if (ctx.self) return { isGroup: false, self: true, name: this.ownerName() || 'toi' }
    return { isGroup: false, name: this.label(ctx.chat) }
  }

  /** Réaction de statut : ⚙️ pendant la réponse, retirée une fois répondue. */
  async react(ctx, text) {
    if (typeof this.wa.react !== 'function' || !ctx?.key?.id) return false
    try {
      return await this.wa.react(ctx.key.remoteJid || ctx.chat, ctx.key, text)
    } catch (err) {
      this.log.debug?.({ err: err?.message }, 'Réaction impossible')
      return false
    }
  }

  async respond(ctx, mode) {
    const { chat } = ctx
    if (this.busy.has(chat)) {
      this.again.set(chat, { ctx, mode })
      return
    }
    if (!this.wa.connected || !this.canReply(ctx.ids, mode)) return
    if (this.isQuiet()) return // plage silencieuse (.nuit) : aucune réponse
    let history = this.memory.get(chat)
    const last = history[history.length - 1]
    // On répond au dernier message : celui de l'interlocuteur, ou le tien (discussion « Moi » ou .aai)
    const toOwner = ctx.self || mode === 'aai'
    if (!last || last.r !== (toOwner ? 'me' : 'them')) return
    this.busy.add(chat)
    const gear = await this.react(ctx, '⚙️')
    // Raisonnement en direct : message modifié pendant que l'IA réfléchit, supprimé une fois la réponse envoyée (jamais en .meai)
    const live = mode !== 'meai' && this.settings.get('liveThinking') ? new LiveThinking({ wa: this.wa, chat, log: this.log }) : null
    try {
      await this.wa.presence(chat, 'composing')
      history = await this.seeImages(ctx, history)
      history = await this.seeVoiceNotes(ctx, history, toOwner)
      const info = await this.chatInfo(ctx)
      const perm = toOwner ? 'owner' : 'guest' // toi : tout est permis • un contact : commandes publiques, programmation dans sa discussion
      const res = await this.ai.reply({
        mode,
        history,
        chat: info,
        ownerName: this.ownerName(),
        tools: mode === 'meai' ? null : this.agent.tools(perm),
        specialists: mode === 'meai' ? null : this.specialistsFor(history, chat),
        onThinking: live ? (text) => live.update(text) : null,
      })
      const newer = this.memory.get(chat).filter((e) => e.ts > last.ts)
      if (!ctx.self && newer.some((e) => e.r === 'me')) return // tu as écrit entre-temps
      if (!this.canReply(ctx.ids, mode)) return // mode désactivé entre-temps
      let text = res.text
      let files = res.files || []
      // IA spécialisées : l'IA par défaut a rédigé le prompt, c'est l'IA de compréhension / de génération qui répond
      let special = null
      if (mode !== 'meai' && hasSpecialists(res)) {
        special = await this.runSpecialists(res, { ctx, chat, perm, live })
        text = special.text
        files = []
      }
      // Commandes et programmations demandées par l'IA : programmé tout de suite (récapitulatif ajouté au texte), commandes lancées après l'envoi
      let plan = null
      if (mode !== 'meai' && (res.cmds?.length || res.schedules?.length)) {
        plan = await this.agent.plan(res, { chat, ids: ctx.ids, isGroup: ctx.isGroup, perm, by: toOwner ? this.ownerName() : ctx.msg?.pushName || this.label(chat) })
        if (plan.lines.length) text = [text, ...plan.lines].filter(Boolean).join('\n\n')
      }
      if (mode === 'meai') await sleep(Math.min(4000, 500 + text.length * 25)) // temps de frappe réaliste
      if (text && mode !== 'meai' && this.settings.get('signature')) text += `\n\n_— ${this.settings.get('botName')} 🤖_`
      // .aai : l'IA cite ton message pour montrer qu'elle te répond à toi
      const quoted = mode === 'aai' ? ctx.msg : ctx.isGroup ? this.lastIncoming.get(chat) : undefined
      let opts = quoted ? { quoted } : {}
      for (const item of special?.media || []) {
        await this.wa.send(chat, item, opts)
        opts = {}
      }
      // Note vocale en réponse (.vocal) : voix Piper -> OGG/Opus ; repli en texte si trop long ou voix indisponible
      const replyMode = this.settings.get('voiceReply') || 'off'
      const wantVoice =
        !!text &&
        !files.length &&
        !(special?.media || []).length &&
        (replyMode === 'on' || (replyMode === 'auto' && !!this.lastVoiceNote.get(chat)))
      let sentVoice = false
      if (wantVoice) {
        sentVoice = await this.sendVoiceNote(chat, text, opts)
        if (sentVoice) opts = {}
      }
      if (!sentVoice) await this.sendAll(chat, { text, files }, opts)
      await live?.finish() // le raisonnement en direct disparaît dès que la réponse est partie
      this.memory.addAfter(chat, { r: 'bot', mode, text: [special ? special.memory : res.text, ...(res.tags || [])].filter(Boolean).join('\n'), files }, last.ts)
      if (plan) await plan.run()
    } catch (err) {
      await this.notifyError(err, ctx)
    } finally {
      await live?.finish() // idempotent : aussi en cas d'erreur ou de réponse annulée
      if (gear) await this.react(ctx, '')
      this.busy.delete(chat)
      await this.wa.presence(chat, 'paused')
      const next = this.again.get(chat)
      if (next) {
        this.again.delete(chat)
        this.schedule(next.ctx, next.mode, 0)
      }
    }
  }

  // ---------- IA spécialisées (compréhension audio / vidéo / image, génération) ----------

  /** Règles « IA spécialisées » à donner à l'IA par défaut (null : rien à proposer). */
  specialistsFor(history, chat) {
    const refs = new Set()
    for (const e of history.slice(-60)) for (const m of String(e.t || '').matchAll(/réf:([a-z0-9]+)/gi)) refs.add(m[1])
    const understand = this.settings.get('vision') && [...refs].some((r) => this.medias.get(r)?.chat === chat)
    const generate = !!this.settings.get('generation') && !!this.ai.generator?.configured
    return understand || generate ? { understand, generate } : null
  }

  /**
   * Exécute les demandes que l'IA par défaut a confiées aux IA spécialisées.
   * -> { text: réponse de l'IA de compréhension, media: [messages WhatsApp à envoyer], memory: texte gardé en mémoire }
   */
  async runSpecialists(res, { ctx, chat, perm, live }) {
    const texts = []
    const media = []
    const memory = []
    const owner = perm === 'owner'
    const fail = async (err, title, generic) => {
      await this.notifyError(err, ctx, title)
      const msg = err?.message || String(err)
      texts.push(owner ? `⚠️ ${msg}` : generic)
      memory.push(`[${title} : échec]`)
    }

    for (const u of res.understand || []) {
      try {
        const refs = [...new Set(u.refs)].slice(0, MEDIA_PER_ANALYSIS)
        if (!refs.length && this.lastMedia.get(chat)) refs.push(this.lastMedia.get(chat)) // référence oubliée : dernier média de la discussion
        const items = refs.map((r) => this.medias.get(r)).filter((m) => m && m.chat === chat)
        if (!items.length) {
          texts.push("Je n'ai plus accès à ce média (trop ancien, ou le bot a redémarré). Renvoie-le-moi et redemande-moi 🙏")
          memory.push('[média indisponible]')
          continue
        }
        const labels = [...new Set(items.map((m) => ({ image: 'de l’image', video: 'de la vidéo', audio: 'de l’audio' })[m.kind]))]
        live?.setStatus(`👁️ Analyse ${labels.join(' et ')} par l'IA de compréhension…`)
        await this.wa.presence(chat, 'composing')
        const ffmpeg = await Promise.resolve(this.media?.ffmpeg?.()).catch(() => null)
        const maxB64 = this.config.omniMaxMb > 0 ? Math.round(this.config.omniMaxMb * 1048576) : DEFAULT_MAX_B64
        const parts = []
        for (const item of items) {
          const raw = await this.wa.downloadMedia(item.msg)
          const prepared = await prepareForOmni({ kind: item.kind, buffer: raw, mimetype: item.mimetype, ffmpeg, maxB64: Math.round(maxB64 / items.length) })
          parts.push(prepared.part)
        }
        const answer = await this.ai.understand({ prompt: u.prompt, parts, ownerName: this.ownerName(), onThinking: live ? (t) => live.update(t) : null })
        texts.push(answer.text)
        memory.push(answer.text)
      } catch (err) {
        await fail(err, 'Compréhension du média', "Désolé, je n'ai pas réussi à analyser ce média. Tu peux réessayer ?")
      }
    }

    for (const g of res.generate || []) {
      const what = g.kind === 'image' ? 'image' : 'vidéo'
      try {
        if (!this.settings.get('generation') || !this.ai.generator?.configured) throw new Error('La génération d’images et de vidéos est désactivée (.generation on pour la réactiver).')
        const wait = GUEST_GENERATION_COOLDOWN_MS - (Date.now() - (this.generatedAt.get(chat) || 0))
        if (!owner && wait > 0) {
          texts.push(`⏳ Une génération vient de se terminer : réessaie dans ${Math.ceil(wait / 1000)} s.`)
          memory.push('[génération refusée : trop rapprochée]')
          continue
        }
        this.generatedAt.set(chat, Date.now())
        live?.setStatus(g.kind === 'image' ? "🎨 Génération de l'image par l'IA de génération…" : '🎬 Génération de la vidéo par l’IA de génération… (jusqu’à quelques minutes)')
        await this.wa.presence(chat, g.kind === 'image' ? 'composing' : 'recording')
        const out = await this.ai.generate({ kind: g.kind, prompt: g.prompt, ratio: g.ratio, seconds: g.seconds })
        if (g.kind === 'image') {
          media.push({ image: out.buffer, mimetype: out.mimetype })
        } else {
          const ffmpeg = await Promise.resolve(this.media?.ffmpeg?.()).catch(() => null)
          const video = await toWhatsAppVideo(out.buffer, ffmpeg)
          media.push(video.converted ? { video: video.buffer, mimetype: 'video/mp4' } : { document: video.buffer, mimetype: 'video/mp4', fileName: 'video.mp4' })
        }
        memory.push(`[${what} générée et envoyée]`)
      } catch (err) {
        await fail(err, `Génération ${what === 'image' ? "de l'image" : 'de la vidéo'}`, `Désolé, je n'ai pas réussi à générer ${what === 'image' ? "l'image" : 'la vidéo'}. Tu peux réessayer ?`)
      }
    }

    return { text: texts.filter(Boolean).join('\n\n'), media, memory: memory.filter(Boolean).join('\n') }
  }

  /** Les erreurs sont envoyées dans TA discussion perso, jamais à ton interlocuteur. */
  async notifyError(err, ctx, title = 'Réponse IA impossible') {
    const message = err?.message || String(err)
    this.log.warn({ err: message }, title)
    const key = message.slice(0, 80)
    if (Date.now() - (this.errorNotified.get(key) || 0) < 10 * 60_000) return
    this.errorNotified.set(key, Date.now())
    const self = this.wa.selfJid()
    if (!self) return
    await this.wa.send(self, { text: `⚠️ *${title}* (${this.label(ctx.chat)})\n${message}` }).catch(() => {})
  }
}
