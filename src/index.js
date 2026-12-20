import { config } from './config.js'
import { logger } from './logger.js'
import { KVStore } from './storage/kv.js'
import { Settings } from './settings.js'
import { applyEnvSession } from './session.js'
import { WhatsAppManager } from './whatsapp/manager.js'
import { NvidiaClient } from './ai/nvidia.js'
import { CosmosClient } from './ai/cosmos.js'
import { AIEngine } from './ai/engine.js'
import { Bot } from './bot/handler.js'
import { createHealthServer } from './health.js'
import { MediaService } from './media/youtube.js'
import { startHeartbeat } from './heartbeat.js'
import { CallService } from './voice/service.js'
import { createCallAiClient } from './voice/callai.js'

async function main() {
  logger.info('🚀 Démarrage du bot WhatsApp IA…')

  const kv = await KVStore.create({
    mongoUri: config.mongoUri,
    mongoDb: config.mongoDb,
    dataDir: config.dataDir,
    log: logger,
  })
  logger.info(`💾 Stockage : ${kv.kind === 'mongodb' ? 'MongoDB' : 'fichier local'}`)
  if (kv.kind !== 'mongodb' && process.env.GITHUB_ACTIONS) {
    logger.info('Sans base de données : réglages, discussions actives et mémoire repartent à zéro à chaque run GitHub Actions (~6 h). La session WhatsApp revient grâce au secret SESSION_ID. Ajoute le secret MONGODB_URI pour tout conserver.')
  }

  const settings = new Settings(kv)

  try {
    const res = await applyEnvSession(kv, config.sessionId)
    if (res?.reason === 'imported') logger.info("🔑 SESSION_ID chargé depuis les variables d'environnement")
    if (res?.reason === 'revoked') {
      logger.warn("Ce SESSION_ID a été déconnecté : refais l'appairage depuis le site puis mets à jour la variable SESSION_ID.")
    }
  } catch (err) {
    logger.error({ err: err?.message }, 'SESSION_ID invalide : vérifie la variable SESSION_ID')
  }

  const wa = new WhatsAppManager({ kv, log: logger })
  const client = new NvidiaClient({ apiKey: config.nvidiaApiKey, baseUrl: config.nvidiaBaseUrl, log: logger })
  if (!client.configured) logger.warn('⚠️ NVIDIA_API_KEY manquante : le bot ne pourra pas répondre.')
  const generator = new CosmosClient({ apiKey: config.nvidiaApiKey, url: config.cosmos.url, options: config.cosmos, log: logger })
  const ai = new AIEngine({ client, settings, timeZone: config.timeZone, generator })
  const media = new MediaService({ options: config.media, log: logger, kv })
  const bot = new Bot({ wa, kv, settings, ai, config, log: logger, media })
  // Appels vocaux IA : gratuits et sans NVIDIA (voix Piper, écoute Groq / Gemini / whisper.cpp, IA Z.ai GLM Flash / Gemini)
  const callClient = createCallAiClient({ config, nvidia: client, log: logger })
  const calls = new CallService({ wa, settings, config, client: callClient, log: logger, bot })
  bot.calls = calls
  bot.attach()
  // .song / .video : prépare yt-dlp et ffmpeg en arrière-plan (téléchargés au besoin)
  media.warmup().catch((err) => logger.warn({ err: err?.message }, 'Préparation de .song/.video impossible'))

  // Chaque nouveau socket Baileys (connexion, reconnexion après le relais GitHub Actions…) reçoit son gestionnaire d'appels
  wa.on('open', () => {
    wa.waitForSocketOpen()
      .then((sock) => calls.attach(sock))
      .then(() => {
        logger.info('📞 Service d’appels IA branché (préparation des voix et de l’écoute en arrière-plan…)')
        calls.warmup() // télécharge Piper / whisper / voix en arrière-plan (1 seule fois)
      })
      .catch((err) => logger.warn({ err: err?.message }, 'Appels IA indisponibles'))
  })
  wa.on('close', () => {
    calls.detach().catch((err) => logger.warn({ err: err?.message }, 'Arrêt des appels IA'))
  })

  const server = createHealthServer({ wa, pairingSiteUrl: config.pairingSiteUrl })
  server.listen(config.port, '0.0.0.0', () => logger.info(`🩺 Sonde de vie sur le port ${config.port} (/health)`))

  if (wa.hasSession()) {
    wa.start().catch((err) => logger.error({ err: err?.message }, 'Connexion WhatsApp impossible'))
  } else {
    logger.info(`📱 Aucune session WhatsApp : génère ton SESSION_ID sur ${config.pairingSiteUrl} puis colle-le dans la secret SESSION_ID de ton dépôt GitHub.`)
  }

  // Signal de vie dans MongoDB (lu par la page /admin du site d'appairage) : pas d'URL publique sur GitHub Actions
  const heartbeat = startHeartbeat({ wa, config, log: logger })

  let stopping = false
  const shutdown = async (signal) => {
    if (stopping) return
    stopping = true
    logger.info({ signal }, 'Arrêt en cours…')
    setTimeout(() => process.exit(0), 8000).unref()
    try {
      await calls.detach()
    } catch {}
    try {
      wa.stop()
    } catch {}
    server.close()
    try {
      await heartbeat.stop()
    } catch {}
    try {
      await kv.flush()
    } catch {}
    try {
      await kv.close()
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

process.on('unhandledRejection', (err) => logger.error({ err: err?.message || String(err) }, 'Promesse rejetée non gérée'))
process.on('uncaughtException', (err) => logger.error({ err: err?.message, stack: err?.stack }, 'Exception non gérée'))

main().catch((err) => {
  logger.error({ err: err?.message, stack: err?.stack }, 'Échec du démarrage')
  process.exit(1)
})
