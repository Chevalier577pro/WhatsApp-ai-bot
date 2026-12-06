/**
 * Préparation des médias pour les IA :
 *  - prepareForOmni : image / vidéo / audio reçus -> morceau de message « image_url » / « video_url » / « audio_url »
 *    (réduit avec ffmpeg pour tenir dans la requête : vidéo 2 min max, audio 10 min max)
 *  - toWhatsAppVideo : vidéo générée (MP4 VP9) -> MP4 H.264 + AAC lisible partout dans WhatsApp
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { runProcess } from './tools.js'
import { fitImage } from './image.js'
import { AIError } from '../ai/nvidia.js'

export const OMNI_VIDEO_MAX_SECONDS = 120
export const OMNI_AUDIO_MAX_SECONDS = 600
// Taille max (en base64) d'un média envoyé directement dans la requête
export const DEFAULT_MAX_B64 = 4 * 1024 * 1024

const b64Length = (buf) => Math.ceil(buf.length / 3) * 4

/** Type de message WhatsApp -> 'image' | 'video' | 'audio' | null */
export function mediaKind(type, node) {
  if (type === 'imageMessage') return 'image'
  if (type === 'videoMessage' || type === 'ptvMessage') return 'video'
  if (type === 'audioMessage') return 'audio'
  if (type === 'documentMessage') {
    const mime = String(node?.mimetype || '')
    if (/^video\//i.test(mime)) return 'video'
    if (/^audio\//i.test(mime)) return 'audio'
  }
  return null
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `wabot-${crypto.randomBytes(3).toString('hex')}-`))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runFfmpeg(ffmpeg, args, timeoutMs = 240_000) {
  const res = await runProcess(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeoutMs })
  if (res.timedOut) throw new AIError('La conversion du média prend trop de temps.', { kind: 'timeout' })
  if (res.code !== 0) throw new AIError(`Conversion du média impossible (ffmpeg) : ${String(res.stderr || '').trim().split('\n').pop() || res.code}`, { kind: 'media' })
}

/** Vidéo -> petit MP4 H.264 (+ AAC mono) sous la limite demandée. */
export async function shrinkVideo(buffer, ffmpeg, maxB64 = DEFAULT_MAX_B64) {
  const steps = [
    { h: 360, fps: 10, crf: 30, ab: '48k' },
    { h: 270, fps: 8, crf: 33, ab: '32k' },
    { h: 216, fps: 6, crf: 36, ab: '24k' },
    { h: 144, fps: 5, crf: 40, ab: '16k' },
  ]
  return withTempDir(async (dir) => {
    const input = path.join(dir, 'in.bin')
    await fs.writeFile(input, buffer)
    let best = null
    for (const [i, s] of steps.entries()) {
      const output = path.join(dir, `out${i}.mp4`)
      await runFfmpeg(ffmpeg, [
        '-i', input, '-t', String(OMNI_VIDEO_MAX_SECONDS),
        '-vf', `scale=-2:'min(${s.h},ih)',fps=${s.fps}`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(s.crf), '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', s.ab,
        '-movflags', '+faststart', output,
      ]).catch(async (err) => {
        // vidéo sans piste audio ou codec audio exotique : on réessaie sans le son
        await runFfmpeg(ffmpeg, [
          '-i', input, '-t', String(OMNI_VIDEO_MAX_SECONDS), '-an',
          '-vf', `scale=-2:'min(${s.h},ih)',fps=${s.fps}`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(s.crf), '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart', output,
        ]).catch(() => {
          throw err
        })
      })
      best = await fs.readFile(output)
      if (b64Length(best) <= maxB64) break
    }
    return best
  })
}

/** Audio (note vocale OGG/Opus, M4A…) -> MP3 mono 16 kHz. */
export async function shrinkAudio(buffer, ffmpeg) {
  return withTempDir(async (dir) => {
    const input = path.join(dir, 'in.bin')
    const output = path.join(dir, 'out.mp3')
    await fs.writeFile(input, buffer)
    await runFfmpeg(ffmpeg, ['-i', input, '-vn', '-t', String(OMNI_AUDIO_MAX_SECONDS), '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '40k', output])
    return fs.readFile(output)
  })
}

/**
 * -> { part, hasAudio }  où part = { type: 'image_url' | 'video_url' | 'audio_url', ... }
 * Sans ffmpeg, le média part tel quel s'il est assez léger.
 */
export async function prepareForOmni({ kind, buffer, mimetype, ffmpeg = null, maxB64 = DEFAULT_MAX_B64 }) {
  if (!buffer?.length) throw new AIError('Le média est vide ou introuvable.', { kind: 'media' })
  const mime = String(mimetype || '').split(';')[0].trim().toLowerCase()
  const tooBig = () => new AIError(`Ce média est trop lourd pour être analysé (maximum ≈ ${Math.round((maxB64 * 3) / 4 / 1048576)} Mo après compression).`, { kind: 'media' })
  if (kind === 'image') {
    const { image, mimetype: m } = await fitImage(buffer, mime || 'image/jpeg', ffmpeg)
    return { part: { type: 'image_url', image_url: { url: `data:${m};base64,${Buffer.from(image).toString('base64')}` } }, hasAudio: false }
  }
  if (kind === 'video') {
    let data = buffer
    let m = /^video\/(mp4|webm|quicktime)$/.test(mime) ? mime : 'video/mp4'
    if (ffmpeg?.path) {
      data = await shrinkVideo(buffer, ffmpeg, maxB64)
      m = 'video/mp4'
    }
    if (b64Length(data) > maxB64) throw tooBig()
    return { part: { type: 'video_url', video_url: { url: `data:${m};base64,${data.toString('base64')}` } }, hasAudio: true }
  }
  if (kind === 'audio') {
    let data = buffer
    let m = mime.startsWith('audio/') ? mime : 'audio/ogg'
    if (ffmpeg?.path) {
      data = await shrinkAudio(buffer, ffmpeg)
      m = 'audio/mpeg'
    }
    if (b64Length(data) > maxB64) throw tooBig()
    return { part: { type: 'audio_url', audio_url: { url: `data:${m};base64,${data.toString('base64')}` } }, hasAudio: true }
  }
  throw new AIError('Type de média non pris en charge.', { kind: 'media' })
}

/** MP4 (VP9) généré par Cosmos -> MP4 H.264 + AAC (WhatsApp ne lit pas toujours le VP9). Sans ffmpeg : renvoie l'original. */
export async function toWhatsAppVideo(buffer, ffmpeg) {
  if (!ffmpeg?.path) return { buffer, converted: false }
  try {
    return await withTempDir(async (dir) => {
      const input = path.join(dir, 'in.mp4')
      const output = path.join(dir, 'out.mp4')
      await fs.writeFile(input, buffer)
      await runFfmpeg(ffmpeg, [
        '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-an', '-movflags', '+faststart', output,
      ])
      return { buffer: await fs.readFile(output), converted: true }
    })
  } catch {
    return { buffer, converted: false }
  }
}
