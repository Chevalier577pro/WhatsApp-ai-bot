import fs from 'node:fs'
import path from 'node:path'

/**
 * Mini chargeur de fichier .env (pas besoin de dépendance).
 * Ne remplace jamais une variable déjà définie (ex : secrets GitHub Actions).
 */
function loadDotEnv(file = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(file)) return
  const content = fs.readFileSync(file, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '')
    let value = line.slice(eq + 1).trim()
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    if (quoted && value.length >= 2) {
      const dbl = value.startsWith('"')
      value = value.slice(1, -1)
      if (dbl) value = value.replace(/\\n/g, '\n')
    } else {
      const hash = value.indexOf(' #')
      if (hash !== -1) value = value.slice(0, hash).trim()
    }
    if (key && process.env[key] === undefined) process.env[key] = value
  }
}

loadDotEnv()

const env = (key, fallback = '') => {
  const v = process.env[key]
  return v === undefined || v.trim() === '' ? fallback : v.trim()
}

const int = (key, fallback) => {
  const n = parseInt(env(key, ''), 10)
  return Number.isFinite(n) ? n : fallback
}

export const config = Object.freeze({
  port: int('PORT', 3000),
  sessionId: env('SESSION_ID'),

  nvidiaApiKey: env('NVIDIA_API_KEY'),
  nvidiaBaseUrl: env('NVIDIA_BASE_URL', 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, ''),
  // IA par défaut (générale) : comprend la demande, répond, et confie les médias / générations aux IA spécialisées
  nvidiaModel: env('NVIDIA_MODEL', 'nvidia/nemotron-3-ultra-550b-a55b'),
  // IA de compréhension d'audio / vidéo / image (doit accepter les médias)
  nvidiaVisionModel: env('NVIDIA_VISION_MODEL', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'),
  // Taille max (Mo, en base64) d'un média envoyé à l'IA de compréhension (compressé avec ffmpeg si besoin)
  omniMaxMb: Math.max(1, Math.min(20, Number(env('OMNI_MAX_MB', '4')) || 4)),

  // IA de génération (images, vidéos) : NVIDIA Cosmos3 Nano
  cosmos: Object.freeze({
    url: env('COSMOS_URL', 'https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano'),
    videoResolution: env('COSMOS_VIDEO_RESOLUTION', '480_16_9'),
    imageResolution: env('COSMOS_IMAGE_RESOLUTION', '720_1_1'),
    videoFrames: Math.max(25, Math.min(397, int('COSMOS_VIDEO_FRAMES', 121))),
    fps: Math.max(1, Math.min(60, int('COSMOS_FPS', 24))),
    steps: Math.max(0, Math.min(100, int('COSMOS_STEPS', 0))),
    timeoutMs: Math.max(60, int('COSMOS_TIMEOUT_SECONDS', 600)) * 1000,
  }),

  prefix: env('PREFIX', '.'),
  botName: env('BOT_NAME', 'Nova'),
  ownerName: env('OWNER_NAME'),
  timeZone: env('TIME_ZONE', 'Europe/Paris'),
  logLevel: env('LOG_LEVEL', 'info'),

  // Numéros saisis sans indicatif (ex : 06 12 34 56 78) pour .program et les messages programmés par l'IA
  defaultCountryCode: env('DEFAULT_COUNTRY_CODE', '33').replace(/\D/g, ''),
  // Fichiers lus par l'IA : caractères gardés par fichier, taille maximale téléchargée (Mo)
  docMaxChars: Math.max(2000, int('DOC_MAX_CHARS', 60000)),
  docMaxMb: Math.max(1, int('DOC_MAX_MB', 30)),

  mongoUri: env('MONGODB_URI'),
  mongoDb: env('MONGODB_DB', 'whatsapp_ai_bot'),
  dataDir: path.resolve(env('DATA_DIR', './data')),

  // Site d'appairage public (génère les SESSION_ID). Le bot n'héberge aucun site.
  pairingSiteUrl: env('PAIRING_SITE_URL', 'https://chevalier577pro.github.io/whatsapp-pairing-site').replace(/\/+$/, ''),

  // Appels IA (voix) : gratuits et illimités, sans NVIDIA (voix Piper + écoute Groq / Gemini / whisper.cpp hors ligne)
  voice: Object.freeze({
    // Écoute : auto (Groq puis Gemini puis hors ligne) | groq | gemini | local | api (ancien : NVIDIA) | auto
    stt: env('VOICE_STT', 'auto').toLowerCase(),
    // Clés gratuites sans carte : Groq (console.groq.com/keys) et Google AI Studio (aistudio.google.com/apikey)
    groqApiKey: env('GROQ_API_KEY'),
    geminiApiKey: env('GEMINI_API_KEY'),
    sttModel: env('VOICE_STT_MODEL', 'whisper-large-v3-turbo'), // modèle Groq
    geminiSttModel: env('VOICE_GEMINI_STT_MODEL', 'gemini-transcribe-1'),
    nvidiaSttModel: env('VOICE_NVIDIA_STT_MODEL', env('NVIDIA_VISION_MODEL', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning')), // ancien mode « api »
    whisperModel: env('VOICE_WHISPER_MODEL', 'base'),
    language: env('VOICE_LANGUAGE', 'fr'),
    // IA des appels (réponses courtes, < 1 s) : Z.ai GLM Flash gratuit, puis Gemini Flash-Lite gratuit
    //   zai/glm-4.7-flash | zai/glm-4.5-flash | gemini/gemini-3.5-flash-lite | groq/openai/gpt-oss-20b
    model: env('VOICE_CALL_MODEL', 'zai/glm-4.7-flash'),
    backupModel: env('VOICE_CALL_BACKUP_MODEL', 'gemini/gemini-3.5-flash-lite'),
    zaiApiKey: env('ZAI_API_KEY'),
    zaiBaseUrl: env('ZAI_BASE_URL', 'https://api.z.ai/api/paas/v4').replace(/\/+$/, ''),
    groqBaseUrl: env('GROQ_BASE_URL', 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
    geminiBaseUrl: env('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, ''),
    silenceMs: Math.max(200, int('CALL_SILENCE_MS', 600)),
    ringTimeoutSec: Math.max(10, int('CALL_RING_TIMEOUT', 45)),
    maxMinutes: Math.max(1, int('CALL_MAX_MINUTES', 20)),
  }),

  // .song / .video (tout est facultatif)
  media: Object.freeze({
    ytdlpPath: env('YTDLP_PATH'),
    ffmpegPath: env('FFMPEG_PATH'),
    cookies: env('YT_COOKIES'),
    cookiesFile: env('YT_COOKIES_FILE'),
    cookiesMode: env('YT_COOKIES_MODE', 'auto').toLowerCase() === 'always' ? 'always' : 'auto',
    songMaxMinutes: Math.max(1, int('SONG_MAX_MINUTES', 30)),
    videoMaxMinutes: Math.max(1, int('VIDEO_MAX_MINUTES', 15)),
    videoMaxHeight: Math.max(144, int('VIDEO_MAX_HEIGHT', 480)),
    maxMb: Math.max(1, int('MEDIA_MAX_MB', 100)),
    extraArgs: env('YTDLP_ARGS'),
  }),
})
