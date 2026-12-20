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

const PIPER_SENTENCE_SILENCE = 0.12 // pause entre les phrases d'un même texte (secondes)

/**
 * Processus Piper persistant : le modèle de voix n'est chargé qu'une fois et chaque phrase
 * est synthétisée en ~100–400 ms au lieu de ~700 ms (pas de démarrage + chargement ONNX à chaque fois).
 * Les requêtes sont sérialisées ; Piper écrit le PCM brut sur stdout et « Real-time factor … audio=… sec »
 * sur stderr quand un texte est terminé.
 */
class PiperWorker {
  constructor({ bin, modelPath, speaker = 0, log }) {
    this.bin = bin
    this.modelPath = modelPath
    this.speaker = Number(speaker) || 0
    this.log = log
    this.child = null
    this.current = null
    this.jobs = []
    this.stderrTail = ''
    this.idleTimer = null
  }

  get alive() {
    return !!this.child && this.child.exitCode === null && !this.child.killed
  }

  #spawn() {
    const dir = this.bin.replace(/[\\/][^\\/]+$/, '')
    const args = [
      '-m', this.modelPath,
      '-c', `${this.modelPath}.json`,
      '--output_raw',
      '--json-input',
      '--sentence_silence', String(PIPER_SENTENCE_SILENCE),
      '--espeak_data', `${dir}/espeak-ng-data`,
    ]
    if (this.speaker > 0) args.push('-s', String(this.speaker))
    const child = spawn(this.bin, args, { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    this.stderrTail = ''
    child.stdout.on('data', (d) => {
      const job = this.current
      if (!job) return
      job.chunks.push(d)
      job.size += d.length
      if (job.size > 32 * 1024 * 1024) {
        this.#fail(new Error('Audio synthétisé trop long.'))
        return
      }
      // Chaque nouveau morceau repousse le vidage de quelques millisecondes (les tubes stdout et
      // stderr sont séparés : on attend que stdout se taise après la ligne « Real-time factor »).
      if (job.rawDone) this.#scheduleFlush(job)
    })
    child.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000)
      let idx
      while ((idx = this.stderrTail.search(/Real-time factor:/)) !== -1) {
        const nl = this.stderrTail.indexOf('\n', idx)
        if (nl === -1) break // ligne incomplète : on attend le prochain morceau
        const line = this.stderrTail.slice(idx, nl)
        this.stderrTail = this.stderrTail.slice(nl + 1)
        if (/audio=/.test(line)) this.#onRawDone()
      }
    })
    child.stdin.on('error', () => {})
    child.on('error', (err) => this.#fail(new Error(`Piper n'a pas pu démarrer : ${err.message}`)))
    child.on('close', (code) => {
      if (this.child !== child) return
      this.child = null
      this.#fail(new Error(`Piper s'est arrêté (code ${code})`))
    })
  }

  #onRawDone() {
    const job = this.current
    if (!job || job.done || job.rawDone) return
    job.rawDone = true
    this.#scheduleFlush(job)
  }

  /** Laisse aux derniers octets du tube stdout le temps d'arriver avant de rendre la main. */
  #scheduleFlush(job) {
    clearTimeout(job.flushTimer)
    if (!job.maxTimer) {
      job.maxTimer = setTimeout(() => this.#flush(job), 250)
      job.maxTimer.unref?.()
    }
    job.flushTimer = setTimeout(() => this.#flush(job), 35)
    job.flushTimer.unref?.()
  }

  #flush(job) {
    if (job.done || this.current !== job) return
    job.done = true
    clearTimeout(job.timer)
    clearTimeout(job.flushTimer)
    clearTimeout(job.maxTimer)
    this.current = null
    if (job.chunks.length) job.resolve(Buffer.concat(job.chunks))
    else job.reject(new Error('Piper n’a produit aucun son.'))
    this.#pump()
    this.#touch()
  }

  synth(text, { timeoutMs = 40_000 } = {}) {
    return new Promise((resolve, reject) => {
      const job = {
        text,
        chunks: [],
        size: 0,
        done: false,
        rawDone: false,
        resolve,
        reject,
        timer: null,
        flushTimer: null,
        maxTimer: null,
      }
      job.timer = setTimeout(() => {
        const err = new Error('La synthèse vocale a mis trop de temps.')
        err.timeout = true
        this.#fail(err)
      }, timeoutMs)
      job.timer.unref?.()
      this.jobs.push(job)
      this.#pump()
    })
  }

  #pump() {
    if (this.current || !this.jobs.length) return
    try {
      if (!this.alive) this.#spawn()
      const job = this.jobs.shift()
      this.current = job
      this.child.stdin.write(`${JSON.stringify({ text: job.text })}\n`)
    } catch (err) {
      this.#fail(err)
    }
  }

  #fail(err) {
    const child = this.child
    this.child = null
    const pending = [this.current, ...this.jobs].filter(Boolean)
    this.current = null
    this.jobs = []
    for (const job of pending) {
      clearTimeout(job.timer)
      clearTimeout(job.flushTimer)
      clearTimeout(job.maxTimer)
      if (!job.done) {
        job.done = true
        job.reject(err)
      }
    }
    try {
      child?.kill('SIGKILL')
    } catch {}
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  /** Arrête le processus après une longue inactivité (libère la mémoire). */
  #touch() {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.close(), 5 * 60_000)
    this.idleTimer.unref?.()
  }

  close() {
    clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.#fail(Object.assign(new Error('Voix arrêtée.'), { kind: 'closed' }))
  }
}

/** Classe principale : une voix + un chemin ffmpeg, réutilisables pour plusieurs répliques. */
export class LocalTTS {
  constructor({ log, ffmpegPath } = {}) {
    this.log = log
    this.ffmpegConfig = ffmpegPath
    this._ffmpeg = undefined // undefined = pas encore cherché, null = introuvable
    this.cache = new Map() // petites répliques réutilisées (accueil « Allô ? »…) : voix + texte -> PCM
    this.workers = new Map() // processus Piper persistants (clé : modèle + locuteur), 2 max
  }

  /** Arrête les processus Piper persistants (extinction du bot). */
  close() {
    for (const worker of this.workers.values()) {
      try {
        worker.close()
      } catch {}
    }
    this.workers.clear()
  }

  #workerFor(bin, modelPath, speaker) {
    const key = `${modelPath}|${Number(speaker) || 0}`
    let worker = this.workers.get(key)
    if (worker) {
      this.workers.delete(key)
      this.workers.set(key, worker) // remis en tête (LRU)
      return worker
    }
    worker = new PiperWorker({ bin, modelPath, speaker, log: this.log })
    this.workers.set(key, worker)
    while (this.workers.size > 2) {
      const [oldKey, old] = this.workers.entries().next().value
      this.workers.delete(oldKey)
      try {
        old.close()
      } catch {}
    }
    return worker
  }

  async #synthPart(bin, modelPath, speaker, part, timeoutMs) {
    const worker = this.#workerFor(bin, modelPath, speaker)
    try {
      return await worker.synth(part, { timeoutMs })
    } catch (err) {
      // Le processus persistant a eu un souci : on réessaie une fois en ponctuel (runPiper)
      if (err?.kind !== 'closed') {
        this.workers.delete(`${modelPath}|${Number(speaker) || 0}`)
        worker.close()
      }
      if (err?.timeout) throw err
      this.log?.warn?.({ err: err?.message }, 'Synthèse Piper persistante impossible : essai ponctuel')
      return runPiper(bin, modelPath, speaker, part, { timeoutMs })
    }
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
      pieces.push(await this.#synthPart(bin, modelPath, preset.speaker, part, timeoutMs))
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
