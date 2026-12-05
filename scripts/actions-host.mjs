#!/usr/bin/env node
/**
 * Hôte GitHub Actions du bot WhatsApp IA (remplace Render).
 *
 * Un job GitHub Actions dure 6 h maximum : ce script fait donc tourner le bot pendant ~5 h 45,
 * puis passe le relais à un nouveau run (workflow_dispatch) qui attend que l'ancien soit terminé
 * (jamais deux instances avec le même SESSION_ID : WhatsApp refuserait le 2e). Un cron sert de
 * filet de sécurité si la chaîne se casse. Le bot est relancé tout seul s'il plante.
 *
 * Modes :
 *   node scripts/actions-host.mjs --guard   → décide s'il faut démarrer (écrit skip=true|false dans $GITHUB_OUTPUT)
 *   node scripts/actions-host.mjs           → fait tourner le bot
 */
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'

const env = process.env
const int = (k, f) => { const n = parseInt(env[k] ?? '', 10); return Number.isFinite(n) ? n : f }
const clamp = (n, a, b) => Math.min(b, Math.max(a, n))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

const REPO = env.GITHUB_REPOSITORY || ''
const RUN_ID = Number(env.GITHUB_RUN_ID || 0)
const WORKFLOW = env.WORKFLOW_FILE || 'bot.yml'
const REF = env.GITHUB_REF_NAME || 'main'
const ENABLED = String(env.HOST_ENABLED ?? 'true').toLowerCase() !== 'false'
const PORT = int('PORT', 3000)
const RUN_MINUTES = clamp(int('RUN_MINUTES', 345), 2, 350)
const HANDOVER_MINUTES = clamp(int('HANDOVER_MINUTES', 4), 0, 30)
const WAIT_MINUTES = clamp(int('PREDECESSOR_WAIT_MINUTES', 20), 1, 60)
const jobStart = int('JOB_START_EPOCH', 0) * 1000 || Date.now()
const deadline = jobStart + RUN_MINUTES * 60_000

// ───────────── Aides GitHub (CLI gh, préinstallée sur les runners) ─────────────
const run = (cmd, args, { timeout = 60_000, cwd } = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { env, timeout, cwd, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 400)))
    else resolve(String(stdout))
  })
})
const gh = (args, o) => run('gh', args, o)
async function listRuns(status) {
  const out = await gh(['api', `repos/${REPO}/actions/workflows/${WORKFLOW}/runs?status=${status}&per_page=50`, '--jq', '[.workflow_runs[] | {id: .id, event: .event}]'])
  return JSON.parse(out || '[]')
}
function setOutput(key, value) {
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  log(`output ${key}=${value}`)
}
function summary(md) {
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, md + '\n')
}

// ───────────── Mode --guard ─────────────
async function guard() {
  if (!ENABLED) { log('⏹️ Désactivé (variable HOST_ENABLED=false) : on ne démarre pas.'); return setOutput('skip', 'true') }
  if (env.GITHUB_EVENT_NAME === 'schedule' && REPO) {
    try {
      const [a, b] = await Promise.all([listRuns('in_progress'), listRuns('queued')])
      const others = [...a, ...b].filter((r) => r.id !== RUN_ID)
      if (others.length) { log(`✅ Déjà en cours (run ${others[0].id}) : le cron ne fait rien.`); return setOutput('skip', 'true') }
      log('⚠️ Aucun run actif : le cron relance le site.')
    } catch (e) { log('Vérification impossible, on démarre quand même :', e.message) }
  }
  setOutput('skip', 'false')
}

