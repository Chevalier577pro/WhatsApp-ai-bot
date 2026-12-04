/**
 * Signal de vie dans MongoDB (collection "heartbeat", document "bot").
 * Sur GitHub Actions le bot n'a pas d'adresse publique : le site d'appairage (page /admin)
 * lit ce document pour afficher « Connecté ✅ / injoignable ». Inactif sans MONGODB_URI.
 */
const EVERY_MS = 45_000

export function startHeartbeat({ wa, config, log }) {
  if (!config.mongoUri) return { stop: async () => {} }
  const runUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null
  let client = null
  let col = null
  let timer = null
  let stopped = false

  async function collection() {
    if (col) return col
    const { MongoClient } = await import('mongodb')
    const c = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 10_000 })
    await c.connect()
    client = c
    col = c.db(config.mongoDb).collection('heartbeat')
    return col
  }

  async function beat(statusOverride) {
    try {
      const c = await collection()
      await c.updateOne(
        { _id: 'bot' },
        {
          $set: {
            status: statusOverride || wa.status,
            connected: !statusOverride && Boolean(wa.connected),
            uptime: Math.round(process.uptime()),
            at: Date.now(),
            runUrl,
            botName: config.botName,
          },
        },
        { upsert: true },
      )
    } catch (err) {
      log.debug?.({ err: err?.message }, 'Signal de vie non envoyé')
    }
  }

  beat()
  timer = setInterval(() => !stopped && beat(), EVERY_MS)
  timer.unref()

  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      await Promise.race([beat('restarting'), new Promise((r) => setTimeout(r, 3000))])
      try {
        await client?.close()
      } catch {}
    },
  }
}
