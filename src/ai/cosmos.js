/**
 * IA de génération (images et vidéos) : NVIDIA Cosmos3 Nano.
 *   POST https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano
 *   text2video -> { b64_video } (MP4, piste VP9)   •   text2image -> { b64_image } (JPEG)
 * Le prompt est rédigé par l'IA par défaut : ce client ne fait que générer.
 */
import { AIError } from './nvidia.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const RATIOS = new Set(['16_9', '1_1', '9_16', '4_3', '3_4'])
const TIERS = new Set(['256', '480', '720'])

/** "16:9", "9/16", "carré", "portrait"… -> "16_9" (ou null). */
export function normalizeRatio(value) {
  const v = String(value || '').toLowerCase().trim()
  if (!v) return null
  if (/carr|square/.test(v)) return '1_1'
  if (/portrait|vertical|story|tiktok|reel/.test(v)) return '9_16'
  if (/paysage|landscape|horizontal|wide/.test(v)) return '16_9'
  const m = v.replace(/[x:/]/g, '_').match(/(\d{1,2})_(\d{1,2})/)
  const r = m ? `${m[1]}_${m[2]}` : ''
  return RATIOS.has(r) ? r : null
}

/** Tier ("480") + format ("9_16") -> "480_9_16". Valeur inconnue : repli sur le défaut. */
export function buildResolution(tierOrFull, ratio) {
  const raw = String(tierOrFull || '').trim()
  const [tier, ...rest] = raw.split('_')
  const t = TIERS.has(tier) ? tier : '480'
  const own = rest.join('_')
  const r = ratio || (RATIOS.has(own) ? own : '16_9')
  return `${t}_${r}`
}

export class CosmosClient {
  constructor({ apiKey, url, options = {}, log, fetchImpl } = {}) {
    this.apiKey = apiKey
    this.url = String(url || 'https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano').replace(/\/+$/, '')
    this.options = {
      videoResolution: '480_16_9',
      imageResolution: '720_1_1',
      videoFrames: 121,
      fps: 24,
      steps: 0,
      timeoutMs: 600_000,
      ...options,
    }
    this.log = log
    this.fetch = fetchImpl || globalThis.fetch
  }

  get configured() {
    return !!this.apiKey
  }

  /** Corps de la requête pour une demande { kind: 'video'|'image', prompt, ratio, seconds }. */
  buildBody({ kind = 'video', prompt, ratio = null, seconds = 0, negative = '' }) {
    const o = this.options
    const text = String(prompt || '').trim().slice(0, 20_000)
    if (!text) throw new AIError('Le prompt de génération est vide.', { kind: 'config' })
    const r = normalizeRatio(ratio)
    if (kind === 'image') {
      const body = { model_mode: 'text2image', prompt: text, resolution: buildResolution(o.imageResolution, r) }
      if (o.steps > 0) body.num_inference_steps = o.steps
      if (negative) body.negative_prompt = negative
      return body
    }
    const fps = Math.min(60, Math.max(1, Number(o.fps) || 24))
    let frames = Number(o.videoFrames) || 121
    const s = Number(seconds)
    if (Number.isFinite(s) && s > 0) frames = Math.round(Math.min(12, Math.max(1.5, s)) * fps) + 1
    const resolution = buildResolution(o.videoResolution, r)
    const maxFrames = resolution.startsWith('720') ? 197 : resolution.startsWith('480') ? 297 : 397
    frames = Math.min(maxFrames, Math.max(25, frames))
    const body = { model_mode: 'text2video', prompt: text, resolution, num_frames: frames, fps }
    if (o.steps > 0) body.num_inference_steps = o.steps
    if (negative) body.negative_prompt = negative
    return body
  }

  async #post(body) {
    return this.fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'NVCF-POLL-SECONDS': '300',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    })
  }

  /** Génère une image ou une vidéo. -> { kind, buffer, mimetype, body } */
  async generate(request, { onStatus } = {}) {
    if (!this.apiKey) {
      throw new AIError("NVIDIA_API_KEY manquante : ajoute ta clé (nvapi-...) dans les variables d'environnement.", { kind: 'config' })
    }
    const kind = request.kind === 'image' ? 'image' : 'video'
    const body = this.buildBody({ ...request, kind })
    let res
    try {
      res = await this.#post(body)
      // Génération longue : la passerelle NVIDIA répond 202 puis il faut interroger l'état de la requête
      const reqId = res.headers?.get?.('nvcf-reqid')
      for (let i = 0; res.status === 202 && reqId && i < 120; i++) {
        onStatus?.('en file d’attente…')
        await sleep(5000)
        res = await this.fetch(`https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/${reqId}`, {
          headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(60_000),
        })
      }
    } catch (err) {
      if (err instanceof AIError) throw err
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new AIError('La génération prend trop de temps (délai dépassé). Réessaie avec une demande plus simple.', { kind: 'timeout' })
      }
      throw new AIError(`Erreur réseau vers NVIDIA (génération) : ${err?.message || err}`, { kind: 'network' })
    }
    const raw = await res.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {}
    if (!res.ok) {
      const detail = String(json?.error?.message || json?.detail || json?.message || raw || '').slice(0, 300)
      if (res.status === 422) throw new AIError(`Génération refusée par NVIDIA (consignes de sécurité ou demande invalide)${detail ? ` : ${detail}` : ''}`, { status: 422 })
      if (res.status === 401 || res.status === 403) throw new AIError(`Clé NVIDIA sans accès à Cosmos (${res.status}). Vérifie NVIDIA_API_KEY.`, { status: res.status })
      if (res.status === 404) throw new AIError("Cosmos3 Nano est introuvable (404) : l'API publique n'est peut-être pas activée sur ton compte NVIDIA.", { status: 404 })
      if (res.status === 429) throw new AIError('Quota NVIDIA atteint (429). Réessaie dans un moment.', { status: 429 })
      throw new AIError(`Génération impossible (${res.status})${detail ? ` : ${detail}` : ''}`, { status: res.status })
    }
    const b64 = kind === 'image' ? json?.b64_image : json?.b64_video
    if (!b64 || typeof b64 !== 'string') {
      throw new AIError(`Cosmos n'a renvoyé aucune ${kind === 'image' ? 'image' : 'vidéo'}.`, { kind: 'empty' })
    }
    const buffer = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64')
    if (buffer.length < 100) throw new AIError('Le fichier généré est vide ou corrompu.', { kind: 'empty' })
    return { kind, buffer, mimetype: kind === 'image' ? 'image/jpeg' : 'video/mp4', body }
  }
}