// ───────────── Relais entre deux runs ─────────────
async function waitForPredecessor() {
  if (!REPO || !RUN_ID) return true
  const t0 = Date.now(); let errors = 0; let announced = false
  while (true) {
    try {
      const older = (await listRuns('in_progress')).filter((r) => r.id < RUN_ID)
      errors = 0
      if (!older.length) return true
      if (!announced) { log(`⏳ Attente de la fin du run précédent (${older.map((r) => r.id).join(', ')})…`); announced = true }
    } catch (e) {
      if (++errors >= 3) { log('API GitHub injoignable, on démarre sans attendre :', e.message); return true }
    }
    if (Date.now() - t0 > WAIT_MINUTES * 60_000) return false
    await sleep(8000)
  }
}
async function dispatchSuccessor() {
  if (!ENABLED || !REPO) return
  try {
    await gh(['workflow', 'run', WORKFLOW, '--repo', REPO, '--ref', REF])
    log('🔁 Relais lancé : le prochain run démarre et attend la fin de celui-ci.')
  } catch (e) { log('⚠️ Relais impossible (le cron prendra le relais) :', e.message) }
}

// ───────────── Processus supervisés ─────────────
const children = new Set()
let stopping = false
let stopResolve
const stopped = new Promise((r) => { stopResolve = r })
function stop(reason) {
  if (stopping) return
  stopping = true
  log(`🛑 Arrêt (${reason})…`)
  for (const c of children) { try { c.kill('SIGTERM') } catch {} }
  setTimeout(() => { for (const c of children) { try { c.kill('SIGKILL') } catch {} } stopResolve() }, 12_000).unref()
  const check = setInterval(() => { if (!children.size) { clearInterval(check); stopResolve() } }, 300)
}
function supervise(name, cmd, args, { onLine, extraEnv } = {}) {
  let fails = 0
  const loop = async () => {
    while (!stopping) {
      const started = Date.now()
      const proc = spawn(cmd, args, { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
      children.add(proc)
      const feed = (buf) => {
        for (const line of String(buf).split(/\r?\n/)) {
          if (!line.trim()) continue
          if (onLine) onLine(line)
          console.log(`[${name}] ${line}`)
        }
      }
      proc.stdout.on('data', feed); proc.stderr.on('data', feed)
      const code = await new Promise((r) => { proc.on('exit', (c, s) => r(c ?? s)); proc.on('error', () => r('error')) })
      children.delete(proc)
      if (stopping) return
      fails = Date.now() - started > 90_000 ? 0 : fails + 1
      log(`⚠️ ${name} s'est arrêté (${code}).`)
      if (fails >= 8) { log(`❌ ${name} plante en boucle, abandon.`); process.exitCode = 1; stop('crash'); return }
      await sleep(Math.min(30_000, 2000 * 2 ** fails))
    }
  }
  loop()
}

// ───────────── Programme principal ─────────────
async function main() {
  if (process.argv.includes('--guard')) return guard()
  log(`🚀 Hôte GitHub Actions · run ${RUN_ID || 'local'} · durée prévue ${RUN_MINUTES} min`)
  if (!(await waitForPredecessor())) {
    log('Une autre instance est toujours active : ce run se retire (elle assure la suite).')
    return setOutput('handover', 'false')
  }
  const handoverAt = deadline - HANDOVER_MINUTES * 60_000
  setTimeout(() => { if (!stopping) dispatchSuccessor() }, Math.max(0, handoverAt - Date.now())).unref()
  setTimeout(() => stop('fin de la durée du run (relais)'), Math.max(0, deadline - Date.now())).unref()
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))

  const [owner, name] = REPO ? REPO.split('/') : ['', '']
  summary(`### 🤖 Bot WhatsApp en ligne\n\nRun démarré le ${new Date(jobStart).toISOString()} · relais prévu vers ${new Date(deadline).toISOString()}` + (REPO ? `\n\n[Voir tous les runs](https://github.com/${owner}/${name}/actions/workflows/${WORKFLOW})` : ''))
  supervise('bot', process.execPath, ['src/index.js'], { extraEnv: { PORT: String(PORT) } })
  await stopped
  setOutput('handover', Date.now() >= deadline - 5000 ? 'true' : 'false')
  log('👋 Terminé.')
}
main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1) })
