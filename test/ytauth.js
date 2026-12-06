// Tests hors ligne du système de cookies YouTube (coffre, renouvellement, alertes, stratégie, commande .ytcookies).
// Un FAUX yt-dlp simule YouTube : il réécrit le fichier de cookies (rotation), refuse l'accès « robot », etc.
// Usage : node test/ytauth.js
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

import { KVStore } from '../src/storage/kv.js'
import { Settings } from '../src/settings.js'
import { Bot } from '../src/bot/handler.js'
import { MediaService, explainError } from '../src/media/youtube.js'
import { YtAuth, KV_KEY, inspectCookies, parseCookies, decodeCookies } from '../src/media/ytauth.js'

const silent = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => silent }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-yt-'))
const newKv = (name) => KVStore.create({ dataDir: path.join(tmp, name), log: silent })
const results = []

async function test(name, fn) {
  try {
    await fn()
    results.push(true)
    console.log(`✅ ${name}`)
  } catch (err) {
    results.push(false)
    console.error(`❌ ${name}\n   ${err?.stack || err}`)
  }
}

// ─────────────── Faux yt-dlp ───────────────
// Comportement piloté par un fichier JSON : { mode, rotation } ; chaque appel est noté dans un journal.
const CFG = path.join(tmp, 'fake-cfg.json')
const LOG = path.join(tmp, 'fake-calls.jsonl')
const FAKE = path.join(tmp, 'fake-ytdlp.mjs')
await fs.writeFile(
  FAKE,
  `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2026.01.01'); process.exit(0) }
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(CFG)}, 'utf8'))
const ci = args.indexOf('--cookies')
const cookieFile = ci >= 0 ? args[ci + 1] : null
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ cookies: !!cookieFile, mode: cfg.mode, url: args.at(-1) }) + '\\n')
const bot = "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication."
const stale = 'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.'
const fail = (text) => { console.error(text); process.exit(1) }
if (cfg.mode === 'private') fail('ERROR: [youtube] abc: Private video. Sign in if you have been granted access to this video')
if (cfg.mode === 'blocked' || (cfg.mode === 'needcookies' && !cookieFile)) fail(bot)
if (cfg.mode === 'dead') {
  if (cookieFile) {
    // YouTube ferme la session : les cookies de connexion disparaissent du fichier
    fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\\n.youtube.com\\tTRUE\\t/\\tTRUE\\t2000000000\\tVISITOR_INFO1_LIVE\\tabc\\n')
    console.error(stale)
  }
  fail(bot)
}
if (cookieFile && cfg.rotate) {
  // YouTube renouvelle le cookie à chaque utilisation
  const n = (cfg.n = (cfg.n || 0) + 1)
  fs.writeFileSync(${JSON.stringify(CFG)}, JSON.stringify(cfg))
  const text = fs.readFileSync(cookieFile, 'utf8').replace(/(__Secure-1PSIDTS\\t)\\S+/, '$1rotated' + n)
  fs.writeFileSync(cookieFile, text)
}
if (args.includes('-J')) { console.log(JSON.stringify({ entries: [{ id: 'abcdefghijk', title: 'Test', duration: 100, ie_key: 'Youtube' }] })); process.exit(0) }
if (args.some((a) => String(a).startsWith('after_move'))) {
  const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4')
  fs.writeFileSync(out, 'fake-video')
  console.log(JSON.stringify({ id: 'abcdefghijk', title: 'Test', filepath: out, ext: 'mp4' }))
  process.exit(0)
}
console.log('jNQXAC9IVRw')
`,
  { mode: 0o755 },
)
const setFake = (cfg) => fs.writeFile(CFG, JSON.stringify(cfg))
const calls = async () =>
  (await fs.readFile(LOG, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
const resetCalls = () => fs.rm(LOG, { force: true })

const cookieFile = (psidts = 'v1', extra = '') =>
  [
    '# Netscape HTTP Cookie File',
    `.youtube.com\tTRUE\t/\tTRUE\t2000000000\t__Secure-1PSID\tAAA`,
    `.youtube.com\tTRUE\t/\tTRUE\t2000000000\t__Secure-3PSID\tBBB`,
    `.youtube.com\tTRUE\t/\tTRUE\t2000000000\t__Secure-1PSIDTS\t${psidts}`,
    `.youtube.com\tTRUE\t/\tTRUE\t2000000000\tLOGIN_INFO\tCCC`,
    extra,
  ]
    .filter(Boolean)
    .join('\n') + '\n'

let n = 0
async function makeService({ seed = cookieFile(), mode = 'auto', kv, kvName } = {}) {
  const store = kv || (await newKv(kvName || `svc${++n}`))
  const svc = new MediaService({
    options: { ytdlpPath: FAKE, cookies: seed || '', cookiesMode: mode },
    log: silent,
    kv: store,
  })
  svc.alerts = []
  svc.setAlert(async (text) => svc.alerts.push(text))
  await svc.auth.load()
  return { svc, kv: store, bin: await svc.ytdlp() }
}
const run = (svc, bin, url = 'https://www.youtube.com/watch?v=abcdefghijk', opts) =>
  svc.runYt(bin, null, (common) => [...common, '--simulate', '--', url], opts)

// ─────────────── Format des cookies ───────────────

await test('Cookies : un compte connecté est accepté, le reste est refusé avec un message clair', () => {
  const ok = inspectCookies(cookieFile())
  assert.equal(ok.ok, true)
  assert.equal(ok.expiresAt, 2000000000 * 1000)
  assert.ok(ok.loginCount >= 3)
  assert.match(inspectCookies('').error, /aucun cookie/i)
  assert.match(inspectCookies('# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t2000000000\tSID\tabc\n').error, /autre site/i)
  assert.match(inspectCookies('# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tVISITOR_INFO1_LIVE\tabc\n').error, /connexion/i)
  const expired = cookieFile().replace(/2000000000/g, '1000000000')
  assert.equal(inspectCookies(expired).ok, false, 'cookies expirés refusés')
  assert.equal(parseCookies('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-1PSID\tx')[0].name, '__Secure-1PSID', 'lignes #HttpOnly_ lues')
  assert.equal(inspectCookies(decodeCookies(Buffer.from(cookieFile()).toString('base64'))).ok, true, 'base64 accepté')
})

// ─────────────── Coffre : renouvellement et persistance ───────────────

await test('Coffre : les cookies renouvelés par YouTube sont gardés et réutilisés au prochain appel', async () => {
  await setFake({ mode: 'ok', rotate: true })
  const { svc, kv, bin } = await makeService({ mode: 'always' })
  await run(svc, bin)
  assert.match(kv.get(KV_KEY).cookies, /rotated1/, 'version renouvelée sauvegardée')
  assert.equal(svc.auth.renewed, 1)
  await run(svc, bin)
  assert.match(kv.get(KV_KEY).cookies, /rotated2/, "le 2e appel est parti de la version renouvelée, pas de l'ancienne")
  assert.equal(svc.auth.renewed, 2)
})

await test('Coffre : après un redémarrage, la version renouvelée est utilisée (pas le vieux secret)', async () => {
  await setFake({ mode: 'ok', rotate: true, n: 10 })
  const first = await makeService({ mode: 'always', kvName: 'persist' })
  await run(first.svc, first.bin)
  await first.kv.flush()
  const kv2 = await newKv('persist') // « redémarrage » : le disque est relu
  const second = await makeService({ mode: 'always', kv: kv2 })
  assert.match(second.svc.auth.rec.cookies, /rotated11/)
  assert.doesNotMatch(second.svc.auth.rec.cookies, /\tv1\n/)
})

await test('Coffre : un NOUVEAU secret remplace la version sauvegardée, un secret inchangé non', async () => {
  await setFake({ mode: 'ok', rotate: true })
  const a = await makeService({ mode: 'always', kvName: 'seed' })
  await run(a.svc, a.bin)
  await a.kv.flush()
  const same = await makeService({ mode: 'always', kv: await newKv('seed') })
  assert.match(same.svc.auth.rec.cookies, /rotated/, 'même secret → on garde la version renouvelée')
  const fresh = await makeService({ mode: 'always', kv: await newKv('seed'), seed: cookieFile('brandnew') })
  assert.match(fresh.svc.auth.rec.cookies, /brandnew/, 'nouveau secret → il remplace')
})

await test('.ytcookies : un fichier envoyé par WhatsApp n’est pas écrasé par le vieux secret au redémarrage', async () => {
  const a = await makeService({ kvName: 'manual' })
  const info = await a.svc.auth.setCookies(cookieFile('fromwhatsapp'))
  assert.equal(info.ok, true)
  await a.kv.flush()
  const b = await makeService({ kv: await newKv('manual') })
  assert.match(b.svc.auth.rec.cookies, /fromwhatsapp/)
  await assert.rejects(() => a.svc.auth.setCookies('n importe quoi'), /cookies\.txt/)
  await assert.rejects(() => a.svc.auth.setCookies('# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tPREF\tx\n'), /connexion/i)
  assert.match(a.svc.auth.rec.cookies, /fromwhatsapp/, 'un mauvais fichier ne remplace pas le bon')
  await a.svc.auth.clear()
  assert.equal(a.svc.auth.state, 'none')
  await a.kv.flush()
  const c = await makeService({ kv: await newKv('manual') })
  assert.equal(c.svc.auth.state, 'none', 'après reset, le secret ne revient pas tout seul')
})

// ─────────────── Stratégie : sans cookies d'abord, cookies si YouTube bloque ───────────────

await test('Stratégie auto : sans cookies d’abord (le compte reste tranquille), cookies seulement si YouTube bloque', async () => {
  await setFake({ mode: 'ok' })
  await resetCalls()
  const { svc, bin } = await makeService()
  const ok = await run(svc, bin)
  assert.equal(ok.code, 0)
  assert.deepEqual((await calls()).map((c) => c.cookies), [false], 'un seul appel, sans cookies')

  await setFake({ mode: 'needcookies' })
  await resetCalls()
  const res = await run(svc, bin)
  assert.equal(res.code, 0, 'réussi grâce aux cookies')
  assert.equal(res.mode, 'cookies')
  assert.deepEqual((await calls()).map((c) => c.cookies), [false, true], 'sans cookies (refusé) puis avec')

  await resetCalls()
  await run(svc, bin)
  assert.deepEqual((await calls()).map((c) => c.cookies), [true], 'après un blocage, cookies directement (30 min)')
})

await test('Stratégie always : cookies d’abord', async () => {
  await setFake({ mode: 'ok' })
  await resetCalls()
  const { svc, bin } = await makeService({ mode: 'always' })
  await run(svc, bin)
  assert.deepEqual((await calls()).map((c) => c.cookies), [true])
})

await test('Erreur de la vidéo (privée…) : pas de deuxième essai inutile', async () => {
  await setFake({ mode: 'private' })
  await resetCalls()
  const { svc, bin } = await makeService()
  const res = await run(svc, bin)
  assert.notEqual(res.code, 0)
  assert.equal((await calls()).length, 1)
  assert.match(explainError(res.stderr), /privée/)
})

await test('Autres sites (TikTok…) : jamais de cookies Google', async () => {
  await setFake({ mode: 'ok' })
  await resetCalls()
  const { svc, bin } = await makeService({ mode: 'always' })
  const dir = await fs.mkdtemp(path.join(tmp, 'dl-'))
  const { file } = await svc.download({ bin, ffmpeg: null, url: 'https://www.tiktok.com/@a/video/1', dir, kind: 'audio', maxSeconds: 900 })
  assert.ok(file)
  assert.deepEqual((await calls()).map((c) => c.cookies), [false])
  await resetCalls()
  await svc.download({ bin, ffmpeg: null, url: 'https://www.youtube.com/watch?v=abcdefghijk', dir, kind: 'audio', maxSeconds: 900 })
  assert.deepEqual((await calls()).map((c) => c.cookies), [true], 'YouTube en mode always : avec cookies')
})

await test('Copies de travail : aucun fichier de cookies ne traîne après un appel', async () => {
  await setFake({ mode: 'ok', rotate: true })
  const { svc, bin } = await makeService({ mode: 'always' })
  await run(svc, bin)
  const left = (await fs.readdir(path.join(os.tmpdir(), 'wa-bot-media')).catch(() => [])).filter((f) => f.startsWith(`cookies-${process.pid}-`))
  assert.deepEqual(left, [])
})

// ─────────────── Cookies morts ───────────────

await test('Cookies morts : détectés, le bot repasse sans cookies, UNE alerte WhatsApp, plus de cookies envoyés', async () => {
  await setFake({ mode: 'dead' })
  await resetCalls()
  const { svc, bin, kv } = await makeService({ mode: 'always' })
  const res = await run(svc, bin)
  assert.notEqual(res.code, 0)
  assert.equal(svc.auth.state, 'invalid')
  assert.equal(kv.get(KV_KEY).state, 'invalid', 'état sauvegardé')
  assert.deepEqual((await calls()).map((c) => c.cookies), [true, false], 'avec cookies (mort) puis sans')
  assert.equal(svc.alerts.length, 1)
  assert.match(svc.alerts[0], /\.ytcookies/)
  assert.match(explainError(res.stderr), /cookies YouTube ont expiré/, 'message utilisateur clair')

  await resetCalls()
  await run(svc, bin)
  assert.deepEqual((await calls()).map((c) => c.cookies), [false], 'plus aucun cookie envoyé')
  assert.equal(svc.alerts.length, 1, "pas d'alerte en double")
  assert.match(svc.statusText(), /expirés/)

  // Nouveau fichier envoyé → tout repart
  await setFake({ mode: 'ok' })
  await svc.auth.setCookies(cookieFile('renewed'))
  assert.equal(svc.auth.state, 'ok')
  assert.match(svc.statusText(), /cookies YouTube ✅/)
})

await test('Test de validité (toutes les 12 h) : détecte une session morte AVANT qu’un .song échoue', async () => {
  await setFake({ mode: 'ok' })
  const good = await makeService()
  const r1 = await good.svc.checkCookies()
  assert.equal(r1.ok, true)
  assert.ok(good.svc.auth.describe().checkedAt)

  await setFake({ mode: 'dead' })
  const bad = await makeService()
  const r2 = await bad.svc.checkCookies()
  assert.equal(r2.ok, false)
  assert.equal(r2.state, 'invalid')
  assert.equal(bad.svc.alerts.length, 1)

  const none = await makeService({ seed: '' })
  assert.equal((await none.svc.checkCookies()).state, 'none')
})

await test('Alerte : au plus une par jour', async () => {
  let now = 1_000_000
  const auth = new YtAuth({ kv: await newKv('alert'), dir: path.join(tmp, 'a'), seeds: { cookies: cookieFile() }, now: () => now })
  const sent = []
  auth.onAlert = async (t) => sent.push(t)
  await auth.load()
  await auth.alert('a')
  await auth.alert('b')
  assert.equal(sent.length, 1)
  now += 25 * 60 * 60_000
  await auth.alert('c')
  assert.equal(sent.length, 2)
})

// ─────────────── Commande WhatsApp .ytcookies ───────────────

class FakeWA extends EventEmitter {
  constructor() {
    super()
    this.me = { id: '33600000000@s.whatsapp.net', lid: '99999999@lid', number: '33600000000', name: 'Alex' }
    this.connected = true
    this.status = 'connected'
    this.sent = []
    this.deleted = []
    this.botIds = new Set()
    this.count = 0
  }
  selfJid() { return this.me.id }
  myIds() { return [this.me.id, this.me.lid] }
  isBotMessage(id) { return this.botIds.has(id) }
  async send(jid, content, options = {}) {
    const id = `BOT${++this.count}`
    this.botIds.add(id)
    this.sent.push({ jid, text: content?.text ?? '', content, options })
    return { key: { id, remoteJid: jid, fromMe: true } }
  }
  async react() { return true }
  async presence() {}
  async downloadMedia(msg) { return msg._buf }
  async deleteForEveryone(jid, key) { this.deleted.push({ jid, key }) }
  async groupMetadata(jid) { return { id: jid, subject: 'G', participants: [] } }
  exportSession() { return 'WAI~test' }
  hasSession() { return true }
  publicStatus() { return { status: 'connected', connected: true, me: null, pairing: null, qr: null, lastError: null, hasSession: true } }
}
let seq = 0
const stamp = () => Math.floor(Date.now() / 1000)
const text = (jid, body) => ({ key: { remoteJid: jid, fromMe: true, id: `T${++seq}` }, message: { conversation: body }, pushName: 'Alex', messageTimestamp: stamp() })
const doc = (jid, buf, fileName, caption) => ({
  key: { remoteJid: jid, fromMe: true, id: `D${++seq}` },
  message: { documentMessage: { fileName, mimetype: 'text/plain', fileLength: buf.length, caption } },
  pushName: 'Alex',
  messageTimestamp: stamp(),
  _buf: buf,
})

await test('.ytcookies : guide, import du fichier par WhatsApp, message effacé, test, alerte dans « Moi », reset', async () => {
  await setFake({ mode: 'ok' })
  const kv = await newKv('cmd')
  const settings = new Settings(kv)
  settings.set('replyDelay', 0)
  const wa = new FakeWA()
  const media = new MediaService({ options: { ytdlpPath: FAKE, cookiesMode: 'auto' }, log: silent, kv })
  const bot = new Bot({ wa, kv, settings, ai: { client: { configured: true } }, config: { prefix: '.', botName: 'Nova', ownerName: '', timeZone: 'Europe/Paris' }, log: silent, media })
  bot.attach()
  const self = wa.me.id
  const up = async (msg, wait = 150) => {
    await bot.onUpsert({ messages: [msg], type: 'notify' })
    await sleep(wait)
  }
  const last = () => wa.sent.filter((s) => s.jid === self).map((s) => s.text)
  const all = () => last().join('\n---\n')

  await up(text(self, '.ytcookies'))
  assert.match(all(), /Aucun compte YouTube connecté/)
  assert.match(all(), /fenêtre de navigation privée/)
  assert.match(all(), /robots\.txt/)

  // mauvais fichier
  await up(doc(self, Buffer.from('coucou'), 'cookies.txt', '.ytcookies'))
  assert.match(all(), /❌/)
  assert.equal(media.auth.state, 'none')

  // bon fichier
  await up(doc(self, Buffer.from(cookieFile('imported')), 'cookies.txt', '.ytcookies'), 600)
  assert.match(all(), /Compte YouTube connecté/)
  assert.match(all(), /effacé de la discussion/)
  assert.ok(wa.deleted.length >= 1, 'le message qui contient les cookies est supprimé')
  assert.match(all(), /Test réussi/)
  assert.equal(media.auth.state, 'ok')
  assert.match(kv.get(KV_KEY).cookies, /imported/)

  // état
  await up(text(self, '.ytcookies'))
  assert.match(last().at(-1), /Compte YouTube connecté ✅/)
  assert.match(last().at(-1), /fichier local|MongoDB/)

  // test à la demande
  await up(text(self, '.ytcookies test'), 600)
  assert.match(all(), /Les cookies fonctionnent/)

  // alerte de session morte → arrive dans « Moi »
  await setFake({ mode: 'dead' })
  await media.checkCookies()
  await sleep(100)
  assert.match(all(), /Cookies YouTube expirés/)
  await up(text(self, '.ytcookies'))
  assert.match(last().at(-1), /session expirée/)

  // reset
  await up(text(self, '.ytcookies reset'))
  assert.match(last().at(-1), /déconnecté/)
  assert.equal(media.auth.state, 'none')
})

await test('.ytcookies est réservé au propriétaire (un contact ne peut pas remplacer tes cookies)', async () => {
  await setFake({ mode: 'ok' })
  const kv = await newKv('cmd-public')
  const settings = new Settings(kv)
  const wa = new FakeWA()
  const media = new MediaService({ options: { ytdlpPath: FAKE }, log: silent, kv })
  const bot = new Bot({ wa, kv, settings, ai: { client: { configured: true } }, config: { prefix: '.', botName: 'Nova', ownerName: '' }, log: silent, media })
  bot.attach()
  const friend = '33611111111@s.whatsapp.net'
  await bot.onUpsert({
    messages: [{ key: { remoteJid: friend, fromMe: false, id: 'X1' }, message: { documentMessage: { fileName: 'c.txt', mimetype: 'text/plain', caption: '.ytcookies' } }, pushName: 'Bob', messageTimestamp: stamp(), _buf: Buffer.from(cookieFile('evil')) }],
    type: 'notify',
  })
  await sleep(200)
  assert.equal(media.auth.state, 'none')
  assert.equal(kv.get(KV_KEY), undefined)
})

const passed = results.filter(Boolean).length
console.log(`\n${passed}/${results.length} tests réussis (cookies YouTube)`)
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
process.exit(passed === results.length ? 0 : 1)
