import { config } from './config.js'
import { DEFAULT_VOICE } from './voice/voices.js'

const DEFAULTS_VERSION = 5
// Anciennes valeurs par défaut : mises à jour une seule fois, sans toucher aux choix explicites.
const LEGACY_DEFAULTS = {
  model: 'nvidia/nemotron-3-ultra-550b-a55b',
  maxTokens: 1024,
  memory: 20,
}

// Valeurs par défaut de la version 2 (remplacées une seule fois, sans toucher aux choix explicites)
const LEGACY_DEFAULTS_V2 = {
  model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  visionModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
}

// Ancien modèle d'appel par défaut (v4, NVIDIA) remplacé en v5 par Z.ai GLM Flash (gratuit, sans NVIDIA)
const LEGACY_DEFAULTS_V4 = {
  callModel: 'nvidia/nemotron-3.5-lightning-30b-a3b',
}

export const DEFAULT_SETTINGS = () => ({
  defaultsVersion: DEFAULTS_VERSION,
  botName: config.botName || 'Nova',
  ownerName: config.ownerName || '',
  personality: 'amical, drôle, naturel et serviable',
  customPrompt: '',
  model: config.nvidiaModel,
  visionModel: config.nvidiaVisionModel,
  vision: true, // l'IA regarde les images reçues
  temperature: 0.7,
  maxTokens: 0, // 0 = illimité (aucune limite envoyée au modèle)
  memory: 500,
  replyDelay: 2,
  groupMode: 'all', // 'all' = répond à tout | 'mention' = seulement si on te mentionne / te répond
  signature: false,
  discreet: true,
  reasoning: false,
  liveThinking: true, // raisonnement affiché en direct (message modifié en temps réel, puis supprimé quand la réponse arrive)
  generation: true, // l'IA peut générer des images et des vidéos (IA de génération)
  docs: true, // l'IA lit les fichiers reçus (PDF, Word, texte, .md, .env…)
  web: true, // l'IA peut chercher sur Internet (gratuit, sans clé, avec tous les modèles)
  publicAi: false, // un contact peut écrire .ai pour activer l'IA quelques minutes (max 1 h) dans sa discussion
  publicAiMax: 60, // durée maximale de cette activation, en minutes (jamais plus de 60)
  publicProgram: true, // les contacts peuvent utiliser .program / .programai dans leur discussion
  voice: DEFAULT_VOICE, // voix de l'IA au téléphone (femme, homme, alien, robot…)
  callLanguage: config.voice?.language || 'fr', // langue parlée pendant les appels (fr par défaut : whisper se trompait en auto)
  callModel: config.voice?.model || 'zai/glm-4.7-flash', // modèle rapide des appels ('' = même modèle que le chat)
  callSilenceMs: config.voice?.silenceMs || 600, // silence qui marque la fin d'une phrase au téléphone
  callGreeting: true, // l'IA dit bonjour en décrochant / en appelant
  callBargeIn: true, // on peut couper la parole à l'IA pendant qu'elle parle
  callTranscript: true, // envoie dans « Moi » la transcription complète de chaque appel IA (question + réponse)
  voiceReply: 'off', // notes vocales en réponse dans les discussions : 'off' | 'auto' (comme toi) | 'on' (toujours)
  voiceNotes: true, // écoute et transcrit les notes vocales reçues pour que l'IA les comprenne et y réponde
  quietHours: '', // plage silencieuse (ex : '22h-8h') : ni réponse aux messages ni appels décrochés
})

export const PUBLIC_AI_HARD_MAX = 60

/** Réglages de l'IA + conversations où .ai / .meai / .aai sont actifs (persistés dans le KVStore). */
export class Settings {
  constructor(kv) {
    this.kv = kv
    const saved = kv.get('settings') || {}
    this.data = { ...DEFAULT_SETTINGS(), ...saved }
    this.#migrate(saved)
    this.aiChats = new Set(kv.get('aiChats') || [])
    this.meaiChats = new Set(kv.get('meaiChats') || [])
    this.aaiChats = new Set(kv.get('aaiChats') || []) // .aai : l'IA te répond aussi à toi
    this.aiCallChats = new Set(kv.get('aiCallChats') || []) // .autoaicall : l'IA répond aux appels entrants
  }

  get(key) {
    return this.data[key]
  }

  set(key, value) {
    this.data[key] = value
    this.save()
  }

  update(patch) {
    Object.assign(this.data, patch)
    this.save()
  }

  save() {
    this.kv.set('settings', { ...this.data })
  }

  reset() {
    this.data = DEFAULT_SETTINGS()
    this.save()
  }

  all() {
    return { ...this.data }
  }

