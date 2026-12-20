/**
 * Reconnaissance vocale (parole -> texte) pour les appels : gratuite, sans NVIDIA, et rapide.
 *  - « groq »   : Whisper large-v3-turbo de Groq (GROQ_API_KEY) — ~0,3 à 1 s, très précis en français
 *                 (offre gratuite : 10 requêtes/min, 100/jour, 7 200 s d'audio/jour)
 *  - « gemini » : Gemini Transcribe 1 de Google (GEMINI_API_KEY) — secours gratuit (30/min, 300/jour)
 *  - « local »  : whisper.cpp hors ligne (aucune clé, aucun quota ; plus lent : ~1,7 s)
 *  - « auto »   (défaut) : Groq puis Gemini puis local — bascule automatique si quota, panne ou erreur.
 *  - « api »    (ancien) : modèle audio NVIDIA du chat, puis Groq, Gemini, local.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '../media/tools.js'
import { hasSpeech, wavFromPcm, pcmDurationMs } from './audio.js'
import { ensureWhisper, ensureWhisperModel, whisperBinary, whisperModelPath, normalizeWhisperSize } from './tools.js'

const THREADS = Math.max(2, Math.min(8, os.cpus()?.length || 4))

const GROQ_STT_URL = 'https://api.groq.com/openai/v1'
const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta'
export const GROQ_STT_MODEL = 'whisper-large-v3-turbo'
export const GEMINI_STT_MODEL = 'gemini-transcribe-1'

// Codes de langue BCP-47 attendus par Gemini Transcribe (fr-FR…) ; Whisper attend le code court (fr…)
const BCP47 = { fr: ['fr-FR'], en: ['en-US'], es: ['es-ES'], de: ['de-DE'], it: ['it-IT'], pt: ['pt-PT'], nl: ['nl-NL'], ar: ['ar-SA'] }

function cleanTranscript(text) {
  return String(text ?? '')
    .replace(/\[[^\]]*\]/g, ' ') // [Musique], [Silence], [BLANK_AUDIO]…
    .replace(/\([^)]{0,30}\)/g, ' ')
    .replace(/sous-titres?\s+r[ée]alis[ée]s?\s+par[^.]*(?:amara\.org)?/gi, ' ') // hallucinations classiques de Whisper
    .replace(/^\s*(?:transcription|texte)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Transcriptions trop courtes/bruitées = rien d'audible. */
function isNoise(text) {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim()
  if (!t) return true
  if (['silence', 'musique', 'music', 'applaudissements', 'rires', 'blank audio', 'sous-titres'].includes(t)) return true
  if (/^(.)\1{2,}$/.test(t.replace(/ /g, ''))) return true
  return false
}

const French = 'fr'

/** Langue de transcription : par défaut le français (whisper « auto » se trompait de langue sur les phrases courtes). */
export function sttLanguage(language) {
  const l = String(language ?? '').trim().toLowerCase()
  return !l || l === 'auto' ? French : l
}

function sttError(message, { status = 0, config = false } = {}) {
  const err = new Error(message)
  err.status = status
  if (config) err.kind = 'config'
  return err
}

function httpDetail(raw) {
  let detail = raw
  try {
    const j = JSON.parse(raw)
    detail = j.error?.message || j.message || j.detail || raw
  } catch {}
  return String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 200)
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** Arguments whisper.cpp : langue forcée (fr par défaut) pour ne plus inventer du turc / de l'anglais. */
export function whisperArgs({ modelPath, wav, language = 'fr', threads = THREADS }) {
  return ['-m', modelPath, '-f', wav, '-l', sttLanguage(language), '-t', String(threads), '-nt', '-np', '-sns', '-bs', '1', '-bo', '1']
}

