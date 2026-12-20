/**
 * Reconnaissance vocale (parole -> texte) pour les appels :
 *  - « local » (défaut) : whisper.cpp hors ligne, gratuit et illimité (binaire + modèle téléchargés une fois)
 *  - « api » : le modèle audio NVIDIA (VOICE_STT_MODEL, par défaut l'IA de compréhension) — rapide et précis
 *    quand la clé NVIDIA y a accès ; bascule automatiquement en local en cas d'erreur.
 *  - « auto » : essaie l'API d'abord, puis le local.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '../media/tools.js'
import { hasSpeech, wavFromPcm, pcmDurationMs } from './audio.js'
import { ensureWhisper, ensureWhisperModel, whisperBinary, whisperModelPath, normalizeWhisperSize } from './tools.js'

const THREADS = Math.max(2, Math.min(8, os.cpus()?.length || 4))

function cleanTranscript(text) {
  return String(text ?? '')
    .replace(/\[[^\]]*\]/g, ' ') // [Musique], [Silence], [BLANK_AUDIO]…
    .replace(/\([^)]{0,30}\)/g, ' ')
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

/** Transcription via le modèle audio NVIDIA (chat compatible OpenAI avec audio_url). */
export async function apiTranscribe(pcm, { client, model, language = 'fr', timeoutMs = 30_000 } = {}) {
  if (!client?.chat) throw new Error('Client IA indisponible pour la transcription API.')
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
    retries: 1, // pas 6 s de nouvelles tentatives avant de basculer sur whisper.cpp
    timeoutMs,
  })
  let text = cleanTranscript(res.text)
  text = text.replace(/^\(silence\)$/i, '').trim()
  return isNoise(text) ? '' : text
}

/**
 * Transcription des appels avec choix du fournisseur (local / api / auto).
 * Le mode « auto » tente l'API puis retombe sur le local.
 */
export class Transcriber {
  constructor({ mode = 'local', client = null, model = '', whisperModel = 'base', language = 'fr', log } = {}) {
    this.mode = String(mode || 'local').toLowerCase()
    this.client = client
    this.model = model
    this.whisperModel = normalizeWhisperSize(whisperModel)
    this.language = sttLanguage(language)
    this.log = log
    this._apiBrokenUntil = 0
  }

  async transcribe(pcm) {
    const ms = pcmDurationMs(pcm)
    if (ms < 250) return ''
    if (!hasSpeech(pcm, { threshold: 0.01 })) return ''
    const wantApi = this.mode === 'api' || this.mode === 'auto'
    if (wantApi && this.client?.configured && Date.now() > this._apiBrokenUntil) {
      try {
        const text = await apiTranscribe(pcm, { client: this.client, model: this.model, language: this.language })
        return text
      } catch (err) {
        this.log?.warn?.({ err: err?.message }, 'Transcription API indisponible : passage en reconnaissance hors ligne')
        this._apiBrokenUntil = Date.now() + 10 * 60_000 // on ne réessaie pas l'API à chaque phrase pendant 10 min
      }
    }
    return localTranscribe(pcm, { model: this.whisperModel, language: this.language, log: this.log })
  }
}

export { whisperBinary, whisperModelPath }