  /** Passe les anciennes valeurs par défaut aux nouvelles (une seule fois). */
  #migrate(saved) {
    if (saved.defaultsVersion === DEFAULTS_VERSION) return
    const d = DEFAULT_SETTINGS()
    if (saved.model === LEGACY_DEFAULTS.model) this.data.model = d.model
    if (saved.maxTokens === LEGACY_DEFAULTS.maxTokens) this.data.maxTokens = d.maxTokens
    if (saved.memory === LEGACY_DEFAULTS.memory) this.data.memory = d.memory
    // v3 : IA par défaut = Nemotron 3 Ultra, IA de compréhension (audio / vidéo / image) = Nemotron 3 Nano Omni
    if (saved.defaultsVersion !== 3) {
      if (saved.model === LEGACY_DEFAULTS_V2.model) this.data.model = d.model
      if (saved.visionModel === LEGACY_DEFAULTS_V2.visionModel) this.data.visionModel = d.visionModel
    }
    // v4 : transcription forcée en français (l'auto-détection whisper confondait les phrases courtes avec du turc)
    if ((saved.defaultsVersion ?? 0) < 4 && (!saved.callLanguage || saved.callLanguage === 'auto')) {
      this.data.callLanguage = 'fr'
    }
    // v5 : appels vocaux 100 % gratuits sans NVIDIA (IA Z.ai GLM Flash, écoute Groq / Gemini)
    if ((saved.defaultsVersion ?? 0) < 5) {
      // '' = ancien « comme le chat » (NVIDIA) : on l'envoie aussi vers le modèle d'appel gratuit
      if (saved.callModel === undefined || saved.callModel === '' || saved.callModel === LEGACY_DEFAULTS_V4.callModel) {
        this.data.callModel = d.callModel
      }
    }
    this.data.defaultsVersion = DEFAULTS_VERSION
    if (Object.keys(saved).length) this.save()
  }

  #set(mode) {
    if (mode === 'meai') return this.meaiChats
    if (mode === 'aai') return this.aaiChats
    if (mode === 'aicall') return this.aiCallChats
    return this.aiChats
  }

  #persist(mode) {
    const key = mode === 'meai' ? 'meaiChats' : mode === 'aai' ? 'aaiChats' : mode === 'aicall' ? 'aiCallChats' : 'aiChats'
    this.kv.set(key, [...this.#set(mode)])
  }

  /**
   * ids = toutes les formes connues de la conversation (JID numéro + JID LID).
   * Pour « ai », une activation temporaire demandée par un contact (.ai) compte aussi (sauf temp: false).
   */
  isActive(mode, ids, { temp = true } = {}) {
    const set = this.#set(mode)
    if (ids.some((id) => id && set.has(id))) return true
    return mode === 'ai' && temp && this.tempExpiry(ids) > 0
  }

  // ---------- activation temporaire (un contact écrit .ai) ----------

  /** Fin (ms) de l'activation temporaire de cette discussion, ou 0 si aucune / expirée. */
  tempExpiry(ids, now = Date.now()) {
    const temp = this.kv.get('tempAi', {})
    return Math.max(0, ...ids.map((id) => (id && temp[id] > now ? temp[id] : 0)))
  }

  isTemp(ids) {
    return this.tempExpiry(ids) > 0
  }

  setTemp(ids, expiresAt) {
    const temp = { ...this.kv.get('tempAi', {}) }
    for (const id of ids) if (id) temp[id] = expiresAt
    this.kv.set('tempAi', temp)
  }

  clearTemp(ids) {
    const temp = { ...this.kv.get('tempAi', {}) }
    let changed = false
    for (const id of ids) if (id && id in temp) (delete temp[id], (changed = true))
    if (changed) this.kv.set('tempAi', temp)
    return changed
  }

  /** Retire les activations expirées -> liste des discussions qui viennent de s'arrêter. */
  sweepTemp(now = Date.now()) {
    const temp = this.kv.get('tempAi', {})
    const expired = Object.keys(temp).filter((id) => !(temp[id] > now))
    if (!expired.length) return []
    const rest = { ...temp }
    for (const id of expired) delete rest[id]
    this.kv.set('tempAi', Object.keys(rest).length ? rest : null)
    return expired
  }

  tempList(now = Date.now()) {
    return Object.entries(this.kv.get('tempAi', {})).filter(([, until]) => until > now)
  }

  setActive(mode, ids, on) {
    if (mode === 'ai') this.clearTemp(ids) // l'activation du propriétaire remplace (ou coupe) celle d'un contact
    const set = this.#set(mode)
    for (const id of ids) {
      if (!id) continue
      if (on) set.add(id)
      else set.delete(id)
    }
    this.#persist(mode)
  }

  clearMode(mode) {
    if (mode === 'ai') this.kv.set('tempAi', null)
    this.#set(mode).clear()
    this.#persist(mode)
  }

  /** L'IA répond-elle automatiquement aux appels entrants de cette discussion ? */
  isCallEnabled(ids) {
    return ids.some((id) => id && this.aiCallChats.has(id))
  }

  activeChats() {
    return { ai: [...this.aiChats], meai: [...this.meaiChats], aai: [...this.aaiChats], aicall: [...this.aiCallChats] }
  }
}