/** Transcription hors ligne avec whisper.cpp. `pcm` : s16le mono 16 kHz. */
export async function localTranscribe(pcm, { model = 'base', language = 'fr', log, timeoutMs = 90_000 } = {}) {
  if (!pcm?.length) return ''
  const [bin, modelPath] = await Promise.all([ensureWhisper({ log }), ensureWhisperModel(model, { log })])
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wa-stt-'))
  const wav = path.join(dir, 'input.wav')
  try {
    await fsp.writeFile(wav, wavFromPcm(pcm))
    const args = whisperArgs({ modelPath, wav, language })
    const res = await runProcess(bin, args, { timeoutMs, maxOutput: 1024 * 1024 })
    if (res.timedOut) throw new Error('Transcription hors ligne trop lente (délai dépassé).')
    if (res.code !== 0) throw new Error(`whisper.cpp a échoué (code ${res.code})`)
    // whisper-cli écrit parfois les infos sur stdout ; on garde les lignes utiles
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^(whisper_|system_info|main:|ggml_|load_backend|read_audio_data)/i.test(l))
    const text = cleanTranscript(lines.join(' '))
    return isNoise(text) ? '' : text
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Transcription Groq (Whisper large-v3-turbo) : gratuit, très rapide et précis en français.
 * `pcm` : s16le mono 16 kHz. Renvoie le texte (ou '' si silence/bruit).
 */
export async function groqTranscribe(pcm, { apiKey, model = GROQ_STT_MODEL, language = 'fr', baseUrl = GROQ_STT_URL, signal = null, timeoutMs = 12_000, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) throw sttError('GROQ_API_KEY manquante', { config: true })
  if (!pcm?.length) return ''
  const form = new FormData()
  form.append('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'appel.wav')
  form.append('model', model)
  form.append('language', sttLanguage(language))
  form.append('response_format', 'json')
  form.append('temperature', '0')
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: withTimeout(signal, timeoutMs),
  })
  const raw = await res.text().catch(() => '')
  if (!res.ok) throw sttError(`Groq a refusé l'audio (${res.status}) : ${httpDetail(raw)}`, { status: res.status })
  let text = raw
  try {
    text = JSON.parse(raw)?.text ?? ''
  } catch {}
  text = cleanTranscript(text)
  return isNoise(text) ? '' : text
}

/**
 * Transcription Gemini Transcribe 1 (Google AI Studio) : secours gratuit de Groq.
 * L'audio PCM 16 kHz est envoyé tel quel (inlineData audio/l16, sans WAV ni ffmpeg).
 */
export async function geminiTranscribe(pcm, { apiKey, model = GEMINI_STT_MODEL, language = 'fr', baseUrl = GEMINI_API_URL, signal = null, timeoutMs = 15_000, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) throw sttError('GEMINI_API_KEY manquante', { config: true })
  if (!pcm?.length) return ''
  const lang = sttLanguage(language)
  const body = {
    contents: [{ parts: [{ inlineData: { mimeType: 'audio/wav', data: wavFromPcm(pcm).toString('base64') } }] }],
    generationConfig: { audioTranscriptionConfig: { languageCodes: BCP47[lang] || [lang] } },
  }
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: withTimeout(signal, timeoutMs),
  })
  const raw = await res.text().catch(() => '')
  if (!res.ok) throw sttError(`Gemini a refusé l'audio (${res.status}) : ${httpDetail(raw)}`, { status: res.status })
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {}
  if (data?.error) throw sttError(`Gemini : ${data.error.message || data.error.status || 'erreur'}`, { status: Number(data.error.code) || 0 })
  const parts = data?.candidates?.[0]?.content?.parts || []
  const text = cleanTranscript(parts.map((p) => (p?.thought ? '' : p?.text || '')).join(' '))
  return isNoise(text) ? '' : text
}

