// Tests hors ligne : IA par défaut -> IA de compréhension / IA de génération, raisonnement en direct.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { EventEmitter } from 'node:events'

import { KVStore } from '../src/storage/kv.js'
import { Settings } from '../src/settings.js'
import { Bot } from '../src/bot/handler.js'
import { NvidiaClient } from '../src/ai/nvidia.js'
import { CosmosClient, buildResolution, normalizeRatio } from '../src/ai/cosmos.js'
import { AIEngine, buildSystemPrompt } from '../src/ai/engine.js'
import { parseSpecialists } from '../src/ai/specialists.js'
import { LiveThinking, formatThinking } from '../src/bot/thinking.js'
import { prepareForOmni, mediaKind } from '../src/media/prepare.js'

const silent = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => silent }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-multi-'))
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

// ---------- faux WhatsApp ----------

class FakeWA extends EventEmitter {
  constructor() {
    super()
    this.me = { id: '33600000000@s.whatsapp.net', lid: '99999999@lid', number: '33600000000', name: 'Alex' }
    this.connected = true
    this.sent = []
    this.deleted = []
    this.botIds = new Set()
    this.count = 0
    this.downloads = 0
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
    this.downloads++
    return msg._buf || Buffer.from('FAKEMEDIA')
  }
  async deleteForEveryone(jid, key) {
    this.deleted.push({ jid, key })
  }
  async groupMetadata() {
    return null
  }
}

let seq = 0
const stamp = () => Math.floor(Date.now() / 1000)
const text = (remoteJid, body, { fromMe = false } = {}) => ({ key: { remoteJid, fromMe, id: `T${++seq}` }, message: { conversation: body }, pushName: 'Bob', messageTimestamp: stamp() })
const video = (remoteJid, caption = '') => ({
  key: { remoteJid, fromMe: false, id: `V${++seq}` },
  message: { videoMessage: { mimetype: 'video/mp4', seconds: 12, ...(caption ? { caption } : {}) } },
  pushName: 'Bob',
  messageTimestamp: stamp(),
})
const voice = (remoteJid, { fromMe = false } = {}) => ({
  key: { remoteJid, fromMe, id: `A${++seq}` },
  message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 5 } },
  pushName: 'Bob',
  messageTimestamp: stamp(),
})

// ---------- faux serveur NVIDIA (SSE) ----------

