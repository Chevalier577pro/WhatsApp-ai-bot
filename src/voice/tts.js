/**
 * Synthèse vocale locale (Piper) : texte -> PCM s16le mono 16 kHz, prêt à être joué dans l'appel WhatsApp.
 * 100 % gratuit et illimité, fonctionne hors ligne. Les effets (alien, robot…) passent par ffmpeg,
 * avec un repli JavaScript si ffmpeg n'est pas installé.
 */
import { spawn } from 'node:child_process'
import { runProcess, findFfmpeg } from '../media/tools.js'
import { ensurePiper, ensureVoiceModel } from './tools.js'
import { voicePreset, voiceKey, PIPER_MODELS } from './voices.js'
import { resamplePcm16, applyFallbackEffect, fallbackEffectName, rms } from './audio.js'

/** Nettoie le texte pour la lecture à voix haute (pas de markdown, d'URL, d'emojis…). */
export function cleanForSpeech(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[([^\]]{0,60})\]/g, ' $1 ')
    .replace(/[*_~`#|>]+/g, ' ')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s*&\s*/g, ' et ')
    .replace(/\s*\+\s*/g, ' plus ')
    .replace(/\s*=\s*/g, ' égal ')
    .replace(/%/g, ' pour cent ')
    .replace(/€/g, ' euros ')
    .replace(/\$/g, ' dollars ')
    .replace(/[«»"“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Découpe un texte en morceaux courts (phrases) : la voix commence à parler plus vite. */
export function splitForSpeech(text, maxLen = 240) {
  const clean = cleanForSpeech(text)
  if (!clean) return []
  const parts = clean
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const out = []
  let cur = ''
  const pushChunk = (s) => {
    if (!s) return
    if (s.length <= maxLen) {
      out.push(s)
      return
    }
    // coupe aux virgules / espaces
    let rest = s
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf(', ', maxLen)
      if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen)
      if (cut < maxLen * 0.4) cut = maxLen
      out.push(rest.slice(0, cut + 1).trim())
      rest = rest.slice(cut + 1).trim()
    }
    if (rest) out.push(rest)
  }
  for (const p of parts) {
    if (!cur) cur = p
    else if (cur.length + 1 + p.length <= maxLen) cur += ` ${p}`
    else {
      pushChunk(cur)
      cur = p
    }
  }
  if (cur) pushChunk(cur)
  return out.filter((s) => /[\p{L}\p{N}]/u.test(s))
}

/** Lance Piper et renvoie le PCM brut (s16le, mono, au taux du modèle). */
export function runPiper(bin, modelPath, speaker, text, { timeoutMs = 40_000 } = {}) {
  return new Promise((resolve, reject) => {
    const dir = bin.replace(/[\\/][^\\/]+$/, '')
    const args = ['-m', modelPath, '-c', `${modelPath}.json`, '--output_raw', '-q', '--espeak_data', `${dir}/espeak-ng-data`]
    if (Number(speaker) > 0) args.push('-s', String(Number(speaker)))
    let child
    try {
      child = spawn(bin, args, { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      reject(err)
      return
    }
    const chunks = []
    let size = 0
    let stderr = ''
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(new Error('La synthèse vocale a mis trop de temps.'))
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      chunks.push(d)
      size += d.length
      if (size > 32 * 1024 * 1024) {
        try {
          child.kill('SIGKILL')
        } catch {}
        finish(new Error('Audio synthétisé trop long.'))
      }
    })
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000)
    })
    child.on('error', (err) => finish(new Error(`Piper n'a pas pu démarrer : ${err.message}`)))
    child.on('close', (code) => {
      if (code === 0 && chunks.length) finish(null, Buffer.concat(chunks))
      else finish(new Error(`Piper a échoué (code ${code}) ${stderr.slice(0, 200)}`))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
}

/** Classe principale : une voix + un chemin ffmpeg, réutilisables pour plusieurs répliques. */
export class LocalTTS {
  constructor({ log, ffmpegPath } = {}) {
    this.log = log
    this.ffmpegConfig = ffmpegPath
    this._ffmpeg = undefined // undefined = pas encore cherché, null = introuvable
    this.cache = new Map() // petites répliques réutilisées (accueil « Allô ? »…) : voix + texte -> PCM
  }

  async #ffmpegBin() {
    if (this._ffmpeg !== undefined) return this._ffmpeg
    try {
      const found = await findFfmpeg(this.ffmpegConfig)
      this._ffmpeg = found?.path || null
    } catch {
      this._ffmpeg = null
    }
    return this._ffmpeg
  }

  /** Prépare le binaire + le modèle de la voix (télécharge au premier usage). */
  async prepare(voice) {
    const key = voiceKey(voice)
    const preset = voicePreset(key)
    const [bin, modelPath] = await Promise.all([ensurePiper({ log: this.log }), ensureVoiceModel(preset.model, { log: this.log })])
    return { key, preset, bin, modelPath }
  }

  /**
   * Synthétise un texte en PCM s16le mono 16 kHz.
   * options.voice : clé de préréglage (femme, homme, alien…).
   */
  async synthesize(text, voice, { timeoutMs = 40_000 } = {}) {
    const parts = splitForSpeech(text)
    if (!parts.length) return Buffer.alloc(0)
    const cacheKey = `${voiceKey(voice)}|${parts.join(' ')}`
    if (this.cache.has(cacheKey)) {
      const hit = this.cache.get(cacheKey)
      this.cache.delete(cacheKey)
      this.cache.set(cacheKey, hit) // remis en tête (LRU simple)
      return hit
    }
    const { preset, bin, modelPath } = await this.prepare(voice)
    // Chaque voix Piper a son propre taux d'échantillonnage (tom est en 44,1 kHz, les autres en 22,05 kHz).
    const sampleRate = PIPER_MODELS[preset.model]?.sampleRate || 22050
    const effects = preset.effects || ''
    // On fabrique tous les morceaux puis on les assemble, pour appliquer l'effet une seule fois.
    const pieces = []
    for (const part of parts) {
      pieces.push(await runPiper(bin, modelPath, preset.speaker, part, { timeoutMs }))
    }
    const raw = Buffer.concat(pieces)
    if (!raw.length) return Buffer.alloc(0)
    const converted = await this.#to16k(raw, preset, effects, sampleRate)
    // Un petit fondu de 10 ms au début/à la fin évite les clics ; cache borné (24 répliques)
    if (parts.join(' ').length <= 120) {
      this.cache.set(cacheKey, converted)
      if (this.cache.size > 24) this.cache.delete(this.cache.keys().next().value)
    }
    return converted
  }

  async #to16k(raw, preset, effects, sampleRate) {
    if (!effects) return resamplePcm16(raw, sampleRate, 16000)
    // Les effets (asetrate=22050*…) sont écrits pour du 22,05 kHz : on y ramène d'abord le son du modèle.
    const pcm22k = sampleRate === 22050 ? raw : resamplePcm16(raw, sampleRate, 22050)
    const ffmpeg = await this.#ffmpegBin()
    if (ffmpeg) {
      try {
        const filter = `${effects},aresample=16000`
        const res = await runProcess(
          ffmpeg,
          ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '22050', '-ac', '1', '-i', 'pipe:0', '-af', filter, '-f', 's16le', '-ar', '16000', '-ac', '1', 'pipe:1'],
          { input: pcm22k, timeoutMs: 30_000, maxOutput: 32 * 1024 * 1024 },
        )
        if (res.code === 0 && res.stdoutBuffer.length > 0) return res.stdoutBuffer
      } catch {}
    }
    const fallback = fallbackEffectName(preset)
    const plain = resamplePcm16(pcm22k, 22050, 16000)
    return fallback && rms(plain) > 0 ? applyFallbackEffect(plain, fallback) : plain
  }
}

/** Prépare la voix (téléchargements) sans synthétiser : utile pour .aicall avant de lancer l'appel. */
export async function warmupVoice(voice, opts = {}) {
  const tts = new LocalTTS(opts)
  const { key } = await tts.prepare(voice)
  return key
}