/** Transcription via le modèle audio NVIDIA (ancien mode « api », gardé pour compatibilité). */
export async function apiTranscribe(pcm, { client, model, language = 'fr', timeoutMs = 30_000 } = {}) {
  if (!client?.chat) throw sttError('Client IA indisponible pour la transcription API.')
  if (!pcm?.length) return ''
  const b64 = wavFromPcm(pcm).toString('base64')
  const lang =
    sttLanguage(language) === French
      ? ' La langue parlée est le français : transcris en français, sans traduire.'
      : ` La langue parlée est : ${sttLanguage(language)}.`
  const res = await client.chat({
    model,
    messages: [
      {
        role: 'system',
        content:
          "Tu es un moteur de transcription vocale automatique. Transcris mot pour mot ce que dit la personne, dans sa langue d'origine, sans rien ajouter, sans commentaire et sans guillemets. Si l'audio est vide, du silence ou seulement du bruit, réponds exactement : (silence).",
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: `Transcris cet audio.${lang}` },
          { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${b64}` } },
        ],
      },
    ],
    temperature: 0.1,
    maxTokens: 500,
    reasoning: false,
    retries: 1,
    timeoutMs,
  })
  let text = cleanTranscript(res.text)
  text = text.replace(/^\(silence\)$/i, '').trim()
  return isNoise(text) ? '' : text
}

/** Mode de transcription normalisé : auto (défaut) | groq | gemini | local | api (NVIDIA puis secours). */
export function normalizeSttMode(mode) {
  const m = String(mode ?? '').trim().toLowerCase()
  if (['groq', 'gemini', 'local', 'api'].includes(m)) return m
  return 'auto'
}

// Durée pendant laquelle un fournisseur en échec est évité (quota : 10 min ; panne passagère : 1 min)
const DOWN_QUOTA_MS = 10 * 60_000
const DOWN_TEMP_MS = 60_000

/**
 * Transcription des appels : choisit le fournisseur et bascule automatiquement en cas de problème.
 * Les fournisseurs cloud gratuits (Groq puis Gemini) passent avant whisper.cpp hors ligne.
 */
export class Transcriber {
  constructor({
    mode = 'auto',
    client = null, // NvidiaClient du chat (ancien mode « api » uniquement)
    model = '', // modèle NVIDIA (ancien mode « api »)
    apiKey = '', // clé Groq (compatibilité : ancien paramètre)
    groqKey = '',
    groqModel = GROQ_STT_MODEL,
    groqBaseUrl = GROQ_STT_URL,
    geminiKey = '',
    geminiModel = GEMINI_STT_MODEL,
    geminiBaseUrl = GEMINI_API_URL,
    whisperModel = 'base',
    language = 'fr',
    log,
    fetchImpl,
    localTranscribe: localFn = null, // injectable pour les tests
  } = {}) {
    this.mode = normalizeSttMode(mode)
    this.nvidia = client
    this.model = model
    this.groqKey = groqKey || apiKey || ''
    this.groqModel = groqModel || GROQ_STT_MODEL
    this.groqBaseUrl = groqBaseUrl || GROQ_STT_URL
    this.geminiKey = geminiKey || ''
    this.geminiModel = geminiModel || GEMINI_STT_MODEL
    this.geminiBaseUrl = geminiBaseUrl || GEMINI_API_URL
    this.fetchImpl = fetchImpl
    this._local = localFn || localTranscribe
    this.whisperModel = normalizeWhisperSize(whisperModel)
    this.language = sttLanguage(language)
    this.log = log
    this.downUntil = { groq: 0, gemini: 0, nvidia: 0 }
    this.lastProvider = ''
  }

  #available(p) {
    if (p === 'groq') return !!this.groqKey
    if (p === 'gemini') return !!this.geminiKey
    if (p === 'nvidia') return !!this.nvidia?.configured
    return true
  }

  #isDown(p) {
    if (p === 'local') return false
    return Date.now() < (this.downUntil[p] || 0)
  }

  #markDown(p, err) {
    if (p === 'local') return
    const status = Number(err?.status)
    // quota, clé refusée ou modèle inexistant : inutile de réessayer tout de suite ; panne réseau ou timeout : pause courte
    const long = status === 400 || status === 401 || status === 402 || status === 403 || status === 404 || status === 429 || err?.kind === 'config'
    this.downUntil[p] = Date.now() + (long ? DOWN_QUOTA_MS : DOWN_TEMP_MS)
  }

  /** Ordre d'essai des fournisseurs pour ce mode (seuls ceux disponibles et pas en échec sont gardés). */
  providers() {
    const m = this.mode
    let order
    if (m === 'local') order = ['local']
    else if (m === 'groq') order = ['groq', 'local']
    else if (m === 'gemini') order = ['gemini', 'local']
    else if (m === 'api') order = ['nvidia', 'groq', 'gemini', 'local']
    else order = ['groq', 'gemini', 'local'] // auto : gratuits d'abord, hors ligne en dernier recours
    const avail = order.filter((p) => this.#available(p))
    const ready = avail.filter((p) => !this.#isDown(p))
    return ready.length ? ready : avail.length ? avail : ['local']
  }

  /** Fournisseur utilisé pour la dernière transcription réussie (journal / diagnostic). */
  get provider() {
    return this.lastProvider
  }

  async transcribe(pcm) {
    if (!pcm?.length) return ''
    if (pcmDurationMs(pcm) < 250) return ''
    if (!hasSpeech(pcm, { threshold: 0.01 })) return ''
    const order = this.providers()
    let lastErr = null
    for (const p of order) {
      if (this.#isDown(p)) continue
      try {
        let text
        if (p === 'groq') {
          text = await groqTranscribe(pcm, {
            apiKey: this.groqKey,
            model: this.groqModel,
            baseUrl: this.groqBaseUrl,
            language: this.language,
            fetchImpl: this.fetchImpl,
          })
        } else if (p === 'gemini') {
          text = await geminiTranscribe(pcm, {
            apiKey: this.geminiKey,
            model: this.geminiModel,
            baseUrl: this.geminiBaseUrl,
            language: this.language,
            fetchImpl: this.fetchImpl,
          })
        } else if (p === 'nvidia') {
          text = await apiTranscribe(pcm, { client: this.nvidia, model: this.model, language: this.language })
        } else {
          text = await this._local(pcm, { model: this.whisperModel, language: this.language, log: this.log })
        }
        this.lastProvider = p
        return text
      } catch (err) {
        lastErr = err
        this.#markDown(p, err)
        const next = order[order.indexOf(p) + 1]
        this.log?.warn?.({ provider: p, next: next || null, err: err?.message }, 'Reconnaissance vocale : fournisseur indisponible, bascule sur le suivant')
      }
    }
    if (lastErr) this.log?.warn?.({ err: lastErr?.message }, 'Reconnaissance vocale impossible')
    return ''
  }
}

export { whisperBinary, whisperModelPath }
