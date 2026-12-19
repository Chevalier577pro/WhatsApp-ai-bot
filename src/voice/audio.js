import { VOICE_PRESETS } from './voices.js'

/**
 * Petits outils audio 100 % JavaScript (sans dépendance) :
 * le PCM échangé avec les appels WhatsApp et Whisper est toujours du s16le mono 16 kHz.
 */
export const CALL_SAMPLE_RATE = 16000

export function pcmDurationMs(pcm, sampleRate = CALL_SAMPLE_RATE) {
  return Math.round(((pcm?.length || 0) / 2 / sampleRate) * 1000)
}

/** Niveau sonore (RMS normalisé 0..1) d'un bloc PCM s16le. */
export function rms(pcm) {
  const n = Math.floor((pcm?.length || 0) / 2)
  if (!n) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768
    sum += s * s
  }
  return Math.sqrt(sum / n)
}

/** Découpe un flux s16le en tranches de durée fixe (utile pour la VAD / les tests). */
export function frameLevels(pcm, frameMs = 60, sampleRate = CALL_SAMPLE_RATE) {
  const frameBytes = Math.round((frameMs / 1000) * sampleRate) * 2
  const out = []
  for (let i = 0; i < pcm.length; i += frameBytes) {
    const slice = pcm.subarray(i, Math.min(pcm.length, i + frameBytes))
    if (slice.length < frameBytes / 2) break
    out.push(rms(slice))
  }
  return out
}

/** Y a-t-il vraiment de la parole dans ce bloc ? (au moins assez de trames au-dessus du seuil) */
export function hasSpeech(pcm, { threshold = 0.012, minFrames = 3, frameMs = 60 } = {}) {
  if (!pcm?.length || rms(pcm) < threshold) return false
  let loud = 0
  for (const level of frameLevels(pcm, frameMs)) {
    if (level >= threshold) loud++
  }
  return loud >= minFrames
}

/** Enveloppe WAV (RIFF) autour d'un PCM s16le. */
export function wavFromPcm(pcm, sampleRate = CALL_SAMPLE_RATE, channels = 1, bitsPerSample = 16) {
  const header = Buffer.alloc(44)
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(channels * (bitsPerSample / 8), 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** Lit un WAV PCM 16 bits -> { pcm, sampleRate, channels }. */
export function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Fichier WAV invalide')
  }
  let off = 12
  let fmt = null
  let data = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      }
    } else if (id === 'data') {
      data = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size))
    }
    off += 8 + size + (size % 2)
  }
  if (!fmt || !data) throw new Error('WAV incomplet (fmt/data manquant)')
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`WAV non supporté (format ${fmt.format}, ${fmt.bits} bits)`)
  return { pcm: data, sampleRate: fmt.sampleRate, channels: fmt.channels }
}

/** Ré-échantillonne (interpolation linéaire) un PCM s16le mono vers `outRate`. */
export function resamplePcm16(pcm, inRate, outRate = CALL_SAMPLE_RATE) {
  if (inRate === outRate) return Buffer.from(pcm)
  const n = Math.floor(pcm.length / 2)
  const outN = Math.max(1, Math.floor((n * outRate) / inRate))
  const out = Buffer.alloc(outN * 2)
  const ratio = inRate / outRate
  for (let i = 0; i < outN; i++) {
    const x = i * ratio
    const i0 = Math.floor(x)
    const f = x - i0
    const a = pcm.readInt16LE(Math.min(n - 1, i0) * 2)
    const b = pcm.readInt16LE(Math.min(n - 1, i0 + 1) * 2)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(a * (1 - f) + b * f))), i * 2)
  }
  return out
}

/** WAV (n'importe quel taux / canaux, 16 bits) -> PCM s16le mono 16 kHz. */
export function wavToPcm16k(wavBuffer) {
  const { pcm, sampleRate, channels } = parseWav(wavBuffer)
  let mono = pcm
  if (channels > 1) {
    const frames = Math.floor(pcm.length / 2 / channels)
    mono = Buffer.alloc(frames * 2)
    for (let i = 0; i < frames; i++) {
      let sum = 0
      for (let c = 0; c < channels; c++) sum += pcm.readInt16LE((i * channels + c) * 2)
      mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / channels))), i * 2)
    }
  }
  return resamplePcm16(mono, sampleRate, CALL_SAMPLE_RATE)
}

/** Silence PCM (s16le) de `ms` millisecondes. */
export function silencePcm(ms, sampleRate = CALL_SAMPLE_RATE) {
  return Buffer.alloc(Math.round((ms / 1000) * sampleRate) * 2)
}

/**
 * Filtre flottant (EQ / écho) appliqué au PCM s16le — secours si ffmpeg n'est pas disponible
 * pour les effets de voix (alien, robot…). `seed` rend l'effet déterministe.
 */
