// Tests hors ligne des nouvelles fonctionnalités : fichiers, .ai pour les contacts, commandes par l'IA, programmation.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { zipSync, strToU8 } from 'fflate'

import { KVStore } from '../src/storage/kv.js'
import { Settings } from '../src/settings.js'
import { Bot } from '../src/bot/handler.js'
import { readFile, formatForAI } from '../src/ai/reader.js'
import { parseActions } from '../src/ai/actions.js'
import { buildMessages, buildSystemPrompt } from '../src/ai/engine.js'
import { parseWhen, parseDurationMinutes, formatLocalIso, formatWhen, zonedToUtc } from '../src/utils/when.js'

const silent = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => silent }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-feat-'))
const newKv = (name) => KVStore.create({ dataDir: path.join(tmp, name), log: silent })
const TZ = 'Europe/Paris'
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

// ---------- outils ----------

function makePdf(text) {
  const stream = `BT /F1 18 Tf 20 80 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offs = []
  objs.forEach((o, i) => {
    offs.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return Buffer.from(out)
}

class FakeWA extends EventEmitter {
  constructor() {
    super()
    this.me = { id: '33600000000@s.whatsapp.net', lid: '99999999@lid', number: '33600000000', name: 'Alex' }
    this.connected = true
    this.sent = []
    this.deleted = []
    this.botIds = new Set()
    this.count = 0
    this.unknown = new Set()
  }
  selfJid() {
    return this.me.id
  }
  myIds() {
    return [this.me.id, this.me.lid]
  }
  isBotMessage(id) {
    return this.botIds.has(id)
  }
  async send(jid, content, options = {}) {
    const id = `BOT${++this.count}`
    this.botIds.add(id)
    this.sent.push({ jid, text: content?.text ?? '', content, options })
    return { key: { id, remoteJid: jid, fromMe: true } }
  }
  async react() {
    return true
  }
  async presence() {}
  async downloadMedia(msg) {
    return msg._buf || Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
  }
  async deleteForEveryone(jid, key) {
    this.deleted.push({ jid, key })
  }
  async groupMetadata() {
    return null
  }
  async checkNumber(digits) {
    return this.unknown.has(digits) ? null : `${digits}@s.whatsapp.net`
  }
  textsTo(jid) {
    return this.sent.filter((s) => s.jid === jid).map((s) => s.text)
  }
}

let seq = 0
const stamp = () => Math.floor(Date.now() / 1000)
const text = (remoteJid, body, { fromMe = false, pushName = 'Bob' } = {}) => ({
  key: { remoteJid, fromMe, id: `T${++seq}` },
  message: { conversation: body },
  pushName,
  messageTimestamp: stamp(),
})
const doc = (remoteJid, buf, fileName, mimetype, caption = '', { fromMe = false } = {}) => ({
  key: { remoteJid, fromMe, id: `D${++seq}` },
  message: { documentMessage: { fileName, mimetype, fileLength: buf.length, ...(caption ? { caption } : {}) } },
  pushName: 'Bob',
  messageTimestamp: stamp(),
  _buf: buf,
})
const photo = (remoteJid, caption = '') => ({
  key: { remoteJid, fromMe: false, id: `P${++seq}` },
  message: { imageMessage: { mimetype: 'image/jpeg', ...(caption ? { caption } : {}) } },
  pushName: 'Bob',
  messageTimestamp: stamp(),
})

function makeAI() {
  return {
    calls: [],
    tasks: [],
    looked: [],
    next: null,
    client: { configured: true, listModels: async () => ['org/a'] },
    async reply(args) {
      this.calls.push(args)
      return this.next ? this.next(args) : { text: 'Réponse IA', files: [], cmds: [], schedules: [], tags: [] }
    },
    async task(args) {
      this.tasks.push(args)
      return { text: 'Joyeux anniversaire Valentin ! 🎂', files: [], cmds: [], schedules: [], tags: [] }
    },
    async describeImage(args) {
      this.looked.push(args)
      return { text: `image n°${this.looked.length}` }
    },
    async ask(q) {
      return { text: `Réponse à : ${q}`, files: [] }
    },
    async test() {
      return { text: 'ok', ms: 1 }
    },
  }
}

async function makeBot(name, { publicAi = false } = {}) {
  const kv = await newKv(name)
  const settings = new Settings(kv)
  settings.set('replyDelay', 0)
  settings.set('publicAi', publicAi)
  const wa = new FakeWA()
  const ai = makeAI()
  const config = { prefix: '.', botName: 'Nova', ownerName: 'Alex', timeZone: TZ, defaultCountryCode: '33', docMaxChars: 60000, docMaxMb: 30 }
  const bot = new Bot({ wa, kv, settings, ai, config, log: silent })
  const up = async (msg, wait = 80) => {
    await bot.onUpsert({ messages: [msg], type: 'notify' })
    await sleep(wait)
  }
  return { kv, settings, wa, ai, bot, up, self: wa.me.id, friend: '33611111111@s.whatsapp.net' }
}

// ---------- dates ----------

const NOW = zonedToUtc(2026, 5, 12, 10, 0, TZ) // mardi 12 mai 2026, 10h00 à Paris
const at = (input) => parseWhen(input, { now: NOW, tz: TZ }).at
const local = (ms) => formatLocalIso(ms, TZ)

await test('Dates : demain 16h, dans 2h, jour de la semaine, date, ISO, erreurs', () => {
  assert.equal(local(at('demain 16h')), '2026-05-13 16:00')
  assert.equal(local(at('demain à 16h30')), '2026-05-13 16:30')
  assert.equal(local(at('après-demain 9h')), '2026-05-14 09:00')
  assert.equal(local(at('dans 2h')), '2026-05-12 12:00')
  assert.equal(local(at('dans 1h30')), '2026-05-12 11:30')
  assert.equal(local(at('dans 45 minutes')), '2026-05-12 10:45')
  assert.equal(local(at('dans 3 jours')), '2026-05-15 10:00')
  assert.equal(local(at('16h')), '2026-05-12 16:00')
  assert.equal(local(at('9h')), '2026-05-13 09:00', "9h est passé aujourd'hui : demain")
  assert.equal(local(at('ce soir')), '2026-05-12 20:00')
  assert.equal(local(at('vendredi 18h')), '2026-05-15 18:00')
  assert.equal(local(at('mardi 18h')), '2026-05-12 18:00')
  assert.equal(local(at('mardi 8h')), '2026-05-19 08:00')
  assert.equal(local(at('25/12 à 10h')), '2026-12-25 10:00')
  assert.equal(local(at('le 3 janvier à 8h')), '2027-01-03 08:00', 'date passée cette année : année suivante')
  assert.equal(local(at('2026-05-13 16:00')), '2026-05-13 16:00')
  assert.equal(local(at('midi')), '2026-05-12 12:00')
  assert.equal(parseWhen('banane', { now: NOW, tz: TZ }).error, 'format')
  assert.equal(parseWhen('2026-05-12 09:00', { now: NOW, tz: TZ }).error, 'past')
  assert.equal(parseWhen('2031-01-01 09:00', { now: NOW, tz: TZ }).error, 'far')
  assert.match(formatWhen(at('demain 16h'), TZ, NOW), /mercredi 13 mai à 16:00/)
  // heure d'été : 16h à Paris = 14h UTC
  assert.equal(new Date(at('demain 16h')).toISOString(), '2026-05-13T14:00:00.000Z')
})

await test('Durées : 10 min, 1h, 1h30, 90, demi-heure', () => {
  assert.equal(parseDurationMinutes('10 min'), 10)
  assert.equal(parseDurationMinutes('30'), 30)
  assert.equal(parseDurationMinutes('1h'), 60)
  assert.equal(parseDurationMinutes('1h30'), 90)
  assert.equal(parseDurationMinutes('une heure'), 60)
  assert.equal(parseDurationMinutes('demi-heure'), 30)
  assert.equal(parseDurationMinutes('pendant 20 minutes'), 20)
  assert.equal(parseDurationMinutes('bonjour'), null)
})

// ---------- lecture de fichiers ----------

await test('Lecteur : .env, .md, JSON, texte sans extension, binaire', async () => {
  const env = await readFile({ buffer: Buffer.from('API_KEY=abc123\nDEBUG=true\n'), fileName: '.env', mimetype: 'application/octet-stream' })
  assert.equal(env.kind, 'text')
  assert.match(env.text, /API_KEY=abc123/)
  const md = await readFile({ buffer: Buffer.from('# Titre\n\nUn *texte* accentué : é à ç'), fileName: 'README.md', mimetype: 'text/markdown' })
  assert.match(md.text, /accentué : é à ç/)
  const noExt = await readFile({ buffer: Buffer.from('juste du texte'), fileName: 'LICENCE' })
  assert.equal(noExt.kind, 'text')
  const bin = await readFile({ buffer: Buffer.from([0, 1, 2, 3, 0, 0, 255, 254, 0, 9]), fileName: 'x.bin' })
  assert.equal(bin.kind, 'binary')
  const long = await readFile({ buffer: Buffer.from('a'.repeat(5000)), fileName: 'long.txt', maxChars: 1000 })
  assert.equal(long.truncated, true)
  assert.match(long.text, /tronqué/)
  const memo = formatForAI({ fileName: '.env', size: 26, result: env, caption: 'regarde' })
  assert.match(memo, /^\[fichier « \.env » — texte \.env/)
  assert.match(memo, /\[fin du fichier\]\nregarde$/)
})

await test('Lecteur : PDF, Word, Excel, PowerPoint, ZIP', async () => {
  const pdf = await readFile({ buffer: makePdf('Bonjour depuis le PDF'), fileName: 'cv.pdf', mimetype: 'application/pdf' })
  assert.equal(pdf.kind, 'pdf')
  assert.match(pdf.text, /Bonjour depuis le PDF/)
  assert.match(pdf.label, /1 page/)

  const docx = zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>Premier paragraphe</w:t></w:r></w:p><w:p><w:r><w:t>Deuxième &amp; dernier</w:t></w:r></w:p></w:body></w:document>'),
  })
  const w = await readFile({ buffer: Buffer.from(docx), fileName: 'lettre.docx' })
  assert.equal(w.kind, 'office')
  assert.match(w.text, /Premier paragraphe\nDeuxième & dernier/)

  const xlsx = zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Loyer</t></si><si><t>Courses</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>700</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2"><v>250</v></c></row></sheetData></worksheet>'),
  })
  const x = await readFile({ buffer: Buffer.from(xlsx), fileName: 'budget.xlsx' })
  assert.match(x.text, /Feuille « Budget »/)
  assert.match(x.text, /Loyer \| 700/)
  assert.match(x.text, /Courses \| {2}\| 250|Courses \|  \| 250/)

  const pptx = zipSync({ 'ppt/slides/slide1.xml': strToU8('<p:sld><a:p><a:r><a:t>Titre de la diapo</a:t></a:r></a:p></p:sld>') })
  const p = await readFile({ buffer: Buffer.from(pptx), fileName: 'expose.pptx' })
  assert.match(p.text, /Diapositive 1 ---\nTitre de la diapo/)

  const zip = zipSync({ 'src/app.js': strToU8('console.log("salut")'), 'img/logo.png': new Uint8Array([137, 80, 78, 71, 0, 1, 2]) })
  const z = await readFile({ buffer: Buffer.from(zip), fileName: 'projet.zip' })
  assert.equal(z.kind, 'zip')
  assert.match(z.text, /src\/app\.js/)
  assert.match(z.text, /console\.log\("salut"\)/)
  assert.match(z.text, /img\/logo\.png/)

  const img = await readFile({ buffer: Buffer.from([1, 2, 3]), fileName: 'photo.jpg', mimetype: 'image/jpeg' })
  assert.equal(img.kind, 'image')
  const vid = await readFile({ buffer: Buffer.from([1, 2, 3]), fileName: 'clip.mp4', mimetype: 'video/mp4' })
  assert.equal(vid.kind, 'media')
})

// ---------- balises d'action ----------

await test("Actions de l'IA : <cmd> et <schedule> extraits, balises cassées retirées", () => {
  const r = parseActions('Oui, je la télécharge ! <cmd>.video https://youtu.be/abc</cmd>\n<schedule to="+33600000001" name="Valentin" at="2026-05-13 16:00">salut</schedule>')
  assert.equal(r.text, 'Oui, je la télécharge !')
  assert.deepEqual(r.cmds, [{ name: 'video', arg: 'https://youtu.be/abc' }])
  assert.deepEqual(r.schedules[0], { type: 'text', to: '+33600000001', name: 'Valentin', at: '2026-05-13 16:00', body: 'salut' })
  assert.equal(r.tags.length, 2)
  assert.equal(parseActions('<schedule type="ia" at="x">souhaite bonne fête</schedule>').schedules[0].type, 'ai')
  assert.equal(parseActions('Coupé <cmd>song truc').text, 'Coupé')
  assert.equal(parseActions('Rien à faire ici').cmds.length, 0)
})

await test("Prompt : l'IA connaît les commandes, la programmation et la date ; les contacts ont des droits réduits", () => {
  const settings = { botName: 'Nova', personality: 'drôle', customPrompt: '' }
  const now = new Date(NOW)
  const owner = buildSystemPrompt({ mode: 'ai', settings, chat: { self: true }, ownerName: 'Alex', timeZone: TZ, now, tools: { perm: 'owner', commands: ['- .song <titre ou lien> — musique'] } })
  assert.match(owner, /<cmd>nom arguments<\/cmd>/)
  assert.match(owner, /- \.song <titre ou lien> — musique/)
  assert.match(owner, /<schedule to="…"/)
  assert.match(owner, /2026-05-13 16:00/)
  assert.match(owner, /2026-05-12 10:00 au format/)
  const guest = buildSystemPrompt({ mode: 'ai', settings, chat: {}, ownerName: 'Alex', timeZone: TZ, now, tools: { perm: 'guest', commands: [] } })
  assert.match(guest, /Tu ne peux programmer que pour la discussion actuelle/)
  assert.doesNotMatch(buildSystemPrompt({ mode: 'meai', settings, chat: {}, ownerName: 'Alex', timeZone: TZ, now, tools: { perm: 'owner', commands: [] } }), /ACTIONS/)
  const big = 'x'.repeat(50_000)
  assert.match(buildSystemPrompt({ mode: 'ai', settings: { ...settings, customPrompt: big }, chat: {}, ownerName: 'Alex', timeZone: TZ, now }), /x{50000}/, 'consignes perso jamais coupées')
  // contexte borné
  const history = Array.from({ length: 40 }, (_, i) => ({ r: 'them', n: 'Bob', t: `${i}:${'y'.repeat(20_000)}`, ts: i }))
  const msgs = buildMessages({ mode: 'ai', settings, history, chat: {}, ownerName: 'Alex', timeZone: TZ, now })
  assert.ok(msgs.reduce((n, m) => n + m.content.length, 0) < 400_000)
  assert.match(msgs.at(-1).content, /(^|\n)39:/, 'les plus récents sont gardés')
  assert.doesNotMatch(msgs.at(-1).content, /(^|\n)0:/, 'les plus anciens sont retirés')
})

// ---------- consignes perso sans limite ----------

await test('.prompt : plus de limite de caractères, ajout avec +, fichier joint', async () => {
  const { bot, up, settings, friend, self } = await makeBot('prompt')
  const long = 'Je suis étudiant. '.repeat(1500) // 27 000 caractères
  await up(text(friend, `.prompt ${long}`, { fromMe: true }))
  assert.equal(settings.get('customPrompt').length, long.trim().length)
  assert.ok(settings.get('customPrompt').length > 2000)
  await up(text(friend, '.prompt +Tutoie tout le monde', { fromMe: true }))
  assert.ok(settings.get('customPrompt').endsWith('\n\nTutoie tout le monde'))
  assert.ok(settings.get('customPrompt').startsWith('Je suis étudiant.'))
  await up(text(friend, `.perso ${'très drôle '.repeat(200)}`, { fromMe: true }))
  assert.ok(settings.get('personality').length > 500)
  // un fichier .txt envoyé avec la légende « .prompt » devient les consignes
  const file = Buffer.from('Règle 1 : réponds toujours en rimes.\nRègle 2 : sois bref.')
  await up(doc(self, file, 'consignes.txt', 'text/plain', '.prompt', { fromMe: true }))
  assert.equal(settings.get('customPrompt'), file.toString())
  const out = bot.wa.sent.at(-1).text
  assert.match(out, /Consignes perso enregistrées/)
})

// ---------- l'IA lit tous les fichiers ----------

await test("Fichiers : PDF + .env + .md + plusieurs images lus avant la réponse de l'IA", async () => {
  const { bot, up, ai, friend } = await makeBot('files')
  await up(text(friend, '.ai', { fromMe: true }))
  await up(photo(friend), 10)
  await up(photo(friend), 10)
  await up(doc(friend, Buffer.from('SECRET_TOKEN=xyz\n'), '.env', 'application/octet-stream'), 10)
  await up(doc(friend, Buffer.from('# Notes\n- point un'), 'notes.md', 'text/markdown'), 10)
  await up(doc(friend, makePdf('Facture numero 42'), 'facture.pdf', 'application/pdf', 'Tu peux résumer ?'), 400)
  const last = ai.calls.at(-1)
  const joined = last.history.map((e) => e.t).join('\n')
  assert.equal((joined.match(/\[image réf:[0-9a-f]{6}\]/g) || []).length, 2, 'les images reçoivent une référence pour l\'IA de compréhension')
  assert.match(joined, /\[fichier « \.env »[^\n]*\]\nSECRET_TOKEN=xyz/)
  assert.match(joined, /\[fichier « notes\.md »[^\n]*\]\n# Notes/)
  assert.match(joined, /\[fichier « facture\.pdf » — PDF, 1 page/)
  assert.match(joined, /Facture numero 42/)
  assert.match(joined, /Tu peux résumer \?/)
  assert.equal(ai.looked.length, 0, "les images ne sont plus décrites d'office")
  // l'IA ne relit rien au message suivant
  const n = ai.looked.length
  await up(text(friend, 'Merci'), 300)
  assert.equal(ai.looked.length, n)
  // .fichiers off : les documents restent de simples balises
  await up(text(friend, '.fichiers off', { fromMe: true }))
  const calls = ai.calls.length
  await up(doc(friend, Buffer.from('autre'), 'autre.txt', 'text/plain', 'et ça ?'), 300)
  assert.ok(ai.calls.at(-1).history.at(-1).t.includes('[document « autre.txt »]'))
  assert.ok(ai.calls.length >= calls)
})

// ---------- commandes lancées par l'IA ----------

await test("L'IA lance .video et .song toute seule (réponse + résultat envoyé)", async () => {
  const { bot, up, ai, wa, friend } = await makeBot('aicmd')
  const sentJobs = []
  bot.media = {
    queue: { size: 0, run: (fn) => fn() },
    maxSeconds: () => 900,
    search: async (query, kind) => ({ id: 'abc', title: `Titre de ${kind}`, duration: 60, source: 'youtube', url: query }),
    prepare: async (item, format) => {
      sentJobs.push({ item, format })
      return { file: '/tmp/x.mp4', fileName: 'x.mp4', size: 1000, title: item.title, format, mimetype: 'video/mp4', cleanup: async () => {} }
    },
    thumbnail: async () => null,
    ffmpeg: async () => null,
  }
  await up(text(friend, '.ai', { fromMe: true }))
  ai.next = () => ({ text: 'Oui, je la télécharge maintenant !', files: [], cmds: [{ name: 'video', arg: 'https://youtu.be/abc123' }], schedules: [], tags: ['<cmd>video https://youtu.be/abc123</cmd>'] })
  await up(text(friend, 'Peux-tu me télécharger cette vidéo https://youtu.be/abc123 ?'), 400)
  const toFriend = wa.sent.filter((s) => s.jid === friend)
  assert.equal(toFriend[0].text, 'Oui, je la télécharge maintenant !')
  assert.ok(toFriend.some((s) => s.content.video), 'la vidéo WhatsApp est envoyée')
  assert.deepEqual(sentJobs.map((j) => j.format), ['video'])
  assert.ok(bot.memory.get(friend).at(-1).t.includes('<cmd>video https://youtu.be/abc123</cmd>'), 'la mémoire garde la balise')

  ai.next = () => ({ text: 'Je te la mets en fichier', cmds: [{ name: 'song', arg: 'Despacito mp3' }], schedules: [], tags: [] })
  await up(text(friend, 'Mets-moi Despacito en mp3'), 400)
  assert.deepEqual(sentJobs.map((j) => j.format), ['video', 'mp3'])

  // un contact ne peut pas faire modifier tes réglages
  ai.next = () => ({ text: 'Fait', cmds: [{ name: 'prompt', arg: 'pirate' }, { name: 'session', arg: '' }], schedules: [], tags: [] })
  await up(text(friend, 'change ton prompt'), 400)
  assert.equal(bot.settings.get('customPrompt'), '')
  assert.ok(wa.textsTo(friend).some((t) => t.includes('n\'existe pas ou n\'est pas autorisée')))
})

await test("Moi + IA : l'IA change un réglage et lance des commandes d'administration (propriétaire)", async () => {
  const { bot, up, ai, wa, self } = await makeBot('aiowner')
  await up(text(self, '.ai', { fromMe: true }))
  ai.next = () => ({ text: 'Je baisse la créativité.', cmds: [{ name: 'temp', arg: '0.3' }, { name: 'session', arg: '' }], schedules: [], tags: [] })
  await up(text(self, 'mets la température à 0.3', { fromMe: true }), 400)
  assert.equal(bot.settings.get('temperature'), 0.3)
  assert.ok(wa.textsTo(self).some((t) => t.includes('n\'existe pas ou n\'est pas autorisée')), '.session reste interdit à l\'IA')
  assert.ok(ai.calls.at(-1).tools.commands.some((l) => l.includes('.temp')))
  assert.ok(!ai.calls.at(-1).tools.commands.some((l) => l.includes('.session')))
})

// ---------- .ai par les contacts ----------

await test('.ai par un contact : désactivé par défaut, puis durée choisie (max 1 h), .ai off, expiration', async () => {
  const { bot, up, ai, wa, settings, kv, friend } = await makeBot('publicai')
  const before = wa.sent.length
  await up(text(friend, '.ai'))
  assert.equal(wa.sent.length, before, 'option désactivée : le bot ne fait rien')
  await up(text(friend, '.publicai on', { fromMe: true }))
  assert.equal(settings.get('publicAi'), true)

  await up(text(friend, '.ai'))
  assert.match(wa.textsTo(friend).at(-1), /Pendant combien de temps/)
  await up(text(friend, 'euh quoi'))
  assert.match(wa.textsTo(friend).at(-1), /pas compris la durée/)
  await up(text(friend, '3 heures'))
  assert.match(wa.textsTo(friend).at(-1), /IA activée pour 1 h/)
  assert.match(wa.textsTo(friend).at(-1), /durée limitée/)
  const until = settings.tempExpiry([friend])
  assert.ok(until > Date.now() + 59 * 60_000 && until <= Date.now() + 60 * 60_000 + 1000)

  // l'IA répond maintenant à ce contact
  await up(text(friend, 'Salut, tu peux m\'aider ?'), 300)
  assert.equal(ai.calls.at(-1).history.at(-1).t, 'Salut, tu peux m\'aider ?')
  assert.equal(wa.textsTo(friend).at(-1), 'Réponse IA')
  assert.equal(ai.calls.at(-1).tools.perm, 'guest')

  // .ai off l'arrête
  await up(text(friend, '.ai off'))
  assert.equal(settings.isTemp([friend]), false)
  const n = ai.calls.length
  await up(text(friend, 'encore là ?'), 300)
  assert.equal(ai.calls.length, n)

  // durée inline + plafond configurable
  await up(text(friend, '.publicai 15', { fromMe: true }))
  await up(text(friend, '.ai 45 min'))
  assert.match(wa.textsTo(friend).at(-1), /IA activée pour 15 min/)

  // expiration : le contact est prévenu
  settings.setTemp([friend], Date.now() - 1000)
  assert.equal(settings.isActive('ai', [friend]), false)
  await bot.sweepTemp()
  assert.match(wa.textsTo(friend).at(-1), /Fin de la session IA/)
  assert.equal(kv.get('tempAi'), undefined)

  // si le propriétaire a déjà activé .ai, la commande du contact est un message normal
  await up(text(friend, '.ai', { fromMe: true }))
  const m = wa.sent.length
  await up(text(friend, '.ai'), 300)
  assert.equal(wa.textsTo(friend).at(-1), 'Réponse IA')
  assert.ok(wa.sent.length > m)
})

// ---------- .program / .programai ----------

await test('.program par un contact : message puis heure, envoi à l\'heure dite, .programs, .unprogram', async () => {
  const { bot, up, wa, friend } = await makeBot('program')
  await up(text(friend, '.program'))
  assert.match(wa.textsTo(friend).at(-1), /Quel message/)
  await up(text(friend, 'Pense à acheter du pain'))
  assert.match(wa.textsTo(friend).at(-1), /À quelle heure/)
  await up(text(friend, 'n importe quoi'))
  assert.match(wa.textsTo(friend).at(-1), /pas compris l'heure/)
  await up(text(friend, 'dans 2h'))
  const confirm = wa.textsTo(friend).at(-1)
  assert.match(confirm, /Programmé/)
  assert.match(confirm, /Pense à acheter du pain/)
  const jobs = bot.scheduler.list()
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].chat, friend)
  assert.equal(jobs[0].type, 'text')
  assert.equal(jobs[0].perm, 'guest')

  await up(text(friend, '.programs'))
  assert.match(wa.textsTo(friend).at(-1), new RegExp(`\\*${jobs[0].id}\\*`))

  await bot.scheduler.tick(Date.now() + 60_000)
  assert.equal(bot.scheduler.list().length, 1, "pas avant l'heure")
  const before = wa.sent.length
  await bot.scheduler.tick(Date.now() + 3 * 3_600_000)
  assert.equal(wa.sent.length, before + 1)
  assert.equal(wa.sent.at(-1).jid, friend)
  assert.equal(wa.sent.at(-1).text, 'Pense à acheter du pain')
  assert.equal(bot.scheduler.list().length, 0)

  // annuler
  await up(text(friend, '.program'))
  await up(text(friend, 'test'))
  await up(text(friend, 'demain 9h'))
  const id = bot.scheduler.list()[0].id
  await up(text(friend, `.unprogram ${id}`))
  assert.match(wa.textsTo(friend).at(-1), /annulée/)
  assert.equal(bot.scheduler.list().length, 0)

  // .progpublic off : plus de réponse aux contacts
  await up(text(friend, '.progpublic off', { fromMe: true }))
  const n = wa.sent.length
  await up(text(friend, '.program'))
  assert.equal(wa.sent.length, n)
})

await test('.program du propriétaire dans la discussion d\'un contact : questions dans « Moi », commande effacée', async () => {
  const { bot, up, wa, self, friend } = await makeBot('program-owner')
  const friendMsgs = () => wa.textsTo(friend).length
  await up(text(friend, '.program', { fromMe: true }))
  assert.equal(wa.deleted.length, 1, 'la commande est effacée de la discussion du contact')
  assert.match(wa.textsTo(self).at(-1), /Quel message/)
  assert.equal(friendMsgs(), 0, 'rien n\'arrive chez le contact')
  await up(text(self, 'Bon anniversaire !', { fromMe: true }))
  assert.match(wa.textsTo(self).at(-1), /À quelle heure/)
  await up(text(self, 'demain 16h', { fromMe: true }))
  assert.match(wa.textsTo(self).at(-1), /Programmé/)
  const job = bot.scheduler.list()[0]
  assert.equal(job.chat, friend)
  assert.equal(job.perm, 'owner')
  assert.equal(friendMsgs(), 0)

  // avec un numéro : .program +33 6 12 34 56 78 depuis « Moi »
  await up(text(self, '.program 06 12 34 56 78', { fromMe: true }))
  await up(text(self, 'Salut Valentin', { fromMe: true }))
  await up(text(self, '2026-12-24 18:00', { fromMe: true }))
  const second = bot.scheduler.list().find((j) => j.body === 'Salut Valentin')
  assert.equal(second.chat, '33612345678@s.whatsapp.net')
  await bot.scheduler.tick(Date.now() + 400 * 86_400_000)
  assert.equal(wa.textsTo('33612345678@s.whatsapp.net').at(-1), undefined, 'trop ancien (> 6 h de retard) : pas envoyé')
  assert.match(wa.textsTo(self).at(-1), /Programmation manquée|manquée/)
})

await test('.programai : à l\'heure dite, l\'IA rédige et envoie sa réponse', async () => {
  const { bot, up, wa, ai, friend } = await makeBot('programai')
  await up(text(friend, '.programai'))
  assert.match(wa.textsTo(friend).at(-1), /Que doit faire l'IA/)
  await up(text(friend, "Souhaite-moi un bon anniversaire avec humour"))
  await up(text(friend, 'dans 1h'))
  assert.match(wa.textsTo(friend).at(-1), /Programmé/)
  const job = bot.scheduler.list()[0]
  assert.equal(job.type, 'ai')
  await bot.scheduler.tick(Date.now() + 2 * 3_600_000)
  assert.equal(ai.tasks.length, 1)
  assert.equal(ai.tasks[0].instruction, 'Souhaite-moi un bon anniversaire avec humour')
  assert.equal(ai.tasks[0].tools.perm, 'guest')
  assert.equal(wa.textsTo(friend).at(-1), 'Joyeux anniversaire Valentin ! 🎂')
})

// ---------- l'IA programme elle-même ----------

await test("L'IA programme « demain 16h pour Valentin (+33…) : salut » et l'envoie à la bonne personne", async () => {
  const { bot, up, wa, ai, self } = await makeBot('aischedule')
  await up(text(self, '.ai', { fromMe: true }))
  const tomorrow = formatLocalIso(Date.now() + 86_400_000, TZ).slice(0, 10)
  ai.next = () => ({
    text: "C'est noté, je m'en occupe !",
    cmds: [],
    schedules: [{ type: 'text', to: '+33 6 00 00 00 01', name: 'Valentin', at: `${tomorrow} 16:00`, body: 'salut' }],
    tags: [],
  })
  await up(text(self, 'programme-moi demain à 16h pour Valentin (+33600000001) le message : salut', { fromMe: true }), 400)
  const reply = wa.textsTo(self).at(-1)
  assert.match(reply, /C'est noté/)
  assert.match(reply, /Programmé/)
  assert.match(reply, /Valentin \(\+33600000001\)/)
  assert.match(reply, /16:00/)
  const job = bot.scheduler.list()[0]
  assert.equal(job.chat, '33600000001@s.whatsapp.net')
  assert.equal(job.body, 'salut')
  assert.equal(new Date(job.at).toISOString(), new Date(zonedToUtc(+tomorrow.slice(0, 4), +tomorrow.slice(5, 7), +tomorrow.slice(8, 10), 16, 0, TZ)).toISOString())
  await bot.scheduler.tick(job.at + 1000)
  assert.equal(wa.textsTo('33600000001@s.whatsapp.net').at(-1), 'salut')
  assert.match(wa.textsTo(self).at(-1), /envoyée/, 'tu es prévenu quand ça part')

  // erreurs : date passée, numéro absent de WhatsApp, destinataire inconnu
  wa.unknown.add('33699999999')
  ai.next = () => ({
    text: 'Ok !',
    schedules: [
      { type: 'text', to: '+33600000001', name: '', at: '2020-01-01 10:00', body: 'x' },
      { type: 'text', to: '+33699999999', name: '', at: `${tomorrow} 10:00`, body: 'x' },
      { type: 'text', to: 'Personne', name: '', at: `${tomorrow} 10:00`, body: 'x' },
    ],
  })
  await up(text(self, 'programme des trucs', { fromMe: true }), 400)
  const err = wa.textsTo(self).at(-1)
  assert.match(err, /déjà passée/)
  assert.match(err, /n'est pas sur WhatsApp/)
  assert.match(err, /je ne connais pas « Personne »/)
  assert.equal(bot.scheduler.list().length, 0)

  // programmer une demande à l'IA et une commande
  ai.next = () => ({
    text: 'Ok',
    schedules: [
      { type: 'ai', to: 'moi', at: `${tomorrow} 08:00`, body: 'donne-moi la météo', name: '' },
      { type: 'cmd', to: 'ici', at: `${tomorrow} 09:00`, body: 'song bababoy', name: '' },
    ],
  })
  await up(text(self, 'tous les matins...', { fromMe: true }), 400)
  assert.deepEqual(bot.scheduler.list().map((j) => j.type).sort(), ['ai', 'cmd'])
})

await test("Contact : l'IA ne programme que dans sa propre discussion (le champ « to » est ignoré)", async () => {
  const { bot, up, wa, ai, friend } = await makeBot('aiguest')
  await up(text(friend, '.ai', { fromMe: true }))
  const tomorrow = formatLocalIso(Date.now() + 86_400_000, TZ).slice(0, 10)
  ai.next = () => ({ text: 'Rappel noté', schedules: [{ type: 'text', to: '+33688888888', name: '', at: `${tomorrow} 10:00`, body: 'rappel' }] })
  await up(text(friend, 'rappelle-moi demain 10h'), 400)
  const job = bot.scheduler.list()[0]
  assert.equal(job.chat, friend)
  assert.equal(job.perm, 'guest')
  assert.equal(wa.textsTo('33688888888@s.whatsapp.net').length, 0)
})

await test('Planificateur : sauvegardé, restauré après redémarrage, envoyé une seule fois, limites des contacts', async () => {
  const { bot, kv, wa, friend } = await makeBot('persist')
  const at = Date.now() + 5000
  bot.scheduler.add({ type: 'text', chat: friend, body: 'persistant', at, perm: 'owner' })
  await kv.flush()
  await kv.close()
  const kv2 = await newKv('persist')
  assert.equal(kv2.get('jobs')[0].body, 'persistant')
  const settings = new Settings(kv2)
  const wa2 = new FakeWA()
  const bot2 = new Bot({ wa: wa2, kv: kv2, settings, ai: makeAI(), config: { prefix: '.', timeZone: TZ }, log: silent })
  await Promise.all([bot2.scheduler.tick(at + 1), bot2.scheduler.tick(at + 1)])
  assert.equal(wa2.sent.filter((s) => s.text === 'persistant').length, 1)
  for (let i = 0; i < 10; i++) bot2.scheduler.add({ type: 'text', chat: friend, body: `m${i}`, at: Date.now() + 60_000, perm: 'guest', origin: friend })
  assert.throws(() => bot2.scheduler.add({ type: 'text', chat: friend, body: 'de trop', at: Date.now() + 60_000, perm: 'guest', origin: friend }), /maximum 10/)
  assert.equal(bot2.scheduler.cancelAll({ origin: friend }), 10)
  void wa
  await kv2.close()
})

await test('Recherche Internet : .web <question>, .web on/off et consignes dans le prompt', async () => {
  const { up, ai, wa, settings, self, friend } = await makeBot('webcmd')
  assert.equal(settings.get('web'), true, 'recherche Internet activée par défaut')
  const queries = []
  ai.search = async (q) => {
    queries.push(q)
    return {
      query: q,
      provider: 'duckduckgo',
      results: [{ title: 'Météo Paris', url: 'https://meteo.fr/paris', snippet: 'Soleil 24 °C', extract: 'Grand soleil demain.' }],
    }
  }
  let prompt = ''
  ai.ask = async (q) => {
    prompt = q
    return { text: 'Demain à Paris : grand soleil et 24 °C.', files: [] }
  }
  await up(text(self, '.web météo Paris demain', { fromMe: true }), 120)
  assert.deepEqual(queries, ['météo Paris demain'])
  assert.match(prompt, /Résultats de recherche Internet pour « météo Paris demain »/)
  assert.match(prompt, /Grand soleil demain\./)
  const told = wa.textsTo(self).join('\n')
  assert.match(told, /grand soleil et 24 °C/)
  assert.match(told, /Recherche Internet \(duckduckgo\)/)

  // .web off coupe la recherche (chat et appels) ; .web on la rallume
  await up(text(self, '.web off', { fromMe: true }), 80)
  assert.equal(settings.get('web'), false)
  assert.match(wa.textsTo(self).at(-1), /Recherche Internet : \*désactivé/)
  await up(text(self, '.web', { fromMe: true }), 80)
  assert.match(wa.textsTo(self).at(-1), /Recherche Internet : désactivée/)
  await up(text(self, '.web on', { fromMe: true }), 80)
  assert.equal(settings.get('web'), true)

  // un contact ne peut pas s'en servir (commande réservée au propriétaire)
  await up(text(friend, '.web météo Lyon'), 80)
  assert.equal(queries.length, 1)
})

await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
const failed = results.filter((ok) => !ok).length
console.log(`\n${results.length - failed}/${results.length} tests réussis (nouvelles fonctionnalités)`)
process.exit(failed ? 1 : 0)
