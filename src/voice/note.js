/**
 * Notes vocales WhatsApp : conversions audio via ffmpeg (gratuit, local).
 *  - pcmToVoiceNote : PCM 16 kHz (voix Piper) -> OGG/Opus mono, le format des notes vocales WhatsApp (ptt)
 *  - decodeToPcm    : note vocale reçue (OGG/Opus, MP3, M4A…) -> PCM s16le mono 16 kHz (pour la transcription)
 * ffmpeg vient de ffmpeg-static (installé avec le bot) ou du système.
 */
import { findFfmpeg, runProcess } from '../media/tools.js'

export const VOICE_NOTE_MIME = 'audio/ogg; codecs=opus'

const lastLine = (text) => String(text || '').trim().split(/\r?\n/).pop() || ''

/** PCM s16le mono 16 kHz -> note vocale OGG/Opus prête à envoyer ({ audio, mimetype, ptt: true }). */
export async function pcmToVoiceNote(pcm, { ffmpegPath, timeoutMs = 30_000 } = {}) {
  if (!pcm?.length) throw new Error('Audio vide')
  const ff = await findFfmpeg(ffmpegPath)
  if (!ff) throw new Error('ffmpeg introuvable')
  const res = await runProcess(
    ff.path,
    [
      '-hide_banner', '-loglevel', 'error',
      '-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:0',
      '-vn', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', 'pipe:1',
    ],
    { timeoutMs, input: pcm },
  )
  if (res.code !== 0 || !res.stdoutBuffer?.length) {
    throw new Error(`Conversion en note vocale impossible${res.stderr ? ` : ${lastLine(res.stderr)}` : ''}`)
  }
  return res.stdoutBuffer
}

/** Audio reçu (note vocale OGG/Opus…) -> PCM s16le mono 16 kHz, prêt pour Transcriber.transcribe(). */
export async function decodeToPcm(input, { ffmpegPath, timeoutMs = 30_000 } = {}) {
  if (!input?.length) return Buffer.alloc(0)
  const ff = await findFfmpeg(ffmpegPath)
  if (!ff) throw new Error('ffmpeg introuvable')
  const res = await runProcess(
    ff.path,
    ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
    { timeoutMs, input },
  )
  if (res.code !== 0 || !res.stdoutBuffer?.length) {
    throw new Error(`Décodage audio impossible${res.stderr ? ` : ${lastLine(res.stderr)}` : ''}`)
  }
  return res.stdoutBuffer
}