export function applyFallbackEffect(pcm, effect, sampleRate = CALL_SAMPLE_RATE) {
  const n = Math.floor(pcm.length / 2)
  if (!n || !effect) return pcm
  const input = new Float32Array(n)
  for (let i = 0; i < n; i++) input[i] = pcm.readInt16LE(i * 2) / 32768
  const out = new Float32Array(n)

  // Rééchantillonnage naïf (facteur de vitesse) pour monter ou descendre la voix
  const speed = effect === 'chipmunk' ? 1.3 : effect === 'demon' ? 0.75 : effect === 'alien' ? 1.18 : 1
  const mapped = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = i * speed
    const i0 = Math.floor(x)
    if (i0 >= n - 1) break
    const f = x - i0
    mapped[i] = input[i0] * (1 - f) + input[i0 + 1] * f
  }

  let lp = 0
  let prev = 0
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    let s = mapped[i]
    if (effect === 'robot') {
      // porteuse métallique + écrêtage doux
      s = Math.sin(s * 3.2 + Math.sin(2 * Math.PI * 70 * t) * 0.6) * 0.85
    } else if (effect === 'alien') {
      // vibrato + écho court + bande passante réduite
      const idx = i + Math.sin(2 * Math.PI * 9 * t) * 0.0012 * sampleRate
      const i0 = Math.max(0, Math.min(n - 2, Math.floor(idx)))
      const f = idx - i0
      const vib = mapped[i0] * (1 - f) + mapped[i0 + 1] * f
      lp += 0.28 * (vib - lp)
      s = lp + 0.32 * (i >= 1100 ? out[i - 1100] : 0)
    } else if (effect === 'demon') {
      lp += 0.16 * (s - lp)
      s = lp * 1.25 + 0.25 * prev
      prev = s
    }
    out[i] = s
  }
  const pcmOut = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) pcmOut.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i] * 32767))), i * 2)
  return pcmOut
}

/** Vrai si l'effet demandé existe dans nos presets (pour appliquer le secours JS à la place). */
export function fallbackEffectName(preset) {
  if (!preset?.effects) return ''
  for (const name of ['alien', 'robot', 'chipmunk', 'demon']) {
    if (preset.effects === VOICE_PRESETS[name]?.effects) return name
  }
  return ''
}

/**
 * Cadenceur de l'audio sortant d'un appel.
 * baileys-voip n'envoie des paquets RTP que lorsqu'on lui pousse des trames PCM de 60 ms : sans
 * trames, l'autre côté croit à une coupure et se reconnecte / raccroche après quelques secondes.
 * Ce cadenceur pousse donc une trame toutes les 60 ms en continu : la parole en attente (play)
 * ou une trame de silence quand l'IA ne parle pas. Le silence est transmis par le moteur en
 * confort (DTX), sans consommer de CPU de codec.
 */
export class PcmPacer {
  /**
   * push(frame: Int16Array de 960 échantillons)  (pousse une trame vers l'appel)
   * frameMs / sampleRate : cadence et format (60 ms, 16 kHz par défaut)
   */
  constructor({ push, frameMs = 60, sampleRate = CALL_SAMPLE_RATE, onError } = {}) {
    this.push = push
    this.frameMs = frameMs
    this.samples = Math.round((frameMs / 1000) * sampleRate)
    this.frameBytes = this.samples * 2
    this.onError = onError
    this.pending = [] // blocs de parole à jouer : { pcm, offset, resolve }
    this.timer = null
    this.running = false
    this.silence = new Int16Array(this.samples)
  }

  get playing() {
    return this.pending.length > 0
  }

  /** Démarre la pousse continue (une trame toutes les 60 ms). */
  start() {
    if (this.running) return
    this.running = true
    this.nextAt = performance.now() + this.frameMs
    this.#arm()
  }

  /** Arrête tout (appel terminé). */
  stop() {
    this.running = false
    clearTimeout(this.timer)
    this.timer = null
    this.flush()
  }

  /**
   * Ajoute un bloc PCM (s16le mono 16 kHz) à jouer. La promesse se résout quand le bloc a été
   * entièrement poussé vers l'appel (ou coupé par flush()).
   */
  play(pcm) {
    const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || [])
    if (!buf.length) return Promise.resolve()
    this.start()
    return new Promise((resolve) => {
      this.pending.push({ pcm: buf, offset: 0, resolve })
    })
  }

  /** Coupe la parole en cours et vide ce qui restait à dire. */
  flush() {
    const items = this.pending
    this.pending = []
    for (const item of items) item.resolve()
  }

  #arm() {
    if (!this.running) return
    this.timer = setTimeout(() => this.#tick(), this.frameMs)
  }

  #tick() {
    if (!this.running) return
    const frame = new Int16Array(this.samples)
    const item = this.pending[0]
    if (item) {
      const left = item.pcm.length - item.offset
      const take = Math.min(this.frameBytes, left)
      const count = Math.min(this.samples, Math.floor(take / 2))
      for (let i = 0; i < count; i++) frame[i] = item.pcm.readInt16LE(item.offset + i * 2)
      item.offset += take
      if (item.offset >= item.pcm.length) {
        this.pending.shift()
        item.resolve()
      }
    }
    try {
      this.push(frame)
    } catch (err) {
      this.onError?.(err)
    }
    // Rattrapage si le minuteur a pris du retard (évite de prendre du retard sur l'autre côté)
    this.nextAt += this.frameMs
    const now = performance.now()
    if (this.nextAt < now - this.frameMs * 2) this.nextAt = now + this.frameMs
    if (this.running) {
      this.timer = setTimeout(() => this.#tick(), Math.max(0, this.nextAt - now))
    }
  }
}