function sseResponse(events, { status = 200 } = {}) {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(enc.encode(e === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(e)}\n\n`))
      controller.close()
    },
  })
  return { ok: status < 400, status, headers: new Headers(), body, json: async () => ({}), text: async () => '' }
}
const delta = (d, finish = null) => ({ model: 'm', choices: [{ delta: d, finish_reason: finish }] })

await test('Client NVIDIA : raisonnement en flux (reasoning_content, reasoning, <think>) et réponse finale', async () => {
  const seen = []
  const reqs = []
  const fetchImpl = async (url, init) => {
    reqs.push(JSON.parse(init.body))
    return sseResponse([
      delta({ role: 'assistant', content: '' }),
      delta({ reasoning_content: 'Je réfléchis' }),
      delta({ reasoning_content: ' à la question.' }),
      delta({ content: 'Bonjour ' }),
      delta({ content: 'toi !' }, 'stop'),
      '[DONE]',
    ])
  }
  const client = new NvidiaClient({ apiKey: 'k', fetchImpl })
  const res = await client.chat({ model: 'nvidia/nemotron-3-ultra-550b-a55b', messages: [{ role: 'user', content: 'salut' }], reasoning: true, onThinking: (t) => seen.push(t) })
  assert.equal(res.text, 'Bonjour toi !')
  assert.equal(seen.at(-1), 'Je réfléchis à la question.')
  assert.ok(seen.length >= 2, 'mises à jour progressives')
  assert.equal(reqs[0].stream, true)
  assert.equal(reqs[0].chat_template_kwargs.enable_thinking, true)

  // <think> dans le contenu + champ "reasoning"
  const seen2 = []
  const c2 = new NvidiaClient({
    apiKey: 'k',
    fetchImpl: async () => sseResponse([delta({ content: '<think>étape un' }), delta({ content: ' étape deux</think>Réponse'}, 'stop'), '[DONE]']),
  })
  const r2 = await c2.chat({ model: 'x/y', messages: [], onThinking: (t) => seen2.push(t) })
  assert.equal(r2.text, 'Réponse')
  assert.equal(seen2[0], 'étape un')
  const seen3 = []
  const c3 = new NvidiaClient({ apiKey: 'k', fetchImpl: async () => sseResponse([delta({ reasoning: 'hmm' }), delta({ content: 'ok' }, 'stop'), '[DONE]']) })
  assert.equal((await c3.chat({ model: 'x/y', messages: [], onThinking: (t) => seen3.push(t) })).text, 'ok')
  assert.deepEqual(seen3, ['hmm'])
})

await test('Client NVIDIA : sans onThinking, requête classique ; extra et 400 → nouvel essai', async () => {
  const bodies = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    if (body.chat_template_kwargs) return { ok: false, status: 400, headers: new Headers(), text: async () => '{"detail":"bad"}' }
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ model: 'm', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }) }
  }
  const client = new NvidiaClient({ apiKey: 'k', fetchImpl })
  const res = await client.chat({ model: 'nvidia/nemotron-x', messages: [], extra: { mm_processor_kwargs: { use_audio_in_video: true } } })
  assert.equal(res.text, 'ok')
  assert.equal(bodies[0].stream, false)
  assert.deepEqual(bodies[0].mm_processor_kwargs, { use_audio_in_video: true })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1].chat_template_kwargs, undefined)
})

await test('Balises <understand> et <generate> : extraction, références, balises mal fermées', async () => {
  const r = parseSpecialists('Ok\n<understand media="réf:a3f9c1, b2c3d4">Résume la vidéo</understand><generate type="image" ratio="carré">A red fox</generate>')
  assert.equal(r.text, 'Ok')
  assert.deepEqual(r.understand, [{ refs: ['a3f9c1', 'b2c3d4'], prompt: 'Résume la vidéo' }])
  assert.deepEqual(r.generate, [{ kind: 'image', prompt: 'A red fox', ratio: '1_1', seconds: 0 }])
  assert.equal(r.tags.length, 2)
  const v = parseSpecialists('<generate type="video" seconds="5" ratio="9:16">A cat surfing</generate>')
  assert.deepEqual(v.generate[0], { kind: 'video', prompt: 'A cat surfing', ratio: '9_16', seconds: 5 })
  assert.equal(parseSpecialists('texte <generate type="video">coupé').text, 'texte')
  assert.equal(parseSpecialists('rien de spécial').understand.length, 0)
  // une seule génération par message
  assert.equal(parseSpecialists('<generate>a</generate><generate>b</generate>').generate.length, 1)
})

await test("Prompt système : les règles « IA spécialisées » n'existent pas en .meai", async () => {
  const settings = { botName: 'Nova', personality: 'cool', customPrompt: '' }
  const base = { settings, chat: { isGroup: false, name: 'Bob' }, ownerName: 'Alex', timeZone: 'Europe/Paris', now: new Date() }
  const ai = buildSystemPrompt({ ...base, mode: 'ai', specialists: { understand: true, generate: true } })
  assert.match(ai, /IA SPÉCIALISÉES/)
  assert.match(ai, /<understand media=/)
  assert.match(ai, /<generate type=/)
  assert.doesNotMatch(buildSystemPrompt({ ...base, mode: 'meai', specialists: { understand: true, generate: true } }), /<understand media=|<generate type=/)
  assert.doesNotMatch(buildSystemPrompt({ ...base, mode: 'ai', specialists: null }), /<generate type=/)
  assert.doesNotMatch(buildSystemPrompt({ ...base, mode: 'ai', specialists: { understand: true, generate: false } }), /<generate type=/)
})

await test('Cosmos : corps de requête (image, vidéo, formats, durée) et lecture de la réponse', async () => {
  const reqs = []
  const fetchImpl = async (url, init) => {
    reqs.push({ url, body: JSON.parse(init.body), headers: init.headers })
    const body = JSON.parse(init.body)
    const payload = body.model_mode === 'text2image' ? { b64_image: Buffer.from('JPEGDATA'.repeat(20)).toString('base64') } : { b64_video: Buffer.from('MP4DATA'.repeat(30)).toString('base64') }
    return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(payload) }
  }
  const cosmos = new CosmosClient({ apiKey: 'k', fetchImpl })
  const vid = await cosmos.generate({ kind: 'video', prompt: 'A cat surfing', ratio: '9:16', seconds: 5 })
  assert.equal(reqs[0].url, 'https://ai.api.nvidia.com/v1/cosmos/nvidia/cosmos3-nano')
  assert.equal(reqs[0].headers.Authorization, 'Bearer k')
  assert.deepEqual(reqs[0].body, { model_mode: 'text2video', prompt: 'A cat surfing', resolution: '480_9_16', num_frames: 121, fps: 24 })
  assert.equal(vid.mimetype, 'video/mp4')
  assert.ok(vid.buffer.toString().startsWith('MP4DATA'))
  assert.ok(!('seed' in reqs[0].body), 'seed est refusé par Cosmos')
  const img = await cosmos.generate({ kind: 'image', prompt: 'A red fox', ratio: 'carré' })
  assert.deepEqual(reqs[1].body, { model_mode: 'text2image', prompt: 'A red fox', resolution: '720_1_1' })
  assert.equal(img.mimetype, 'image/jpeg')
  assert.equal(buildResolution('480_16_9', null), '480_16_9')
  assert.equal(buildResolution('720', '1_1'), '720_1_1')
  assert.equal(normalizeRatio('16:9'), '16_9')
  assert.equal(normalizeRatio('nimportequoi'), null)
  assert.ok(cosmos.buildBody({ kind: 'video', prompt: 'x', seconds: 100 }).num_frames <= 297)

  const refuse = new CosmosClient({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 422, headers: new Headers(), text: async () => '{"error":{"message":"unsafe","type":"x","code":422}}' }) })
  await assert.rejects(() => refuse.generate({ kind: 'video', prompt: 'x' }), /refusée/)
  const gone = new CosmosClient({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => '404 page not found' }) })
  await assert.rejects(() => gone.generate({ kind: 'video', prompt: 'x' }), /404/)
  await assert.rejects(() => new CosmosClient({ fetchImpl }).generate({ prompt: 'x' }), /NVIDIA_API_KEY/)
})

await test('Raisonnement en direct : message modifié en temps réel puis supprimé', async () => {
  const wa = new FakeWA()
  const live = new LiveThinking({ wa, chat: 'c@s.whatsapp.net', log: silent, editEveryMs: 30 })
  live.update('Première idée')
  await sleep(60)
  live.update('Première idée, puis une deuxième')
  await sleep(120)
  live.setStatus('🎬 Génération…')
  await sleep(120)
  assert.equal(wa.sent.length >= 3, true, `envoi + modifications (${wa.sent.length})`)
  assert.match(wa.sent[0].text, /Réflexion en cours/)
  assert.ok(wa.sent[0].content.edit === undefined, 'le premier message est un envoi')
  assert.ok(wa.sent.slice(1).every((s) => s.content.edit?.id === 'BOT1'), 'les suivants modifient le même message')
  assert.match(wa.sent.at(-1).text, /deuxième/)
  assert.match(wa.sent.at(-1).text, /Génération/)
  assert.equal(wa.deleted.length, 0)
  await live.finish()
  assert.deepEqual(wa.deleted.map((d) => d.key.id), ['BOT1'])
  const n = wa.sent.length
  live.update('trop tard')
  await sleep(80)
  assert.equal(wa.sent.length, n, 'plus rien après la fin')

  // jamais envoyé -> rien à supprimer
  const wa2 = new FakeWA()
  const quiet = new LiveThinking({ wa: wa2, chat: 'c', log: silent })
  await quiet.finish()
  assert.equal(wa2.sent.length + wa2.deleted.length, 0)

  // longs raisonnements : seule la fin est gardée, en citation WhatsApp
  const t = formatThinking('mot '.repeat(1000))
  assert.ok(t.length < 1400)
  assert.match(t, /\n> …/)
})

// ---------- bot complet ----------

function makeFakeAI({ generator = { configured: true } } = {}) {
  return {
    calls: [],
    understood: [],
    generated: [],
    next: null,
    generator,
    client: { configured: true, listModels: async () => [] },
    async reply(args) {
      this.calls.push(args)
      args.onThinking?.('Je me demande ce que veut Bob…')
      await sleep(30)
      return this.next ? this.next(args) : { text: 'Réponse IA', files: [], cmds: [], schedules: [], understand: [], generate: [], tags: [] }
    },
    async understand(args) {
      this.understood.push(args)
      args.onThinking?.('Je regarde la vidéo')
      return { text: 'La vidéo montre un chien qui court dans un parc.', model: 'omni' }
    },
    async generate(req) {
      this.generated.push(req)
      return { kind: req.kind, buffer: Buffer.from('GENERATED'), mimetype: req.kind === 'image' ? 'image/jpeg' : 'video/mp4' }
    },
    async describeImage() {
      return { text: 'x' }
    },
    async task() {
      return { text: 'x', files: [] }
    },
    async ask() {
      return { text: '', files: [] }
    },
    async test() {
      return { text: 'ok', ms: 1 }
    },
  }
}

async function makeBot(name, aiOptions) {
  const kv = await newKv(name)
  const settings = new Settings(kv)
  settings.set('replyDelay', 0)
  settings.set('discreet', false) // sinon tes commandes sont effacées (et comptées dans wa.deleted)
  const wa = new FakeWA()
  const ai = makeFakeAI(aiOptions)
  const bot = new Bot({ wa, kv, settings, ai, config: { prefix: '.', botName: 'Nova', ownerName: '', omniMaxMb: 4 }, log: silent })
  bot.media = { ffmpeg: async () => null }
  const up = async (msg, wait = 300) => {
    await bot.onUpsert({ messages: [msg], type: 'notify' })
    await sleep(wait)
  }
  return { bot, wa, ai, settings, up, friend: '33655555555@s.whatsapp.net', self: wa.me.id }
}

await test('Vidéo + « comprends-la » : l’IA par défaut fait le prompt, l’IA de compréhension répond (et le raisonnement disparaît)', async () => {
  const { bot, wa, ai, up, friend } = await makeBot('understand')
  await up(text(friend, '.ai', { fromMe: true }))
  // 1) la vidéo arrive (sans légende) : gardée en mémoire avec sa référence, pas de réponse
  await up(video(friend), 200)
  assert.equal(ai.calls.length, 0)
  const entry = bot.memory.get(friend).at(-1)
  const ref = entry.t.match(/^\[vidéo réf:([0-9a-f]{6}) · 12 s\]$/)?.[1]
  assert.ok(ref, entry.t)
  // 2) « comprends cette vidéo » : l'IA par défaut reçoit les règles + la référence
  ai.next = () => ({ text: 'Je regarde ça !', files: [], cmds: [], schedules: [], tags: [`<understand media="${ref}">Décris la vidéo</understand>`], understand: [{ refs: [ref], prompt: 'Décris la vidéo en détail, en français.' }], generate: [] })
  await up(text(friend, 'Tu peux comprendre cette vidéo ?'), 500)
  assert.deepEqual(ai.calls.at(-1).specialists, { understand: true, generate: true })
  assert.equal(ai.understood.length, 1)
  assert.equal(ai.understood[0].prompt, 'Décris la vidéo en détail, en français.')
  assert.equal(ai.understood[0].parts[0].type, 'video_url' in ai.understood[0].parts[0] ? 'video_url' : 'x')
  assert.equal(wa.downloads, 1)
  const texts = wa.sent.filter((s) => s.jid === friend).map((s) => s.text)
  assert.ok(texts.includes('La vidéo montre un chien qui court dans un parc.'), 'la réponse vient de l’IA de compréhension')
  assert.ok(!texts.includes('Je regarde ça !'), 'le texte de l’IA par défaut est remplacé')
  // raisonnement en direct : un message envoyé puis supprimé
  const thinkingMsgs = wa.sent.filter((s) => /Réflexion en cours|Traitement en cours/.test(s.text))
  assert.ok(thinkingMsgs.length >= 1)
  assert.equal(wa.deleted.length, 1)
  assert.equal(wa.deleted[0].key.id, 'BOT' + (wa.sent.indexOf(thinkingMsgs[0]) + 1))
  assert.ok(wa.sent.indexOf(wa.sent.find((s) => s.text.startsWith('La vidéo montre'))) < wa.sent.length, 'réponse envoyée')
  // mémoire : la réponse de l'IA de compréhension + la balise
  const mem = bot.memory.get(friend).at(-1)
  assert.match(mem.t, /La vidéo montre un chien/)
  assert.match(mem.t, /<understand media=/)
})

await test('Raisonnement en direct désactivé : aucun message de réflexion', async () => {
  const { bot, wa, ai, settings, up, friend } = await makeBot('nolive')
  settings.set('liveThinking', false)
  await up(text(friend, '.ai', { fromMe: true }))
  await up(text(friend, 'Salut'), 400)
  assert.equal(ai.calls.at(-1).onThinking, null)
  assert.equal(wa.sent.filter((s) => /Réflexion en cours/.test(s.text)).length, 0)
  assert.equal(wa.deleted.length, 0)
  assert.ok(wa.sent.some((s) => s.text === 'Réponse IA'))
  void bot
})

await test('Raisonnement en direct : actif par défaut, supprimé après une réponse normale, jamais en .meai', async () => {
  const { wa, ai, settings, up, friend } = await makeBot('live-default')
  assert.equal(settings.get('liveThinking'), true)
  await up(text(friend, '.ai', { fromMe: true }))
  await up(text(friend, 'Salut'), 500)
  assert.equal(typeof ai.calls.at(-1).onThinking, 'function')
  const thinking = wa.sent.find((s) => /Réflexion en cours/.test(s.text))
  assert.ok(thinking)
  assert.equal(wa.deleted.length, 1)
  const answerIndex = wa.sent.findIndex((s) => s.text === 'Réponse IA')
  assert.ok(answerIndex > wa.sent.indexOf(thinking), 'la réponse arrive, puis le message de réflexion est supprimé')
  // .meai : l'IA parle à ta place -> pas de réflexion visible
  const other = '33666666666@s.whatsapp.net'
  await up(text(other, '.meai', { fromMe: true }))
  const before = wa.sent.length
  const deletedBefore = wa.deleted.length
  await up(text(other, 'Coucou'), 700)
  assert.equal(ai.calls.at(-1).onThinking, null)
  assert.equal(ai.calls.at(-1).specialists, null)
  assert.ok(!wa.sent.slice(before).some((s) => /Réflexion en cours/.test(s.text)))
  assert.equal(wa.deleted.length, deletedBefore)
})

await test('« Génère une vidéo / une image » : prompt de l’IA par défaut -> IA de génération, média envoyé', async () => {
  const { bot, wa, ai, up, friend, self } = await makeBot('generate')
  await up(text(friend, '.ai', { fromMe: true }))
  ai.next = () => ({ text: 'Voilà !', files: [], cmds: [], schedules: [], understand: [], generate: [{ kind: 'video', prompt: 'A cat surfing at sunset', ratio: '16_9', seconds: 5 }], tags: ['<generate type="video">A cat surfing at sunset</generate>'] })
  await up(text(friend, 'Génère une vidéo de chat qui surfe'), 600)
  assert.deepEqual(ai.generated, [{ kind: 'video', prompt: 'A cat surfing at sunset', ratio: '16_9', seconds: 5 }])
  const toFriend = wa.sent.filter((s) => s.jid === friend)
  const media = toFriend.find((s) => s.content.document || s.content.video)
  assert.ok(media, 'la vidéo générée est envoyée')
  assert.equal(media.content.mimetype, 'video/mp4')
  assert.ok(!toFriend.some((s) => s.text === 'Voilà !'), 'pas de texte de l’IA par défaut')
  assert.equal(wa.deleted.length, 1, 'message de génération supprimé')
  assert.match(bot.memory.get(friend).at(-1).t, /vidéo générée et envoyée/)

  // les contacts doivent attendre entre deux générations (60 s)...
  ai.next = () => ({ text: '', files: [], cmds: [], schedules: [], understand: [], generate: [{ kind: 'image', prompt: 'A red fox', ratio: null, seconds: 0 }], tags: [] })
  let n = wa.sent.length
  await up(text(friend, 'dessine un renard'), 600)
  assert.equal(ai.generated.length, 1)
  assert.ok(wa.sent.slice(n).some((s) => /réessaie dans/.test(s.text)))

  // ... pas toi (discussion « Moi ») : image JPEG envoyée
  await up(text(self, '.ai', { fromMe: true }))
  n = wa.sent.length
  await up(text(self, 'dessine un renard', { fromMe: true }), 600)
  assert.equal(ai.generated.length, 2)
  assert.deepEqual(ai.generated[1], { kind: 'image', prompt: 'A red fox', ratio: null, seconds: 0 })
  assert.ok(wa.sent.slice(n).some((s) => s.content.image?.toString() === 'GENERATED' && s.content.mimetype === 'image/jpeg'))
})

await test('Génération désactivée (.generation off) ou IA de génération absente : pas de règle <generate>', async () => {
  const { ai, settings, up, friend, self, wa } = await makeBot('gen-off')
  await up(text(self, '.generation off', { fromMe: true }))
  assert.equal(settings.get('generation'), false)
  assert.match(wa.sent.at(-1).text, /désactivé/)
  await up(text(friend, '.ai', { fromMe: true }))
  await up(text(friend, 'Salut'), 400)
  assert.equal(ai.calls.at(-1).specialists, null)
  const none = await makeBot('gen-none', { generator: null })
  await none.up(text(none.friend, '.ai', { fromMe: true }))
  await none.up(text(none.friend, 'Salut'), 400)
  assert.equal(none.ai.calls.at(-1).specialists, null)
})

await test('Média ancien ou d’une autre discussion : réponse claire, jamais d’analyse', async () => {
  const { bot, wa, ai, up, friend } = await makeBot('stale')
  await up(text(friend, '.ai', { fromMe: true }))
  ai.next = () => ({ text: '', files: [], cmds: [], schedules: [], tags: [], generate: [], understand: [{ refs: ['ffffff'], prompt: 'Décris' }] })
  await up(text(friend, 'regarde cette vidéo'), 500)
  assert.equal(ai.understood.length, 0)
  assert.ok(wa.sent.some((s) => /plus accès à ce média/.test(s.text)))
  // un média reçu dans une autre discussion n'est pas accessible
  const other = '33677777777@s.whatsapp.net'
  await up(text(other, '.ai', { fromMe: true }))
  await up(video(other), 100)
  const otherRef = bot.memory.get(other).at(-1).t.match(/réf:([0-9a-f]{6})/)[1]
  ai.next = () => ({ text: '', files: [], cmds: [], schedules: [], tags: [], generate: [], understand: [{ refs: [otherRef], prompt: 'Décris' }] })
  await up(text(friend, 'et celle-là ?'), 500)
  assert.equal(ai.understood.length, 0)
})

await test("Notes vocales : transcription automatique pour l'IA, réponse en note vocale, .ecoute off", async () => {
  const { bot, ai, wa, up, friend, self } = await makeBot('voice')
  bot.voiceDecode = async () => Buffer.from('PCM16')
  bot.voiceTranscriber = () => ({ transcribe: async () => 'Tu peux me rappeler les courses ?' })
  bot.voiceEncode = async () => Buffer.from('OGGOPUS')
  bot.voiceTts = () => ({ synthesize: async () => Buffer.from('PCM') })
  await up(text(self, '.ai', { fromMe: true }))
  await up(text(friend, '.ai', { fromMe: true }))
  // Note vocale d'un contact dans une discussion IA : transcrite, puis l'IA répond
  await up(voice(friend), 400)
  assert.equal(ai.calls.length, 1)
  assert.equal(ai.calls[0].history.at(-1).t, '[note vocale transcrite · 5 s] Tu peux me rappeler les courses ?')
  assert.match(bot.memory.get(friend).at(-2).t, /\[note vocale transcrite · 5 s\] Tu peux me rappeler les courses \?/)
  // Note vocale dans « Moi » : déclenche aussi ton IA
  await up(voice(self, { fromMe: true }), 400)
  assert.equal(ai.calls.length, 2)
  // .vocal on : la réponse courte part en note vocale (OGG/Opus ptt), sans doublon texte
  await up(text(self, '.vocal on', { fromMe: true }))
  const n = wa.sent.length
  await up(text(friend, 'Salut'), 500)
  const note = wa.sent.slice(n).find((s) => s.jid === friend && s.content.ptt)
  assert.ok(note, 'note vocale envoyée')
  assert.equal(note.content.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(note.content.audio.toString(), 'OGGOPUS')
  assert.ok(!wa.sent.slice(n).some((s) => s.jid === friend && s.content.text === 'Réponse IA'), 'pas de doublon texte')
  // .ecoute off : la note vocale du contact reste sans réponse
  await up(text(friend, '.ecoute off', { fromMe: true }))
  const calls = ai.calls.length
  await up(voice(friend), 300)
  assert.equal(ai.calls.length, calls)
  assert.match(bot.memory.get(friend).at(-1).t, /^\[note vocale réf:[0-9a-f]{6} · 5 s\]$/)
})

await test('Réglages : IA par défaut / IA de compréhension / migration, menu et aide', async () => {
  const kv = await newKv('settings-v3')
  kv.set('settings', { defaultsVersion: 2, model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', visionModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b', temperature: 0.3 })
  const s = new Settings(kv)
  assert.equal(s.get('model'), 'nvidia/nemotron-3-ultra-550b-a55b')
  assert.equal(s.get('visionModel'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning')
  assert.equal(s.get('temperature'), 0.3)
  assert.equal(s.get('liveThinking'), true)
  assert.equal(s.get('generation'), true)
  const kv2 = await newKv('settings-v3b')
  kv2.set('settings', { defaultsVersion: 2, model: 'meta/llama-3.3-70b-instruct' })
  assert.equal(new Settings(kv2).get('model'), 'meta/llama-3.3-70b-instruct', 'un choix explicite est conservé')

  const { wa, up, self, settings } = await makeBot('menu')
  await up(text(self, '.menu', { fromMe: true }))
  const menu = wa.sent.at(-1).text
  assert.match(menu, /\*23\.\* 💭 Raisonnement en direct — ✅/)
  assert.match(menu, /\*24\.\* 🎬 Génération image \/ vidéo/)
  await up(text(self, '23', { fromMe: true }))
  assert.equal(settings.get('liveThinking'), false, 'le menu désactive le raisonnement en direct')
  await up(text(self, '23', { fromMe: true }))
  assert.equal(settings.get('liveThinking'), true)
  await up(text(self, '0', { fromMe: true }))
  await up(text(self, '.pensee off', { fromMe: true }))
  assert.equal(settings.get('liveThinking'), false)
  assert.match(wa.sent.at(-1).text, /Raisonnement en direct/)
  await up(text(self, '.help pensee', { fromMe: true }))
  assert.match(wa.sent.at(-1).text, /raisonnement/i)
})

await test('Préparation des médias pour l’IA de compréhension (sans ffmpeg)', async () => {
  assert.equal(mediaKind('videoMessage'), 'video')
  assert.equal(mediaKind('audioMessage'), 'audio')
  assert.equal(mediaKind('imageMessage'), 'image')
  assert.equal(mediaKind('stickerMessage'), null)
  assert.equal(mediaKind('documentMessage', { mimetype: 'video/mp4' }), 'video')
  const v = await prepareForOmni({ kind: 'video', buffer: Buffer.from('abc'), mimetype: 'video/mp4' })
  assert.equal(v.part.type, 'video_url')
  assert.match(v.part.video_url.url, /^data:video\/mp4;base64,/)
  const a = await prepareForOmni({ kind: 'audio', buffer: Buffer.from('abc'), mimetype: 'audio/ogg; codecs=opus' })
  assert.match(a.part.audio_url.url, /^data:audio\/ogg;base64,/)
  await assert.rejects(() => prepareForOmni({ kind: 'video', buffer: Buffer.alloc(3_000_000), mimetype: 'video/mp4', maxB64: 1_000_000 }), /trop lourd/)
  await assert.rejects(() => prepareForOmni({ kind: 'video', buffer: Buffer.alloc(0) }), /vide/)
})

await test('Moteur IA : understand() envoie média + prompt, sans raisonnement pour vidéo / audio', async () => {
  const kv = await newKv('engine')
  const settings = new Settings(kv)
  const calls = []
  const client = {
    configured: true,
    chat: async (args) => {
      calls.push(args)
      if (args.extra && calls.length === 1 && process.env.__FAIL_AUDIO_IN_VIDEO) throw Object.assign(new Error('x'), { status: 400 })
      return { text: '**Un chien** court.', model: 'omni' }
    },
  }
  const engine = new AIEngine({ client, settings, timeZone: 'Europe/Paris' })
  const part = { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAA' } }
  const res = await engine.understand({ prompt: 'Décris', parts: [part], ownerName: 'Alex', onThinking: () => {} })
  assert.equal(res.text, '*Un chien* court.')
  assert.equal(calls[0].model, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning')
  assert.equal(calls[0].reasoning, false)
  assert.equal(calls[0].temperature, 0)
  assert.equal(calls[0].onThinking, null)
  assert.deepEqual(calls[0].extra, { mm_processor_kwargs: { use_audio_in_video: true } })
  assert.deepEqual(calls[0].messages[1].content[0], part)
  assert.equal(calls[0].messages[1].content.at(-1).text, 'Décris')
  // image : le raisonnement (en direct) est permis
  const think = () => {}
  await engine.understand({ prompt: 'Que vois-tu ?', parts: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA' } }], onThinking: think })
  assert.equal(calls[1].reasoning, true)
  assert.equal(calls[1].onThinking, think)
  assert.equal(calls[1].extra, null)
  // sans génération configurée
  await assert.rejects(() => engine.generate({ kind: 'video', prompt: 'x' }), /non configurée/)
  // repli : piste audio refusée -> nouvel essai
  process.env.__FAIL_AUDIO_IN_VIDEO = '1'
  calls.length = 0
  const again = await engine.understand({ prompt: 'Décris', parts: [part] })
  delete process.env.__FAIL_AUDIO_IN_VIDEO
  assert.equal(again.text, '*Un chien* court.')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].extra, null)
})

const ok = results.filter(Boolean).length
console.log(`\n${ok}/${results.length} tests réussis (IA spécialisées, raisonnement en direct)`)
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
process.exit(ok === results.length ? 0 : 1)
