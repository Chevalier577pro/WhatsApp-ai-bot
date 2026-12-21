// Tests hors ligne des appels vocaux IA : voix, audio, file de parole, conversation, VAD et commandes.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { gzipSync } from 'node:zlib'

import { KVStore } from '../src/storage/kv.js'
import { Settings } from '../src/settings.js'
import { Bot } from '../src/bot/handler.js'
import { DEFAULT_VOICE, PIPER_MODELS, VOICE_PRESETS, modelUrl, normalizeVoice, voiceKey, voiceList, voicePreset } from '../src/voice/voices.js'
import {
  applyFallbackEffect,
  fallbackEffectName,
  hasSpeech,
  parseWav,
  pcmDurationMs,
  PcmPacer,
  resamplePcm16,
  rms,
  silencePcm,
  wavFromPcm,
  wavToPcm16k,
} from '../src/voice/audio.js'
import { cleanForSpeech, splitForSpeech } from '../src/voice/tts.js'
import { CallDialog, callSystemPrompt, takeSentences } from '../src/voice/dialog.js'
import { NvidiaClient } from '../src/ai/nvidia.js'
import { Transcriber, geminiTranscribe, groqTranscribe, sttLanguage, whisperArgs } from '../src/voice/stt.js'
import { CallAiClient, GeminiClient, OpenAiCompatClient, callModelChain, callModelId, callProvider, createCallAiClient, geminiThinking } from '../src/voice/callai.js'
import { SpeechQueue } from '../src/voice/speech.js'
import { CallSession, FRAME_BYTES, parseHangupCommand, parseVoiceSearch } from '../src/voice/call.js'
import { isQuietNow, parseQuietRange } from '../src/utils/when.js'
import { CallService, formatCallDuration, formatCallTranscript, parseCallNumber, VoipMedia } from '../src/voice/service.js'
import { extractTarGz, WHISPER_MODELS, normalizeWhisperSize } from '../src/voice/tools.js'

const silent = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => silent }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-voice-'))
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

// Trame PCM de 60 ms à amplitude constante (au-dessus du seuil de voix).
const toneFrame = (amp = 0.4) => {
  const b = Buffer.alloc(FRAME_BYTES)
  for (let i = 0; i < FRAME_BYTES / 2; i++) b.writeInt16LE(Math.round(amp * 32767), i * 2)
  return b
}
const silentFrames = (n) => Buffer.concat(Array.from({ length: n }, () => Buffer.alloc(FRAME_BYTES)))

// ---------- voix ----------

await test('Voix : préréglages, alias et modèles Piper', () => {
  assert.ok(VOICE_PRESETS[DEFAULT_VOICE], 'voix par défaut existante')
  for (const key of ['femme', 'homme', 'alien', 'robot', 'chipmunk', 'demon']) assert.ok(VOICE_PRESETS[key], key)
  for (const v of Object.values(VOICE_PRESETS)) assert.ok(PIPER_MODELS[v.model], `modèle Piper ${v.model}`)
  // Chaque modèle Piper a son propre taux d'échantillonnage (tom est en 44,1 kHz : ne pas le rééchantillonner en 22,05 kHz)
  assert.equal(PIPER_MODELS.tom.sampleRate, 44100)
  for (const v of Object.values(VOICE_PRESETS)) assert.ok(PIPER_MODELS[v.model].sampleRate >= 16000, `taux du modèle ${v.model}`)
  assert.equal(normalizeVoice('Femme'), 'femme')
  assert.equal(normalizeVoice('un robot'), null)
  assert.equal(normalizeVoice('robot'), 'robot')
  assert.equal(normalizeVoice('woman'), 'femme')
  assert.equal(normalizeVoice('la voix alien'), 'alien')
  assert.equal(normalizeVoice('écureuil'), 'chipmunk')
  assert.equal(normalizeVoice('inconnue'), null)
  assert.equal(voiceKey('inconnue'), DEFAULT_VOICE)
  assert.equal(voicePreset('demon').label, VOICE_PRESETS.demon.label)
  assert.equal(voicePreset('inconnue').label, VOICE_PRESETS[DEFAULT_VOICE].label)
  assert.equal(voiceList().length, Object.keys(VOICE_PRESETS).length)
  // Les voix refaites (ré-entraînement) sont épinglées sur l'ancienne révision compatible avec le binaire Piper
  assert.equal(
    modelUrl('siwis'),
    'https://huggingface.co/rhasspy/piper-voices/resolve/9f967d15e9ccdf43078586d1476ee70f314401bd/fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx',
  )
  assert.equal(
    modelUrl('upmc', '.onnx.json'),
    'https://huggingface.co/rhasspy/piper-voices/resolve/9f967d15e9ccdf43078586d1476ee70f314401bd/fr/fr_FR/upmc/medium/fr_FR-upmc-medium.onnx.json',
  )
  assert.equal(
    modelUrl('tom', '.onnx.json'),
    'https://huggingface.co/rhasspy/piper-voices/resolve/main/fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx.json',
  )
  assert.throws(() => modelUrl('absent'), /inconnu/)
})

// ---------- audio ----------

await test('Audio : PCM, WAV, rééchantillonnage et niveaux', () => {
  const pcm = wavFromPcm(silencePcm(100), 16000)
  const wav = parseWav(pcm)
  assert.equal(wav.sampleRate, 16000)
  assert.equal(wav.channels, 1)
  assert.equal(pcmDurationMs(wav.pcm), 100)
  assert.equal(pcmDurationMs(toneFrame()), 60)
  const loud = toneFrame(0.5)
  assert.ok(rms(loud) > 0.4)
  assert.equal(rms(Buffer.alloc(0)), 0)
  assert.ok(hasSpeech(Buffer.concat([silencePcm(180), loud, silencePcm(60), loud, loud])))
  assert.equal(hasSpeech(silencePcm(500)), false)
  assert.equal(hasSpeech(loud), false, 'une seule trame ne suffit pas')
  // Rééchantillonnage 22,05 kHz -> 16 kHz : durée conservée à peu près
  const src = Buffer.alloc(22050 * 2)
  for (let i = 0; i < 22050; i++) src.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2)
  const dst = resamplePcm16(src, 22050, 16000)
  assert.ok(Math.abs(dst.length / 2 - 16000) <= 2)
  const stereo = wavFromPcm(Buffer.concat([loud, loud]), 16000, 2)
  const mono16 = wavToPcm16k(stereo)
  assert.equal(mono16.length, loud.length)
  assert.ok(rms(mono16) > 0.3)
  assert.throws(() => parseWav(Buffer.from('pas un wav')), /invalide/)
})

await test('Audio : effets de voix (repli JavaScript sans ffmpeg)', () => {
  const known = new Set(['alien', 'robot', 'chipmunk', 'demon'])
  let tested = 0
  for (const [name, preset] of Object.entries(VOICE_PRESETS)) {
    const effect = fallbackEffectName(preset)
    if (!preset.effects) {
      assert.equal(effect, '')
      continue
    }
    // Les effets reconnus (ceux des presets alien / robot / chipmunk / demon) ont un repli JS
    assert.ok(effect === '' || known.has(effect), `effet ${name} : ${effect}`)
    if (!effect) continue
    const src = Buffer.alloc(3200 * 2)
    for (let i = 0; i < 3200; i++) src.writeInt16LE(Math.round(Math.sin(i / 8) * 12000), i * 2)
    const out = applyFallbackEffect(src, effect)
    assert.equal(out.length, src.length)
    assert.ok(rms(out) > 0.05, `effet ${effect} audible`)
    assert.notEqual(out.toString('base64'), src.toString('base64'), `effet ${effect} modifie le son`)
    tested++
  }
  for (const n of known) assert.ok(VOICE_PRESETS[n]?.effects, `preset ${n} avec effet`)
  assert.ok(tested >= 4)
})

await test('Texte pour la voix : nettoyage et découpage', () => {
  const cleaned = cleanForSpeech('**Salut** toi 😀 https://exemple.fr')
  assert.match(cleaned, /Salut/)
  assert.ok(!cleaned.includes('**') && !cleaned.includes('http') && !cleaned.includes('😀'))
  const parts = splitForSpeech(
    `Bonjour. ${'Voici une phrase un peu longue, avec une virgule, puis la suite qui continue encore et encore pour dépasser la limite. '.repeat(3)}`,
  )
  assert.ok(parts.length >= 2)
  assert.ok(parts.every((p) => p.length <= 240))
  assert.deepEqual(splitForSpeech('   '), [])
})

// ---------- phrases & dialogue ----------

await test('Phrases : takeSentences découpe sans perdre de texte', () => {
  const a = takeSentences('Bonjour. Ça va ? Oui')
  assert.deepEqual(a.sentences, ['Bonjour.', 'Ça va ?'])
  assert.equal(a.rest, 'Oui')
  const b = takeSentences('Première ligne\nSeconde ligne…')
  assert.deepEqual(b.sentences, ['Première ligne', 'Seconde ligne…'])
  assert.equal(b.rest, '')
  const long = takeSentences('a'.repeat(250))
  assert.ok(long.sentences.length >= 1 && long.sentences[0].length <= 181)
  const c = takeSentences('')
  assert.deepEqual(c, { sentences: [], rest: '' })
})

await test('Dialogue : réponse en flux envoyée phrase par phrase et historique conservé', async () => {
  const kv = await newKv('dialog')
  const settings = new Settings(kv)
  settings.set('botName', 'Nova')
  settings.set('model', 'test/model')
  settings.set('personality', 'drôle')
  const requests = []
  const client = {
    chat: async (args) => {
      requests.push(args)
      const pieces = args.onDelta ? ['Bonjour. ', 'Comment', ' ça va ?'] : []
      for (const p of pieces) args.onDelta(p)
      return { text: 'Bonjour. Comment ça va ?' }
    },
  }
  const dialog = new CallDialog({ client, settings, ownerName: 'Alex', peerName: 'Bob', direction: 'outgoing', language: 'fr' })
  const said = []
  const text = await dialog.greet({ onSentence: (s) => said.push(s) })
  assert.deepEqual(said, ['Allô, bonjour !'], 'accueil immédiat, sans attendre le modèle')
  assert.equal(text, 'Allô, bonjour !')
  assert.equal(requests.length, 0, 'aucun appel au modèle pour dire bonjour')
  assert.equal(dialog.history.length, 1)
  assert.match(dialog.system, /Alex/)
  assert.match(dialog.system, /Bob/)
  assert.match(dialog.system, /français/)

  // 1er échange : le modèle voit la question et l'historique est conservé
  const said2 = []
  const reply = await dialog.respond('Tu vas bien ?', { onSentence: (s) => said2.push(s) })
  assert.ok(reply.length > 0)
  assert.deepEqual(said2, ['Bonjour.', 'Comment ça va ?'])
  let sent = requests.at(-1).messages
  assert.equal(sent[0].role, 'system')
  assert.ok(sent.some((m) => m.role === 'user' && m.content === 'Tu vas bien ?'))
  assert.equal(requests.at(-1).model, 'test/model')
  assert.equal(requests.at(-1).reasoning, false)
  assert.equal(dialog.history.length, 2)

  // 2e échange : l'IA se souvient de sa réponse précédente (elle comprend la conversation)
  await dialog.respond('Et sinon ?', { onSentence: () => {} })
  sent = requests.at(-1).messages
  assert.ok(sent.some((m) => m.role === 'assistant' && /Bonjour/.test(m.content)))
  assert.ok(sent.some((m) => m.role === 'user' && m.content === 'Tu vas bien ?'))
  assert.ok(sent.some((m) => m.role === 'user' && m.content === 'Et sinon ?'))
  assert.equal(sent[0].content, dialog.system)

  // Réponse non-streamée (client sans onDelta) : tout le texte est dit
  const plain = new CallDialog({ client: { chat: async () => ({ text: 'Un. Deux. Trois.' }) }, settings, ownerName: '', peerName: '' })
  const said3 = []
  await plain.respond('Salut', { onSentence: (s) => said3.push(s) })
  assert.deepEqual(said3, ['Un.', 'Deux.', 'Trois.'])

  // Panne de l'IA : pas de réponse inventée, historique nettoyé
  const broken = new CallDialog({ client: { chat: async () => { throw new Error('panne') } }, settings, ownerName: '', peerName: '', log: silent })
  assert.equal(await broken.respond('Coucou'), '')
  assert.equal(broken.history.some((m) => m.content === 'Coucou'), false)

  // Modèle rapide des appels : utilisé en priorité, et bascule sur le modèle du chat s'il est refusé
  const fastCalls = []
  const fastClient = {
    chat: async (args) => {
      fastCalls.push(args.model)
      if (args.model === 'fast/model') {
        const err = new Error('Modèle non accessible (403)')
        err.status = 403
        throw err
      }
      args.onDelta?.('Oui, ça va.')
      return { text: 'Oui, ça va.' }
    },
  }
  const fastDialog = new CallDialog({
    client: fastClient,
    settings,
    ownerName: 'Alex',
    model: 'fast/model',
    fallbackModel: 'test/model',
    altModel: '',
    log: silent,
  })
  const fastSaid = []
  const fastReply = await fastDialog.respond('Ça va ?', { onSentence: (s) => fastSaid.push(s) })
  assert.equal(fastReply, 'Oui, ça va.')
  assert.deepEqual(fastCalls, ['fast/model', 'test/model'], 'bascule automatique sur le modèle principal')
  assert.deepEqual(fastSaid, ['Oui,', 'ça va.'], 'la voix démarre dès la première virgule')
  await fastDialog.respond('Sûr ?', { onSentence: () => {} })
  assert.deepEqual(fastCalls, ['fast/model', 'test/model', 'test/model'], 'le modèle refusé n’est plus réessayé')
  assert.equal(fastDialog.modelBroken, true)

  // Découpage plus rapide : la première virgule lance la voix sans attendre la fin de la phrase
  const commaClient = {
    chat: async ({ onDelta }) => {
      for (const p of ['Bonjour, ', 'je ', 'vais ', 'très ', 'bien ', 'aujourd’hui.']) onDelta(p)
      return { text: 'Bonjour, je vais très bien aujourd’hui.' }
    },
  }
  const commaDialog = new CallDialog({ client: commaClient, settings, ownerName: '', peerName: '' })
  const commaSaid = []
  await commaDialog.respond('Ça va ?', { onSentence: (s) => commaSaid.push(s) })
  assert.equal(commaSaid[0], 'Bonjour,', 'la première phrase part dès la virgule')
  assert.equal(commaSaid.join(' '), 'Bonjour, je vais très bien aujourd’hui.')

  // Latence : modèle rapide muet -> le modèle principal est lancé en parallèle et parle le premier
  const raced = []
  const signals = {}
  const raceClient = {
    chat: (args) => {
      raced.push(args.model)
      signals[args.model] = args.signal
      if (args.model === 'fast/model') {
        return new Promise((_, reject) => {
          args.signal.addEventListener('abort', () => reject(Object.assign(new Error('annulé'), { kind: 'aborted' })))
        })
      }
      return new Promise((resolve) => {
        setTimeout(() => {
          args.onDelta('Salut, ')
          args.onDelta('ça va.')
          resolve({ text: 'Salut, ça va.' })
        }, 15)
      })
    },
  }
  const raceDialog = new CallDialog({
    client: raceClient,
    settings,
    ownerName: '',
    model: 'fast/model',
    fallbackModel: 'test/model',
    altModel: '',
    hedgeMs: 20,
    log: silent,
  })
  const raceSaid = []
  const raceReply = await raceDialog.respond('Coucou', { onSentence: (s) => raceSaid.push(s) })
  assert.equal(raceReply, 'Salut, ça va.')
  assert.deepEqual(raced, ['fast/model', 'test/model'], 'le modèle principal prend le relais quand le rapide se tait')
  assert.equal(signals['fast/model'].aborted, true, 'le modèle rapide est annulé dès que le principal répond')
  assert.deepEqual(raceSaid, ['Salut,', 'ça va.'])
  assert.equal(raceDialog.modelBroken, false, 'un simple retard ne condamne pas le modèle rapide')

  // Chaîne par défaut : modèle d'appel refusé (403) -> modèle de secours rapide (Nano Omni) avant le modèle du chat
  const chain = []
  const chainClient = {
    chat: async (args) => {
      chain.push(args.model)
      if (args.model === 'call/model') throw Object.assign(new Error('interdit'), { status: 403 })
      if (args.model === 'backup/model') {
        args.onDelta?.('Voilà, ')
        args.onDelta?.('ça marche.')
        return { text: 'Voilà, ça marche.' }
      }
      throw new Error('le modèle du chat ne doit pas être appelé')
    },
  }
  const chainDialog = new CallDialog({
    client: chainClient,
    settings,
    ownerName: '',
    model: 'call/model',
    altModel: 'backup/model',
    fallbackModel: 'chat/model',
    log: silent,
  })
  assert.equal(await chainDialog.respond('Premier'), 'Voilà, ça marche.')
  assert.deepEqual(chain, ['call/model', 'backup/model'], 'modèle de secours rapide avant le modèle du chat')
  assert.deepEqual([...chainDialog.brokenModels], ['call/model'])
  assert.equal(await chainDialog.respond('Deuxième'), 'Voilà, ça marche.')
  assert.deepEqual(chain, ['call/model', 'backup/model', 'backup/model'], 'un modèle refusé n’est plus retenté')

  // Barge-in : annuler la requête stoppe la génération et ne laisse pas de tour orphelin
  const abortController = new AbortController()
  let sawAbort = false
  const abortDialog = new CallDialog({
    client: {
      chat: (args) =>
        new Promise((_, reject) => {
          args.signal.addEventListener('abort', () => {
            sawAbort = true
            reject(Object.assign(new Error('annulé'), { kind: 'aborted' }))
          })
        }),
    },
    settings,
    ownerName: '',
    log: silent,
  })
  const pending = abortDialog.respond('Attends', { signal: abortController.signal, onSentence: () => {} })
  setTimeout(() => abortController.abort(), 10)
  assert.equal(await pending, '')
  assert.equal(sawAbort, true, 'le signal est transmis au modèle')
  assert.equal(abortDialog.history.some((m) => m.content === 'Attends'), false, 'tour utilisateur retiré')
  assert.deepEqual(settings.get('callModel'), 'zai/glm-4.7-flash')
  assert.equal(settings.get('callLanguage'), 'fr', 'transcription et réponses en français par défaut')

  const sys = callSystemPrompt({ settings, ownerName: 'Alex', direction: 'incoming', peerName: 'Bob' })
  assert.match(sys, /c'est toi qui décroches/)
  assert.match(sys, /déjà dit « Allô \? »/, 'le modèle sait que l’accueil a déjà été dit')
  assert.ok(CallDialog.FALLBACK_LINE.length > 10)
  await kv.close()
})

// ---------- recherche Internet pendant un appel ----------

await test('Appel : le modèle demande une recherche Internet, le bot cherche puis lit la réponse', async () => {
  const kv = await newKv('call-web')
  const settings = new Settings(kv)
  const said = []
  const seen = []
  const searches = []
  let turn = 0
  const client = {
    chat: async (args) => {
      seen.push(args.messages)
      turn++
      if (turn === 1) {
        // Le modèle demande une recherche, en plusieurs morceaux de flux
        args.onDelta?.('Un instant, ')
        args.onDelta?.('<web>météo ')
        args.onDelta?.('Paris demain</web>')
        return { text: 'Un instant, <web>météo Paris demain</web>' }
      }
      args.onDelta?.('Demain à Paris, ')
      args.onDelta?.('il fera beau.')
      return { text: 'Demain à Paris, il fera beau.' }
    },
  }
  const dialog = new CallDialog({
    client,
    settings,
    ownerName: 'Alex',
    model: 'fast/model',
    altModel: '',
    fallbackModel: '',
    hedgeMs: 200,
    log: silent,
    search: async (q, opts) => {
      searches.push({ q, opts })
      return { query: q, provider: 'test', results: [{ title: 'Météo Paris', url: 'https://exemple.fr/meteo', snippet: 'Soleil 24 °C' }] }
    },
  })
  assert.match(dialog.system, /<web>/, 'le prompt d’appel explique la recherche Internet')
  const reply = await dialog.respond('Quel temps demain à Paris ?', { onSentence: (s) => said.push(s) })
  assert.deepEqual(searches.map((s) => s.q), ['météo Paris demain'], 'le bot cherche lui-même, le modèle n’a aucun outil')
  assert.deepEqual(said, ['Un instant,', 'Demain à Paris,', 'il fera beau.'], 'la balise n’est jamais lue à voix haute')
  assert.equal(reply, 'Demain à Paris, il fera beau.')
  assert.equal(seen.length, 2)
  assert.match(String(seen[1].at(-1).content), /Météo Paris/, 'les résultats sont redonnés au modèle')
  assert.equal(dialog.history.at(-1).content, 'Demain à Paris, il fera beau.')
  assert.ok(!dialog.history.some((m) => /<web>/.test(m.content)), 'aucune balise dans l’historique')
  assert.equal(turn, 2)

  // Recherche trop lente : on préfère répondre vite que bloquer l'appel
  let calls = 0
  const slowSeen = []
  const slowDialog = new CallDialog({
    client: {
      chat: async (args) => {
        calls++
        slowSeen.push(args.messages)
        if (calls === 1) return { text: '<web>score du match</web>' }
        return { text: "Je n'ai pas réussi à chercher, désolé." }
      },
    },
    settings,
    ownerName: 'Alex',
    model: 'fast/model',
    altModel: '',
    fallbackModel: '',
    hedgeMs: 200,
    searchTimeoutMs: 30,
    log: silent,
    search: () => new Promise(() => {}),
  })
  const slowSaid = []
  const slowReply = await slowDialog.respond('Quel est le score ?', { onSentence: (s) => slowSaid.push(s) })
  assert.equal(slowReply, "Je n'ai pas réussi à chercher, désolé.")
  assert.match(String(slowSeen[1].at(-1).content), /aucun résultat.*délai dépassé/s)

  // Recherche désactivée (.web off) : pas de consigne, et la balise est retirée quand même
  settings.set('web', false)
  const offDialog = new CallDialog({ client: { chat: async () => ({ text: 'Bonjour.' }) }, settings, log: silent })
  assert.doesNotMatch(offDialog.system, /<web>/)

  // Recherche demandée à voix haute (« cherche sur Internet… ») : forcée même avec .web off
  const forcedSearches = []
  const forcedSeen = []
  const forcedDialog = new CallDialog({
    client: {
      chat: async (args) => {
        forcedSeen.push(args.messages)
        return { text: 'Il fera beau demain à Paris.' }
      },
    },
    settings,
    ownerName: 'Alex',
    model: 'fast/model',
    altModel: '',
    fallbackModel: '',
    hedgeMs: 200,
    log: silent,
    search: async (q) => {
      forcedSearches.push(q)
      return { query: q, provider: 'test', results: [{ title: 'Météo', url: 'https://exemple.fr', snippet: 'Soleil 24 °C' }] }
    },
  })
  assert.doesNotMatch(forcedDialog.system, /<web>/)
  const forcedReply = await forcedDialog.respond('Cherche sur Internet la météo à Paris', { search: 'la météo à Paris' })
  assert.equal(forcedReply, 'Il fera beau demain à Paris.')
  assert.deepEqual(forcedSearches, ['la météo à Paris'])
  assert.equal(forcedSeen.length, 1, 'un seul passage chez le modèle après la recherche')
  assert.match(String(forcedSeen[0].at(-1).content), /Soleil 24 °C/)
  await kv.close()
})

// ---------- file de parole & session d'appel ----------

class FakeMedia extends EventEmitter {
  constructor() {
    super()
    this.played = []
    this.stopped = 0
    this.closed = false
    this.playGate = null
  }
  async play(pcm) {
    this.played.push(pcm)
    if (this.playGate) await this.playGate
  }
  stopPlayback() {
    this.stopped++
  }
  close() {
    this.closed = true
  }
}

await test('Commandes vocales : « cherche sur Internet… » force la recherche, « raccroche » termine l’appel', async () => {
  assert.equal(parseHangupCommand('Raccroche !'), true)
  assert.equal(parseHangupCommand('au revoir'), true)
  assert.equal(parseHangupCommand('Tu peux raccrocher ?'), true)
  assert.equal(parseHangupCommand('raccroche pas'), false)
  assert.equal(parseHangupCommand('bonjour'), false)
  assert.equal(parseVoiceSearch('Cherche sur Internet la météo à Paris'), 'la météo à Paris')
  assert.equal(parseVoiceSearch('recherche sur le web les JO 2028'), 'les JO 2028')
  assert.equal(parseVoiceSearch('Cherche sur Internet'), '')
  assert.equal(parseVoiceSearch('cherche la météo'), null)

  const media = new FakeMedia()
  const spoken = []
  const tts = {
    synthesize: async (text) => {
      spoken.push(text)
      return Buffer.alloc(1600)
    },
  }
  const phrases = ['Cherche sur Internet', 'Cherche sur Internet la météo à Paris', 'Raccroche']
  let turn = 0
  const transcriber = { transcribe: async () => phrases[turn++] }
  const dialogCalls = []
  const dialog = {
    greet: async () => 'Allô ?',
    respond: async (text, opts = {}) => {
      dialogCalls.push({ text, search: opts.search })
      opts.onSentence?.('Demain il fera beau à Paris.')
      return 'Demain il fera beau à Paris.'
    },
  }
  const transcripts = []
  const session = new CallSession({
    media,
    dialog,
    tts,
    transcriber,
    voice: 'femme',
    log: silent,
    config: { greeting: false, silenceMs: 120, threshold: 0.02, bargeIn: false },
    onTranscript: (who, text) => transcripts.push({ who, text }),
  })
  const ended = new Promise((r) => session.once('end', r))
  await session.start()
  const say = async () => {
    media.emit('pcm', Buffer.concat([toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame()]))
    media.emit('pcm', silentFrames(8))
    await sleep(160)
  }
  // 1) « cherche sur Internet » sans sujet : l'IA demande quoi chercher, sans appeler le modèle
  await say()
  assert.equal(dialogCalls.length, 0)
  assert.ok(spoken.some((t) => /Que veux-tu que je cherche/.test(t)))
  // 2) « cherche sur Internet la météo à Paris » : recherche forcée passée au dialogue
  await say()
  assert.deepEqual(dialogCalls, [{ text: 'Cherche sur Internet la météo à Paris', search: 'la météo à Paris' }])
  // 3) « raccroche » : l'IA dit au revoir puis raccroche
  await say()
  const info = await ended
  assert.equal(info.reason, 'local')
  assert.equal(dialogCalls.length, 1, 'le modèle n’est pas appelé pour raccrocher')
  assert.ok(spoken.some((t) => /au revoir/i.test(t)), 'phrase d’au revoir lue à voix haute')
  assert.ok(transcripts.some((t) => t.who === 'assistant' && /au revoir/i.test(t.text)))
  assert.equal(media.closed, true)
})

await test('Plage silencieuse (.nuit) : lecture des plages et heure locale', () => {
  assert.deepEqual(parseQuietRange('22h-8h'), { start: 1320, end: 480, label: '22h-8h' })
  assert.deepEqual(parseQuietRange('22h30-7h'), { start: 1350, end: 420, label: '22h30-7h' })
  assert.deepEqual(parseQuietRange('23:00 à 6:30'), { start: 1380, end: 390, label: '23h-6h30' })
  assert.deepEqual(parseQuietRange('entre 22h et 7h'), { start: 1320, end: 420, label: '22h-7h' })
  assert.deepEqual(parseQuietRange('minuit-8h'), { start: 0, end: 480, label: '0h-8h' })
  assert.equal(parseQuietRange('8h-8h'), null)
  assert.equal(parseQuietRange('n’importe quoi'), null)
  // 21/12/2026 22:30 UTC = 23:30 à Paris (hiver)
  const evening = Date.UTC(2026, 11, 21, 22, 30)
  assert.equal(isQuietNow('22h-8h', { timeZone: 'Europe/Paris', now: evening }), true)
  assert.equal(isQuietNow('22h-8h', { timeZone: 'Europe/Paris', now: evening + 9 * 3_600_000 }), false)
  assert.equal(isQuietNow('', { timeZone: 'Europe/Paris', now: evening }), false)
})

await test('File de parole : joue dans l’ordre et se coupe à l’interruption', async () => {
  const played = []
  let release = null
  let stopped = 0
  const queue = new SpeechQueue({
    synth: async (text) => Buffer.from(text),
    play: async (pcm) => {
      played.push(pcm.toString())
      if (pcm.toString() === 'Un.') {
        await new Promise((r) => {
          release = r
        })
      }
    },
    stop: () => {
      stopped++
      release?.()
    },
    log: silent,
  })
  const idle = new Promise((r) => queue.once('idle', r))
  queue.say('Un.')
  queue.say('Deux.')
  await sleep(20)
  assert.deepEqual(played, ['Un.'])
  assert.equal(queue.queue.length, 1)
  queue.interrupt()
  await idle
  assert.equal(stopped, 1)
  assert.deepEqual(played, ['Un.'], 'la phrase suivante ne doit pas être jouée après interruption')
  assert.equal(queue.speaking, false)
  assert.equal(queue.queue.length, 0)

  // Après interruption, la file marche encore
  played.length = 0
  release = null
  const idle2 = new Promise((r) => queue.once('idle', r))
  queue.say('Trois.')
  queue.say('Quatre.')
  await idle2
  assert.deepEqual(played, ['Trois.', 'Quatre.'])
  await sleep(10)
})

await test('File de parole : synthétise la phrase suivante pendant la lecture', async () => {
  const synthOrder = []
  const played = []
  let release = null
  const queue = new SpeechQueue({
    synth: async (text) => {
      synthOrder.push(text)
      return Buffer.from(text)
    },
    play: async (pcm) => {
      played.push(pcm.toString())
      if (pcm.toString() === 'Un.') {
        await new Promise((r) => {
          release = r
        })
      }
    },
    log: silent,
  })
  const idle = new Promise((r) => queue.once('idle', r))
  queue.say('Un.')
  queue.say('Deux.')
  await sleep(40)
  assert.deepEqual(played, ['Un.'])
  assert.deepEqual(synthOrder, ['Un.', 'Deux.'], 'la suite est déjà prête pendant la lecture')
  release()
  await idle
  assert.deepEqual(played, ['Un.', 'Deux.'])
})

await test('Audio sortant : trames de 60 ms poussées en continu (silence et parole)', async () => {
  const frames = []
  const pacer = new PcmPacer({ push: (f) => frames.push(Int16Array.from(f)) })
  pacer.start()
  await sleep(170)
  assert.ok(frames.length >= 2, `au moins 2 trames poussées (${frames.length})`)
  assert.ok(frames.every((f) => f.length === 960 && f.every((v) => v === 0)), 'silence tant que l’IA ne parle pas')

  // Deux trames pleines de parole (1920 échantillons = 3840 octets)
  const speech = Buffer.alloc(1920 * 2)
  for (let i = 0; i < 1920; i++) speech.writeInt16LE((i % 1000) + 1, i * 2)
  let resolved = false
  const playback = pacer.play(speech).then(() => {
    resolved = true
  })
  await sleep(170)
  await playback
  assert.equal(resolved, true, 'play se termine une fois la parole poussée')
  const spoken = frames.filter((f) => f.some((v) => v !== 0))
  assert.equal(spoken.length, 2, 'deux trames de parole')
  for (let k = 0; k < 2; k++) {
    for (let i = 0; i < 960; i++) assert.equal(spoken[k][i], ((k * 960 + i) % 1000) + 1)
  }

  // Le silence reprend après la phrase
  const afterSpeech = frames.length
  await sleep(130)
  const tail = frames.slice(afterSpeech)
  assert.ok(tail.length >= 1 && tail.every((f) => f.every((v) => v === 0)), 'silence après la phrase')

  // Interruption (barge-in) : la lecture en cours s'arrête et se résout
  const long = Buffer.alloc(1920 * 2 * 10, 0x22)
  const cut = pacer.play(long)
  await sleep(80)
  pacer.flush()
  await cut
  const afterFlush = frames.length
  assert.ok(frames.slice(0, afterFlush).some((f) => f.some((v) => v === 0x2222)), 'la parole avait commencé')
  await sleep(130)
  assert.ok(frames.slice(afterFlush).every((f) => f.every((v) => v === 0)), 'silence après interruption')

  pacer.stop()
  const stopped = frames.length
  await sleep(130)
  assert.equal(frames.length, stopped, 'plus aucune trame après stop')
})

await test('Media VoIP : silence continu vers l’appel, parole, audio entrant et fermeture', async () => {
  const pushed = []
  let connected = false
  let hangup = 0
  const tx = new EventEmitter()
  tx.destroy = () => {}
  const fakeCall = new EventEmitter()
  fakeCall.wasm = {
    mediaConnected: () => connected,
    pushPcm: (frame) => {
      pushed.push(Int16Array.from(frame))
      return true
    },
  }
  fakeCall.receiver = { subscribe: () => tx }
  fakeCall.hangup = async () => {
    hangup++
  }
  const media = new VoipMedia({ baileysVoip: { CallStatus: { Ended: 'ended' } }, call: fakeCall, log: silent })

  // Média pas encore établi : on ne remplit pas la file du moteur (16 trames max)
  await sleep(140)
  assert.equal(pushed.length, 0)
  connected = true
  await sleep(190)
  assert.ok(pushed.length >= 2, 'des trames sont poussées dès que le média est établi')
  assert.ok(pushed.every((f) => f.length === 960 && f.every((v) => v === 0)), 'silence continu')

  const speech = Buffer.alloc(1920 * 2)
  for (let i = 0; i < 1920; i++) speech.writeInt16LE(1234, i * 2)
  await media.play(speech)
  assert.ok(pushed.some((f) => f.every((v) => v === 1234)), 'la voix est poussée vers l’appel')

  // Audio entrant du receiver relayé tel quel (tranches de 20 ms)
  const heard = []
  media.on('pcm', (c) => heard.push(c))
  tx.emit('data', Buffer.alloc(640, 7))
  assert.equal(heard.length, 1)
  assert.equal(heard[0].length, 640)

  media.close()
  assert.equal(hangup, 1)
  const count = pushed.length
  await sleep(140)
  assert.equal(pushed.length, count, 'plus de trames après fermeture')
})

await test('Session d’appel : écoute, transcrit, répond à la voix et raccroche', async () => {
  const media = new FakeMedia()
  const transcripts = []
  const ttsCalls = []
  const tts = {
    synthesize: async (text, voice) => {
      ttsCalls.push({ text, voice })
      return Buffer.alloc(1600)
    },
  }
  const transcriber = { transcribe: async () => 'bonjour' }
  const dialogCalls = []
  const dialog = {
    greet: async () => 'Allô ?',
    respond: async (text, { onSentence } = {}) => {
      dialogCalls.push(text)
      onSentence?.('Bonjour, ça va bien.')
      onSentence?.('Et toi ?')
      return 'Bonjour, ça va bien. Et toi ?'
    },
  }
  const session = new CallSession({
    media,
    dialog,
    tts,
    transcriber,
    voice: 'robot',
    log: silent,
    config: { greeting: false, silenceMs: 120, threshold: 0.02, bargeIn: false },
    onTranscript: (who, text) => transcripts.push({ who, text }),
  })
  const ended = new Promise((r) => session.once('end', r))
  await session.start()

  // 1) L'interlocuteur parle 420 ms puis se tait 300 ms -> fin de phrase détectée
  media.emit('pcm', Buffer.concat([toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame()]))
  media.emit('pcm', silentFrames(8))
  await sleep(150)
  assert.deepEqual(dialogCalls, ['bonjour'])
  assert.equal(ttsCalls.length, 2)
  assert.ok(ttsCalls.every((c) => c.voice === 'robot'))
  assert.equal(media.played.length, 2)
  assert.ok(transcripts.some((t) => t.who === 'user' && t.text === 'bonjour'))
  assert.ok(transcripts.some((t) => t.who === 'assistant' && /Bonjour/.test(t.text)))

  session.stop('local')
  const info = await ended
  assert.equal(info.reason, 'local')
  assert.equal(media.closed, true)
  await sleep(10)
})

await test('Session d’appel : barge-in coupe l’IA quand l’interlocuteur reparle', async () => {
  const media = new FakeMedia()
  let releasePlay
  media.playGate = new Promise((r) => {
    releasePlay = r
  })
  const tts = { synthesize: async () => Buffer.alloc(1600) }
  const transcriber = { transcribe: async () => 'stop' }
  let turns = 0
  const dialog = {
    greet: async () => '',
    respond: async (text, { onSentence } = {}) => {
      turns++
      onSentence?.('Une longue phrase.')
      onSentence?.('Puis une autre.')
      return 'Une longue phrase. Puis une autre.'
    },
  }
  const session = new CallSession({
    media,
    dialog,
    tts,
    transcriber,
    log: silent,
    config: { greeting: false, silenceMs: 120, threshold: 0.02, bargeIn: true, bargeInMs: 180 },
  })
  await session.start()
  // Déclenche une réponse : 7 trames voix + 4 silences (240 ms > 120 ms)
  media.emit('pcm', Buffer.concat([toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame()]))
  media.emit('pcm', silentFrames(4))
  await sleep(80)
  assert.equal(turns, 1)
  assert.equal(session.speech.speaking, true, 'l’IA est en train de parler')
  const genBefore = session.generation
  // L'interlocuteur reparle par-dessus : 4 trames (240 ms > 180 ms) -> barge-in
  media.emit('pcm', Buffer.concat([toneFrame(), toneFrame(), toneFrame(), toneFrame()]))
  await sleep(30)
  assert.ok(session.generation > genBefore, 'génération invalidée')
  assert.ok(media.stopped >= 1, 'lecture coupée')
  assert.equal(session.speech.queue.length, 0)
  releasePlay()
  session.stop('local')
  await sleep(10)
})

await test('Session d’appel : l’audio entrant en tranches de 20 ms est bien entendu', async () => {
  const media = new FakeMedia()
  const heard = []
  const tts = { synthesize: async () => Buffer.alloc(1600) }
  const transcriber = { transcribe: async () => 'bonjour' }
  const dialog = {
    greet: async () => '',
    respond: async (text, { onSentence } = {}) => {
      heard.push(text)
      onSentence?.('Oui.')
      return 'Oui.'
    },
  }
  const session = new CallSession({
    media,
    dialog,
    tts,
    transcriber,
    log: silent,
    config: { greeting: false, silenceMs: 120, threshold: 0.02, bargeIn: false },
  })
  await session.start()
  // Le moteur baileys-voip livre des tranches de 20 ms (640 octets), pas des trames de 60 ms
  const pcm = Buffer.concat([toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), toneFrame(), silentFrames(6)])
  for (let off = 0; off < pcm.length; off += 640) media.emit('pcm', pcm.subarray(off, off + 640))
  await sleep(120)
  assert.deepEqual(heard, ['bonjour'], 'la phrase est transcrite et l’IA répond')
  assert.equal(media.played.length, 1)
  session.stop('local')
  await sleep(10)
})

await test('Transcription d’appel : format lisible (interlocuteur / IA) et limite', () => {
  const txt = formatCallTranscript({
    peerName: 'Bob',
    transcript: [
      { role: 'assistant', text: 'Allô ?' },
      { role: 'user', text: ' Bonjour\nça va ? ' },
      { role: 'assistant', text: 'Oui.' },
    ],
  })
  assert.equal(txt, '📝 *Transcription de l’appel*\n🤖 IA : Allô ?\n👤 Bob : Bonjour ça va ?\n🤖 IA : Oui.')
  assert.equal(formatCallTranscript({ peerName: 'Bob', transcript: [] }), '')
  assert.equal(formatCallTranscript({ transcript: [{ role: 'user', text: '   ' }] }), '')
  assert.equal(formatCallTranscript({ peerName: 'Bob', transcript: [{ role: 'user', text: 'salut' }] }), '📝 *Transcription de l’appel*\n👤 Bob : salut')
  const cut = formatCallTranscript({ peerName: 'Bob', transcript: [{ role: 'user', text: 'a'.repeat(300) }], limit: 60 })
  assert.match(cut, /transcription coupée/)
  assert.ok(cut.length < 200)
})

await test('Appels : transcription complète envoyée dans « Moi », activée par défaut et désactivable', async () => {
  const kv = await newKv('calls-report')
  const settings = new Settings(kv)
  assert.equal(settings.get('callTranscript'), true, 'transcription activée par défaut')
  const selfJid = '33600000000@s.whatsapp.net'
  const target = '33612345678@s.whatsapp.net'
  const sent = []
  const wa = {
    me: { name: 'Alex' },
    selfJid: () => selfJid,
    send: async (jid, content) => sent.push({ jid, ...content }),
  }
  // Faux client IA : réponse d'accueil puis réponse à la phrase de l'interlocuteur (en flux)
  const client = {
    chat: async ({ messages, onDelta }) => {
      const last = messages.at(-1)?.content || ''
      const reply = /Décroche|Dis bonjour|salutation/i.test(last) ? 'Bonjour !' : 'Oui, très bien.'
      onDelta?.(reply)
      return { text: reply }
    },
  }
  const svc = new CallService({ wa, settings, config: { voice: {}, media: {} }, client, log: silent, bot: { label: () => 'Bob' } })
  svc.ready = true
  svc.voip = { CallStatus: { Ended: 'ended' } }
  svc.prepare = async () => true
  svc.warmup = () => {}
  svc.tts = { synthesize: async () => Buffer.alloc(1920) }
  svc.transcriber = { transcribe: async () => 'ça va ?' }
  const created = []
  svc.calls = {
    place: async () => {
      const call = new EventEmitter()
      const tx = new EventEmitter()
      tx.destroy = () => {}
      call.id = `CALL${created.length + 1}`
      call._tx = tx
      call.wasm = { mediaConnected: () => true, pushPcm: () => true }
      call.receiver = { subscribe: () => tx }
      call.hangup = async () => {}
      created.push(call)
      setTimeout(() => call.emit('active'), 5)
      return call
    },
  }
  const speak = (call) => {
    // Voix de l'interlocuteur en tranches de 20 ms (comme le moteur réel) : 420 ms de parole + 960 ms de silence
    const pcm = Buffer.concat([Buffer.concat(Array.from({ length: 7 }, () => toneFrame())), silentFrames(16)])
    for (let off = 0; off < pcm.length; off += 640) call._tx.emit('data', pcm.subarray(off, off + 640))
  }

  // 1er appel : transcription activée (par défaut)
  await svc.place({ jid: target, originChat: selfJid, self: true })
  await sleep(30)
  assert.equal(created.length, 1)
  speak(created[0])
  await sleep(120)
  created[0].emit('stateChange', { status: 'active' }, { status: 'ended' })
  await sleep(30)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].jid, selfJid, 'message envoyé dans « Moi »')
  const report = sent[0].text
  assert.match(report, /Appel IA avec Bob terminé/)
  assert.match(report, /Transcription de l’appel/)
  assert.match(report, /🤖 IA : Allô, bonjour !/, 'accueil transcrit')
  assert.match(report, /👤 Bob : ça va \?/, 'phrase de l’interlocuteur transcrite')
  assert.match(report, /🤖 IA : Oui, très bien\./, 'réponse de l’IA transcrite')
  assert.doesNotMatch(report, /Dernière phrase de l’interlocuteur/, 'pas de doublon avec le résumé')
  assert.ok(report.length < 4000)

  // 2e appel : transcription désactivée -> résumé seul (avec l'extrait de la dernière phrase)
  settings.set('callTranscript', false)
  await svc.place({ jid: target, originChat: selfJid, self: true })
  await sleep(30)
  speak(created[1])
  await sleep(120)
  created[1].emit('stateChange', { status: 'active' }, { status: 'ended' })
  await sleep(30)
  assert.equal(sent.length, 2)
  const plain = sent[1].text
  assert.match(plain, /Appel IA avec Bob terminé/)
  assert.doesNotMatch(plain, /Transcription de l’appel/)
  assert.doesNotMatch(plain, /🤖 IA :/)
  assert.match(plain, /Dernière phrase de l’interlocuteur : « ça va \? »/)
  await kv.close()
})

await test('Réglages : transcription activée par défaut', () => {
  const d = new Settings({ get: () => null, set: () => {}, kind: 'test' })
  assert.equal(d.get('callTranscript'), true)
  assert.equal(d.get('callModel'), 'zai/glm-4.7-flash')
  assert.equal(d.get('callSilenceMs'), 600, 'fin de phrase détectée en 0,6 s')
})

await test('Transcription : français forcé par défaut (whisper -l fr) et migration des réglages', () => {
  assert.equal(sttLanguage(), 'fr')
  assert.equal(sttLanguage('auto'), 'fr', '« auto » est traité comme français')
  assert.equal(sttLanguage('en'), 'en', 'une langue explicite reste respectée')
  const args = whisperArgs({ modelPath: 'm.bin', wav: 'a.wav', language: 'auto', threads: 4 })
  const at = args.indexOf('-l')
  assert.notEqual(at, -1)
  assert.equal(args[at + 1], 'fr', 'whisper reçoit -l fr')
  assert.ok(args.includes('-sns'), 'jetons non parlés supprimés')
  assert.ok(!args.includes('auto'), 'plus de détection automatique par défaut')
  assert.equal(whisperArgs({ modelPath: 'm.bin', wav: 'a.wav', language: 'en', threads: 4 })[at + 1], 'en')
  assert.equal(new Transcriber({ language: 'auto' }).language, 'fr')
  // Un ancien réglage « auto » migre vers fr ; un choix explicite est conservé
  const migrated = new Map([['settings', { defaultsVersion: 3, callLanguage: 'auto', model: 'nvidia/nemotron-3-ultra-550b-a55b' }]])
  const s1 = new Settings({ get: (k) => migrated.get(k), set: (k, v) => migrated.set(k, v), kind: 'memory' })
  assert.equal(s1.get('callLanguage'), 'fr')
  assert.equal(s1.get('defaultsVersion'), 5)
  assert.equal(migrated.get('settings').defaultsVersion, 5)
  assert.equal(s1.get('callModel'), 'zai/glm-4.7-flash', 'modèle d’appel par défaut : Z.ai GLM Flash (gratuit)')
  const kept = new Map([['settings', { defaultsVersion: 3, callLanguage: 'en' }]])
  const s2 = new Settings({ get: (k) => kept.get(k), set: (k, v) => kept.set(k, v), kind: 'memory' })
  assert.equal(s2.get('callLanguage'), 'en', 'choix explicite conservé')
  // v5 : l'ancien modèle d'appel NVIDIA par défaut (ou « comme le chat ») migre vers Z.ai ; un choix explicite reste
  for (const old of ['nvidia/nemotron-3.5-lightning-30b-a3b', '', undefined]) {
    const m = new Map([['settings', { defaultsVersion: 4, callModel: old }]])
    const s = new Settings({ get: (k) => m.get(k), set: (k, v) => m.set(k, v), kind: 'memory' })
    assert.equal(s.get('callModel'), 'zai/glm-4.7-flash')
    assert.equal(s.get('defaultsVersion'), 5)
  }
  const keptModel = new Map([['settings', { defaultsVersion: 4, callModel: 'google/gemma-3-4b-it' }]])
  const s4 = new Settings({ get: (k) => keptModel.get(k), set: (k, v) => keptModel.set(k, v), kind: 'memory' })
  assert.equal(s4.get('callModel'), 'google/gemma-3-4b-it', 'modèle d’appel explicite conservé')
})

// ---------- écoute gratuite (Groq / Gemini) et IA des appels (Z.ai / Gemini), sans NVIDIA ----------

const loudPcm = (ms = 1000) => {
  const n = Math.round((ms / 1000) * 16000)
  const b = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 8000), i * 2)
  return b
}
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
const sseRes = (chunks) =>
  new Response(
    new ReadableStream({
      start(c) {
        const enc = new TextEncoder()
        for (const ch of chunks) c.enqueue(enc.encode(ch))
        c.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )

await test('Écoute gratuite : Groq Whisper d’abord, puis Gemini Transcribe, puis hors ligne (bascule sur quota)', async () => {
  const calls = []
  let groqStatus = 200
  let geminiStatus = 200
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init })
    if (u.startsWith('https://api.groq.com/openai/v1/audio/transcriptions')) {
      if (groqStatus !== 200) return jsonRes({ error: { message: 'Rate limit reached' } }, groqStatus)
      return jsonRes({ text: ' Bonjour, ça va ? ' })
    }
    if (u.includes('generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent')) {
      if (geminiStatus !== 200) return jsonRes({ error: { code: geminiStatus, message: 'quota' } }, geminiStatus)
      return jsonRes({ candidates: [{ content: { parts: [{ text: 'Ça va très bien.' }] } }] })
    }
    throw new Error('URL inattendue : ' + u)
  }
  const localCalls = []
  const t = new Transcriber({
    mode: 'auto',
    groqKey: 'gsk-test',
    geminiKey: 'gem-test',
    language: 'auto',
    fetchImpl,
    localTranscribe: async (pcm, opts) => {
      localCalls.push(opts)
      return 'texte hors ligne'
    },
  })
  assert.equal(t.language, 'fr')
  assert.deepEqual(t.providers(), ['groq', 'gemini', 'local'], 'Groq puis Gemini, le hors ligne en dernier recours')
  assert.equal(t.providers()[0], 'groq')

  // 1) Groq répond (multipart wav + modèle + langue forcée)
  const text = await t.transcribe(loudPcm())
  assert.equal(text, 'Bonjour, ça va ?')
  assert.equal(t.provider, 'groq')
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer gsk-test')
  assert.equal(calls[0].init.body.get('model'), 'whisper-large-v3-turbo')
  assert.equal(calls[0].init.body.get('language'), 'fr')
  const wav = Buffer.from(await calls[0].init.body.get('file').arrayBuffer())
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF', 'audio envoyé en WAV 16 kHz')

  // 2) Quota Groq (429) : bascule immédiate sur Gemini dans le même appel
  groqStatus = 429
  const text2 = await t.transcribe(loudPcm())
  assert.equal(text2, 'Ça va très bien.')
  assert.equal(t.provider, 'gemini')
  const gem = calls[calls.length - 1]
  assert.match(gem.url, /gemini-transcribe-1:generateContent$/)
  assert.equal(gem.init.headers['x-goog-api-key'], 'gem-test')
  const body = JSON.parse(gem.init.body)
  assert.equal(body.generationConfig.audioTranscriptionConfig.languageCodes[0], 'fr-FR')
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'audio/wav')
  const gemWav = Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64')
  assert.equal(gemWav.toString('ascii', 0, 4), 'RIFF', 'audio envoyé en WAV 16 kHz')

  // 3) Groq est évité pendant 10 min : l'appel suivant va directement à Gemini
  const before = calls.length
  assert.equal(await t.transcribe(loudPcm()), 'Ça va très bien.')
  assert.equal(calls.length, before + 1, 'pas de nouvel essai Groq pendant la mise à l’écart')
  assert.match(calls[calls.length - 1].url, /gemini-transcribe-1/)

  // 4) Gemini aussi en quota : dernier recours hors ligne
  geminiStatus = 429
  assert.equal(await t.transcribe(loudPcm()), 'texte hors ligne')
  assert.equal(t.provider, 'local')
  assert.equal(localCalls.length, 1)

  // 5) Silence : rien n'est envoyé
  const sent = calls.length
  assert.equal(await t.transcribe(Buffer.alloc(32000)), '')
  assert.equal(calls.length, sent)
  assert.equal(localCalls.length, 1)

  // 6) Modes explicites : sans clé, « groq » retombe sur le hors ligne ; « local » ne fait jamais de réseau
  const onlyGroq = new Transcriber({
    mode: 'groq',
    fetchImpl,
    localTranscribe: async () => 'local',
  })
  assert.deepEqual(onlyGroq.providers(), ['local'])
  assert.equal(await onlyGroq.transcribe(loudPcm()), 'local')
  const local = new Transcriber({ mode: 'local', localTranscribe: async () => 'hors ligne' })
  assert.deepEqual(local.providers(), ['local'])

  // 7) mode « api » (ancien NVIDIA) : NVIDIA d'abord, puis secours gratuits (Groq / Gemini déjà en échec) puis local
  const nvidiaCalls = []
  const withNvidia = new Transcriber({
    mode: 'api',
    model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    groqKey: 'gsk-test',
    geminiKey: 'gem-test',
    fetchImpl,
    client: {
      configured: true,
      chat: async (args) => {
        nvidiaCalls.push(args)
        return { text: 'Bonjour depuis NVIDIA.' }
      },
    },
    localTranscribe: async () => 'local',
  })
  assert.deepEqual(withNvidia.providers(), ['nvidia', 'groq', 'gemini', 'local'], 'NVIDIA d’abord, puis les secours gratuits, puis local')
  assert.equal(await withNvidia.transcribe(loudPcm()), 'Bonjour depuis NVIDIA.')
  assert.equal(nvidiaCalls[0].model, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'modèle audio NVIDIA choisi')
  assert.equal(nvidiaCalls[0].messages[1].content[1].type, 'audio_url')
})

await test('Reconnaissance vocale : fonctions Groq / Gemini directes (nettoyage, erreurs)', async () => {
  // Groq : réponse JSON { text } nettoyée ; erreur HTTP claire avec statut
  const ok = await groqTranscribe(loudPcm(), {
    apiKey: 'gsk-test',
    fetchImpl: async () => jsonRes({ text: ' [Musique] Tu peux répéter ? ' }),
  })
  assert.equal(ok, 'Tu peux répéter ?')
  await assert.rejects(
    () => groqTranscribe(loudPcm(), { apiKey: 'gsk-test', fetchImpl: async () => jsonRes({ error: { message: 'quota' } }, 429) }),
    (err) => err.status === 429 && /Groq/.test(err.message),
  )
  await assert.rejects(() => groqTranscribe(loudPcm(), { apiKey: '' }), (err) => err.kind === 'config')

  // Gemini : texte des « parts » (hors pensées), langue BCP-47, erreur claire
  const gm = await geminiTranscribe(loudPcm(), {
    apiKey: 'gem-test',
    language: 'fr',
    fetchImpl: async () =>
      jsonRes({ candidates: [{ content: { parts: [{ thought: true, text: 'réflexion' }, { text: 'Oui, ça marche.' }] } }] }),
  })
  assert.equal(gm, 'Oui, ça marche.')
  await assert.rejects(
    () => geminiTranscribe(loudPcm(), { apiKey: 'gem-test', fetchImpl: async () => jsonRes({ error: { code: 429, message: 'quota' } }, 429) }),
    (err) => err.status === 429 && /Gemini/.test(err.message),
  )
  await assert.rejects(() => geminiTranscribe(loudPcm(), { apiKey: '' }), (err) => err.kind === 'config')
  assert.equal(await geminiTranscribe(Buffer.alloc(0), { apiKey: 'gem-test' }), '')
})

await test('IA des appels : Z.ai GLM Flash en streaming (réflexion coupée) et routage par préfixe', async () => {
  const seen = []
  const zaiFetch = async (url, init = {}) => {
    seen.push({ url: String(url), init, body: JSON.parse(init.body) })
    return sseRes([
      'data: {"choices":[{"delta":{"content":"Bonjour"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":", ça va ?"}}],"model":"glm-4.7-flash"}\n\n',
      'data: [DONE]\n\n',
    ])
  }
  const zai = new OpenAiCompatClient({
    name: 'Z.ai',
    apiKey: 'zai-test',
    keyName: 'ZAI_API_KEY',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    extraBody: (m, r) => ({ thinking: { type: r ? 'enabled' : 'disabled' } }),
    fetchImpl: zaiFetch,
  })
  assert.equal(zai.configured, true)
  const deltas = []
  const res = await zai.chat({
    model: 'zai/glm-4.7-flash',
    messages: [
      { role: 'system', content: 'Tu es au téléphone.' },
      { role: 'user', content: 'Salut' },
    ],
    maxTokens: 120,
    temperature: 1.4,
    onDelta: (d) => deltas.push(d),
    retries: 1,
    timeoutMs: 5000,
  })
  assert.deepEqual(deltas, ['Bonjour', ', ça va ?'], 'les morceaux arrivent en flux, prêts pour la voix')
  assert.equal(res.text, 'Bonjour, ça va ?')
  const req = seen[0]
  assert.equal(req.url, 'https://api.z.ai/api/paas/v4/chat/completions')
  assert.equal(req.init.headers.Authorization, 'Bearer zai-test')
  assert.equal(req.body.model, 'glm-4.7-flash', 'préfixe zai/ retiré')
  assert.equal(req.body.stream, true)
  assert.deepEqual(req.body.thinking, { type: 'disabled' }, 'réflexion coupée pour répondre vite')
  assert.equal(req.body.temperature, 1, 'température bornée à 1 pour Z.ai')
  assert.equal(req.body.max_tokens, 120)

  // Balises de réflexion coupées entre deux morceaux : jamais envoyées à la voix
  const open = '<' + 'think' + '>'
  const close = '<' + '/think' + '>'
  const thinkFetch = async () =>
    sseRes([
      `data: {"choices":[{"delta":{"content":"${open}je réflé"}}]}\n\n`,
      `data: {"choices":[{"delta":{"content":"chis${close}Oui."}}]}\n\n`,
      'data: [DONE]\n\n',
    ])
  const zaiThink = new OpenAiCompatClient({ name: 'Z.ai', apiKey: 'k', baseUrl: 'https://api.z.ai/api/paas/v4', fetchImpl: thinkFetch })
  const said = []
  const res2 = await zaiThink.chat({
    model: 'zai/glm-4.5-flash',
    messages: [{ role: 'user', content: 'x' }],
    onDelta: (d) => said.push(d),
    retries: 1,
  })
  assert.deepEqual(said, ['Oui.'])
  assert.equal(res2.text, 'Oui.')

  // Erreur HTTP : message clair + statut ; clé absente : erreur de configuration sans réseau
  const zaiBad = new OpenAiCompatClient({
    name: 'Z.ai',
    apiKey: 'k',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    fetchImpl: async () => jsonRes({ error: { code: '1302', message: 'Rate limit reached' } }, 429),
  })
  await assert.rejects(
    () => zaiBad.chat({ model: 'zai/glm-4.7-flash', messages: [{ role: 'user', content: 'x' }], retries: 1 }),
    (err) => err.status === 429 && /Z\.ai/.test(err.message),
  )
  let called = false
  const zaiNoKey = new OpenAiCompatClient({
    name: 'Z.ai',
    apiKey: '',
    keyName: 'ZAI_API_KEY',
    baseUrl: 'https://x',
    fetchImpl: async () => {
      called = true
      return jsonRes({})
    },
  })
  await assert.rejects(
    () => zaiNoKey.chat({ model: 'zai/glm-4.7-flash', messages: [] }),
    (err) => err.kind === 'config' && /ZAI_API_KEY/.test(err.message),
  )
  assert.equal(called, false)

  // Gemini : flux SSE (clé dans x-goog-api-key, consignes système à part, rôles user/model)
  const gemSeen = []
  const gemini = new GeminiClient({
    apiKey: 'gem-test',
    fetchImpl: async (url, init = {}) => {
      gemSeen.push({ url: String(url), init, body: JSON.parse(init.body) })
      if (String(url).includes('streamGenerateContent?alt=sse')) {
        return sseRes([
          'data: {"candidates":[{"content":{"parts":[{"text":"Oui"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":", bien sûr."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3,"totalTokenCount":13},"modelVersion":"gemini-3.5-flash-lite"}\n\n',
        ])
      }
      return jsonRes({ candidates: [{ content: { parts: [{ text: 'Réponse complète.' }] } }], modelVersion: 'gemini-3.5-flash-lite' })
    },
  })
  const gemDeltas = []
  const gr = await gemini.chat({
    model: 'gemini/gemini-3.5-flash-lite',
    messages: [
      { role: 'system', content: 'Consignes.' },
      { role: 'user', content: 'Salut' },
      { role: 'assistant', content: 'Coucou' },
      { role: 'user', content: 'Ça va ?' },
    ],
    onDelta: (d) => gemDeltas.push(d),
    retries: 1,
  })
  assert.deepEqual(gemDeltas, ['Oui', ', bien sûr.'])
  assert.equal(gr.text, 'Oui, bien sûr.')
  assert.equal(gr.usage.total_tokens, 13)
  assert.equal(gemSeen[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse')
  assert.equal(gemSeen[0].init.headers['x-goog-api-key'], 'gem-test')
  assert.equal(gemSeen[0].body.systemInstruction.parts[0].text, 'Consignes.')
  assert.deepEqual(gemSeen[0].body.contents.map((c) => c.role), ['user', 'model', 'user'])
  assert.equal(gemSeen[0].body.contents[0].parts[0].text, 'Salut')
  const g2 = await gemini.chat({ model: 'gemini/gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'Bonjour' }], retries: 1 })
  assert.equal(g2.text, 'Réponse complète.')
  assert.match(gemSeen[1].url, /:generateContent$/)
  assert.deepEqual(
    gemSeen[0].body.generationConfig.thinkingConfig,
    { thinkingLevel: 'minimal' },
    'réflexion Gemini réduite au minimum : la voix démarre sans attendre',
  )
  assert.deepEqual(geminiThinking('gemini-3.5-flash'), { thinkingBudget: 0 })
  assert.equal(geminiThinking('gemini-2.5-flash'), null, 'les anciens modèles n’ont pas de réglage de réflexion')

  // Routeur : préfixe → fournisseur ; sans préfixe → NVIDIA comme avant
  assert.equal(callProvider('zai/glm-4.7-flash'), 'zai')
  assert.equal(callProvider('groq/openai/gpt-oss-20b'), 'groq')
  assert.equal(callProvider('gemini/gemini-3.5-flash-lite'), 'gemini')
  assert.equal(callProvider('nvidia/nemotron-3.5-lightning-30b-a3b'), 'nvidia')
  assert.equal(callProvider('meta/llama-3.3-70b-instruct'), 'nvidia')
  assert.equal(callModelId('gemini/gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite')
  assert.equal(callModelId('groq/openai/gpt-oss-20b'), 'openai/gpt-oss-20b')
  assert.equal(callModelId('nvidia/nemotron-3.5-lightning-30b-a3b'), 'nvidia/nemotron-3.5-lightning-30b-a3b')
  const nvCalls = []
  const nv = {
    configured: true,
    chat: async (opts) => {
      nvCalls.push(opts)
      return { text: 'via nvidia' }
    },
  }
  const router = new CallAiClient({ nvidia: nv, zai, groq: null, gemini })
  assert.equal(router.can('zai/glm-4.7-flash'), true)
  assert.equal(router.can('groq/openai/gpt-20b'), false, 'pas de clé Groq')
  assert.equal(router.can('nvidia/nemotron-3.5-lightning-30b-a3b'), true)
  assert.equal(router.configured, true)
  const nr = await router.chat({ model: 'meta/llama-3.3-70b-instruct', messages: [{ role: 'user', content: 'x' }] })
  assert.equal(nr.text, 'via nvidia')
  assert.equal(nvCalls[0].model, 'meta/llama-3.3-70b-instruct', 'modèle NVIDIA inchangé')
  const zr = await router.chat({ model: 'zai/glm-4.7-flash', messages: [{ role: 'user', content: 'x' }], onDelta: () => {}, retries: 1 })
  assert.equal(zr.text, 'Bonjour, ça va ?', 'le routeur envoie zai/… à Z.ai')
  const noKeys = new CallAiClient({})
  assert.equal(noKeys.configured, false)
  await assert.rejects(() => noKeys.chat({ model: 'zai/glm-4.7-flash', messages: [] }), (err) => err.kind === 'config')

  // Groq : la réflexion de GPT-OSS est réduite au minimum pour que la voix parle vite
  const groqBodies = []
  const built = createCallAiClient({
    config: { voice: { groqApiKey: 'gsk-test', zaiApiKey: 'z', geminiApiKey: 'gem' } },
    fetchImpl: async (url, init = {}) => {
      groqBodies.push(JSON.parse(init.body))
      return jsonRes({ choices: [{ message: { content: 'Oui.' } }], model: 'openai/gpt-oss-20b' })
    },
  })
  const gq = await built.chat({ model: 'groq/openai/gpt-oss-20b', messages: [{ role: 'user', content: 'x' }], retries: 1 })
  assert.equal(gq.text, 'Oui.')
  assert.equal(groqBodies[0].reasoning_effort, 'low', 'GPT-OSS ne réfléchit pas longtemps au téléphone')
  assert.equal(groqBodies[0].model, 'openai/gpt-oss-20b')

  // Chaîne d'appel adaptée aux clés présentes : un service gratuit non configuré est sauté
  const zaiOnly = new CallAiClient({
    zai: new OpenAiCompatClient({ name: 'Z.ai', apiKey: 'z', baseUrl: 'https://x' }),
  })
  assert.deepEqual(callModelChain({ client: zaiOnly, primary: 'zai/glm-4.7-flash', backup: 'gemini/gemini-3.5-flash-lite' }), {
    altModel: '',
    extraModels: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
  })
  const groqOnly = new CallAiClient({
    groq: new OpenAiCompatClient({ name: 'Groq', apiKey: 'g', baseUrl: 'https://x' }),
  })
  assert.deepEqual(callModelChain({ client: groqOnly, primary: 'zai/glm-4.7-flash', backup: 'gemini/gemini-3.5-flash-lite' }), {
    altModel: 'groq/openai/gpt-oss-20b',
    extraModels: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
  })
  assert.deepEqual(callModelChain({ client: router, primary: 'zai/glm-4.7-flash', backup: 'gemini/gemini-3.5-flash-lite' }), {
    altModel: 'gemini/gemini-3.5-flash-lite',
    extraModels: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
  })
  // Sans client capable (test simple) : comportement d'origine
  assert.equal(callModelChain({ primary: 'x/y', backup: 'z/w' }).altModel, 'z/w')
})

await test('Appel sans NVIDIA : Z.ai refusé → Gemini Flash-Lite prend le relais via le routeur', async () => {
  const settings = new Settings({ get: () => null, set: () => {}, kind: 'test' })
  const zaiCalls = []
  const gemCalls = []
  let nvidiaCalled = 0
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('api.z.ai')) {
      zaiCalls.push(JSON.parse(init.body))
      return jsonRes({ error: { code: '1302', message: 'Rate limit reached' } }, 429)
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      gemCalls.push(JSON.parse(init.body))
      return sseRes(['data: {"candidates":[{"content":{"parts":[{"text":"Oui, ça va !"}]},"finishReason":"STOP"}]}\n\n'])
    }
    throw new Error('URL inattendue : ' + u)
  }
  const router = new CallAiClient({
    nvidia: {
      configured: true,
      chat: async () => {
        nvidiaCalled++
        return { text: 'jamais' }
      },
    },
    zai: new OpenAiCompatClient({ name: 'Z.ai', apiKey: 'z', baseUrl: 'https://api.z.ai/api/paas/v4', fetchImpl }),
    gemini: new GeminiClient({ apiKey: 'g', fetchImpl }),
    log: silent,
  })
  const dialog = new CallDialog({
    client: router,
    settings,
    ownerName: 'Alex',
    peerName: 'Bob',
    direction: 'incoming',
    language: 'fr',
    model: 'zai/glm-4.7-flash',
    fallbackModel: 'nvidia/nemotron-3-ultra-550b-a55b',
    altModel: 'gemini/gemini-3.5-flash-lite',
    hedgeMs: 50,
    callTimeoutMs: 5000,
    log: silent,
  })
  const said = []
  const reply = await dialog.respond('Ça va ?', { onSentence: (s) => said.push(s) })
  assert.equal(reply, 'Oui, ça va !')
  assert.deepEqual(said, ['Oui,', 'ça va !'], 'la voix démarre dès la première virgule')
  assert.equal(zaiCalls.length, 1)
  assert.equal(zaiCalls[0].model, 'glm-4.7-flash')
  assert.equal(gemCalls.length, 1, 'Gemini Flash-Lite prend le relais')
  assert.equal(nvidiaCalled, 0, 'NVIDIA jamais appelé pour un appel vocal')
  assert.ok(dialog.cooling.has('zai/glm-4.7-flash'), 'Z.ai saturé est mis de côté')
  assert.equal(dialog.modelBroken, true)

  // Tour suivant : Z.ai (429) n'est pas retenté, Gemini répond directement (pas de seconde d'attente)
  const said2 = []
  const reply2 = await dialog.respond('Et toi ?', { onSentence: (s) => said2.push(s) })
  assert.equal(reply2, 'Oui, ça va !')
  assert.deepEqual(said2, ['Oui,', 'ça va !'])
  assert.equal(zaiCalls.length, 1, 'un modèle saturé n’est pas réessayé à chaque tour')
  assert.equal(gemCalls.length, 2, 'Gemini enchaîne sans repasser par Z.ai')
  assert.equal(nvidiaCalled, 0)
})

await test('Client NVIDIA : annulation d’un flux (barge-in) et absence de nouvelles tentatives pour les appels', async () => {
  // 1) Flux en cours annulé : le lecteur est libéré et l’erreur est de kind « aborted »
  let calls = 0
  let cancelled = false
  const encoder = new TextEncoder()
  const client = new NvidiaClient({
    apiKey: 'nvapi-test',
    fetchImpl: async (url, init) => {
      calls++
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Bonjour"}}]}\n\n'))
          init.signal.addEventListener('abort', () => {
            cancelled = true
            try {
              ctrl.error(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            } catch {}
          })
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const ac = new AbortController()
  const seen = []
  await assert.rejects(
    client.chat({
      model: 'test/model',
      messages: [{ role: 'user', content: 'Salut' }],
      signal: ac.signal,
      onDelta: (piece) => {
        seen.push(piece)
        ac.abort()
      },
    }),
    (err) => err.kind === 'aborted',
  )
  assert.deepEqual(seen, ['Bonjour'])
  assert.equal(cancelled, true, 'le flux HTTP est annulé')
  assert.equal(calls, 1, 'aucune nouvelle tentative après annulation')

  // 2) Erreur 500 avec retries: 1 -> une seule requête (pas de blocage de plusieurs secondes)
  let tries = 0
  const failing = new NvidiaClient({
    apiKey: 'nvapi-test',
    fetchImpl: async () => {
      tries++
      return new Response('{"detail":"indisponible"}', { status: 500 })
    },
  })
  await assert.rejects(
    failing.chat({ model: 'test/model', messages: [{ role: 'user', content: 'Salut' }], retries: 1 }),
    (err) => err.status === 500,
  )
  assert.equal(tries, 1)
})

// ---------- commandes & réglages ----------

class FakeWA extends EventEmitter {
  constructor() {
    super()
    this.me = { id: '33600000000@s.whatsapp.net', lid: '99999999@lid', number: '33600000000', name: 'Alex' }
    this.connected = true
    this.sent = []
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
  async send(jid, content) {
    const id = `BOT${++this.count}`
    this.botIds.add(id)
    this.sent.push({ jid, text: content?.text ?? '', content })
    return { key: { id, remoteJid: jid, fromMe: true } }
  }
  async react() {
    return true
  }
  async presence() {}
  async downloadMedia(msg) {
    return msg._buf || Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
  }
  async deleteForEveryone() {}
  async groupMetadata() {
    return null
  }
  async checkNumber(digits) {
    return this.unknown.has(digits) ? null : `${digits}@s.whatsapp.net`
  }
  async pnForLid() {
    return null
  }
  publicStatus() {
    return { connected: this.connected, status: this.connected ? 'connecté' : 'déconnecté' }
  }
}

let seq = 0
const stamp = () => Math.floor(Date.now() / 1000)
const incoming = (remoteJid, body, { fromMe = false, pushName = 'Alex' } = {}) => ({
  key: { remoteJid, fromMe, id: `V${++seq}` },
  message: { conversation: body },
  pushName,
  messageTimestamp: stamp(),
})

await test('Commandes : .voix, .autoaicall et .aicall (discussion, Moi, stop, statut)', async () => {
  const kv = await newKv('commands')
  const settings = new Settings(kv)
  settings.set('replyDelay', 0)
  settings.set('ownerName', 'Alex')
  const wa = new FakeWA()
  const ai = {
    calls: [],
    client: { configured: true, listModels: async () => [] },
    async reply(args) {
      this.calls.push(args)
      return { text: 'ok', files: [], cmds: [], schedules: [], tags: [] }
    },
  }
  const calls = {
    ready: true,
    placed: [],
    stops: [],
    active: [],
    async place(opts) {
      this.placed.push(opts)
    },
    stop(opts) {
      this.stops.push(opts)
      return 1
    },
    describeActive() {
      return this.active
    },
  }
  const config = { prefix: '.', botName: 'Nova', ownerName: 'Alex', timeZone: 'Europe/Paris', defaultCountryCode: '33' }
  const bot = new Bot({ wa, kv, settings, ai, config, log: silent, calls })
  const self = wa.me.id
  const friend = '33611111111@s.whatsapp.net'
  const group = '120363000000000001@g.us'
  const up = async (msg, wait = 50) => {
    await bot.onUpsert({ messages: [msg], type: 'notify' })
    await sleep(wait)
  }
  const last = () => wa.sent.at(-1).text

  // .help : les appels sont documentés, dans un seul message (pas de découpage)
  await up(incoming(self, '.help', { fromMe: true }))
  const help = last()
  assert.ok(help.includes('.aicall') && help.includes('.autoaicall') && help.includes('.voix'), help.slice(-300))
  assert.ok(help.includes('.transcription'), 'la transcription des appels est documentée')
  assert.match(help, /Appels vocaux IA/)

  // .transcription : activée par défaut, bascule on/off
  assert.equal(settings.get('callTranscript'), true)
  await up(incoming(self, '.transcription off', { fromMe: true }))
  assert.equal(settings.get('callTranscript'), false)
  assert.match(last(), /désactivée/)
  await up(incoming(self, '.transcription', { fromMe: true }))
  assert.equal(settings.get('callTranscript'), true)
  assert.match(last(), /activée/)
  await up(incoming(self, '.transcription oui', { fromMe: true }))
  assert.equal(settings.get('callTranscript'), true)
  await up(incoming(self, '.transcription peut-etre', { fromMe: true }))
  assert.match(last(), /on\* ou \*off/)
  await up(incoming(self, '.help transcription', { fromMe: true }))
  assert.match(last(), /\.transcription\* \[on\/off\]/)
  assert.match(last(), /désactivable avec \.transcription off/)

  // .modelappel : modèle rapide des appels
  await up(incoming(self, '.modelappel', { fromMe: true }))
  assert.match(last(), /Modèle des appels vocaux/)
  assert.match(last(), /glm-4\.7-flash/)
  await up(incoming(self, '.modelappel google\/gemma-3-4b-it', { fromMe: true }))
  assert.equal(settings.get('callModel'), 'google/gemma-3-4b-it')
  assert.match(last(), /google\/gemma-3-4b-it/)
  await up(incoming(self, '.modelappel auto', { fromMe: true }))
  assert.equal(settings.get('callModel'), '')
  assert.match(last(), /comme le chat/)
  await up(incoming(self, '.modelappel nvidia\/nemotron-3.5-bolt-e4b', { fromMe: true }))
  assert.equal(settings.get('callModel'), 'nvidia/nemotron-3.5-bolt-e4b')
  await up(incoming(self, '.help modelappel', { fromMe: true }))
  assert.match(last(), /modèle rapide à part/)
  assert.match(last(), /bascule tout seul sur le modèle habituel/)

  // .menu : le modèle des appels et la transcription sont réglables
  await up(incoming(self, '.menu', { fromMe: true }))
  assert.match(last(), /Transcription des appels dans « Moi »/)
  assert.match(last(), /Modèle rapide des appels/)
  await up(incoming(self, '0', { fromMe: true }))

  // .voix : liste puis choix par numéro et par nom
  await up(incoming(self, '.voix', { fromMe: true }))
  assert.match(last(), /Voix de l'IA au téléphone/)
  assert.match(last(), /1\.\* 👩 Femme/)
  await up(incoming(self, '.voix 2', { fromMe: true }))
  assert.equal(settings.get('voice'), 'homme')
  assert.match(last(), /Homme/)
  await up(incoming(self, '.voix alien', { fromMe: true }))
  assert.equal(settings.get('voice'), 'alien')
  await up(incoming(self, '.voix inconnue', { fromMe: true }))
  assert.match(last(), /Voix inconnue/)
  assert.equal(settings.get('voice'), 'alien', 'un nom inconnu ne change pas la voix')
  // La voix est persistée dans les réglages
  const kv2 = await newKv('commands-reload')
  const s1 = new Settings(kv2)
  s1.set('voice', 'robot')
  const s2 = new Settings(kv2)
  assert.equal(s2.get('voice'), 'robot')
  await kv2.close()

  // .autoaicall : refusé dans « Moi » et dans un groupe, activable dans la discussion d'un contact
  await up(incoming(self, '.autoaicall', { fromMe: true }))
  assert.match(last(), /discussion avec un contact/)
  assert.equal(settings.isCallEnabled([self]), false)
  await up(incoming(group, '.autoaicall', { fromMe: true }))
  assert.match(last(), /appels WhatsApp sont privés/)
  await up(incoming(friend, '.autoaicall', { fromMe: true }))
  assert.match(last(), /Appels IA : \*activé ✅\*/)
  assert.equal(settings.isCallEnabled([friend]), true)
  await up(incoming(friend, '.autoaicall off', { fromMe: true }))
  assert.match(last(), /désactivé/)
  assert.equal(settings.isCallEnabled([friend]), false)
  // Bascule sans argument
  await up(incoming(friend, '.autoaicall', { fromMe: true }))
  assert.equal(settings.isCallEnabled([friend]), true)
  // .stop ici coupe aussi les appels entrants
  await up(incoming(friend, '.stop', { fromMe: true }))
  assert.equal(settings.isCallEnabled([friend]), false)

  // .aicall dans une discussion avec un contact : appelle ce contact sans numéro
  await up(incoming(friend, '.aicall', { fromMe: true }))
  assert.equal(calls.placed.length, 1)
  assert.deepEqual(calls.placed[0], { jid: friend, originChat: friend, self: false })
  assert.match(last(), /a décroché/)

  // .aicall depuis « Moi » : sans numéro -> demande un numéro ; avec numéro -> appelle
  await up(incoming(self, '.aicall', { fromMe: true }))
  assert.match(last(), /précise qui appeler/)
  assert.equal(calls.placed.length, 1)
  await up(incoming(self, '.aicall +33 6 12 34 56 78', { fromMe: true }))
  assert.equal(calls.placed.length, 2)
  assert.deepEqual(calls.placed[1], { jid: '33612345678@s.whatsapp.net', originChat: self, self: true })
  // Numéro local (0…) converti avec l'indicatif du pays
  await up(incoming(self, '.aicall 06 98 76 54 32', { fromMe: true }))
  assert.equal(calls.placed.at(-1).jid, '33698765432@s.whatsapp.net')
  // Numéro inconnu de WhatsApp
  wa.unknown.add('33600000001')
  await up(incoming(self, '.aicall +33600000001', { fromMe: true }))
  assert.match(last(), /❌/)
  assert.equal(calls.placed.length, 3)
  // Impossible de s'appeler soi-même
  await up(incoming(self, '.aicall +33600000000', { fromMe: true }))
  assert.match(last(), /toi-même/)
  // Groupe sans numéro -> demande un numéro
  await up(incoming(group, '.aicall', { fromMe: true, pushName: 'Bob' }))
  assert.match(last(), /Dans un groupe, précise le numéro/)

  // .aicall statut / stop
  calls.active = [{ direction: 'outgoing', peerName: 'Bob', durationMs: 65000, turns: 2, pending: false }]
  await up(incoming(self, '.aicall statut', { fromMe: true }))
  assert.match(last(), /Appels IA en cours\* \(1\)/)
  assert.match(last(), /Bob.*1 min 05 s|Bob.*01:05/)
  await up(incoming(self, '.aicall stop', { fromMe: true }))
  assert.match(last(), /Appel IA raccroché/)
  assert.equal(calls.stops.at(-1).self, true)

  // Service indisponible / pas prêt
  calls.ready = false
  await up(incoming(friend, '.aicall', { fromMe: true }))
  assert.match(last(), /pas disponibles/)
  calls.ready = true
  bot.calls = null
  await up(incoming(friend, '.aicall', { fromMe: true }))
  assert.match(last(), /indisponible/)
  bot.calls = calls

  // .reglages et .statut mentionnent les appels et la voix
  await up(incoming(self, '.reglages', { fromMe: true }))
  assert.match(last(), /Voix de l'IA au téléphone/)
  assert.match(last(), /Transcription des appels dans « Moi » : oui/)
  await up(incoming(self, '.statut', { fromMe: true }))
  assert.match(last(), /Appels vocaux IA : prêts/)

  // .aicall programmé : « .aicall +33… dans 2h » crée un job d'appel exécuté à l'heure dite
  const placedBefore = calls.placed.length
  await up(incoming(self, '.aicall +33698765432 dans 2h', { fromMe: true }))
  assert.match(last(), /Programmé/)
  assert.match(last(), /Appel IA/)
  const job = bot.scheduler.list().find((j) => j.type === 'call')
  assert.ok(job, 'appel programmé créé')
  assert.equal(job.chat, '33698765432@s.whatsapp.net')
  assert.ok(job.at > Date.now() + 3_500_000 && job.at <= Date.now() + 2 * 3_600_000 + 5000)
  await bot.scheduler.tick(job.at + 1000)
  await sleep(30)
  assert.equal(calls.placed.length, placedBefore + 1)
  assert.equal(calls.placed.at(-1).jid, '33698765432@s.whatsapp.net')
  assert.ok(!bot.scheduler.list().some((j) => j.id === job.id), 'job consommé')

  // Plage silencieuse : appel programmé ignoré + prévenu dans « Moi », messages sans réponse
  await up(incoming(self, '.nuit 22h-8h', { fromMe: true }))
  assert.equal(settings.get('quietHours'), '22h-8h')
  assert.match(last(), /22h-8h/)
  const realIsQuiet = bot.isQuiet.bind(bot)
  bot.isQuiet = () => true
  await up(incoming(self, '.aicall +33698765432 dans 1h', { fromMe: true }))
  const job2 = bot.scheduler.list().find((j) => j.type === 'call')
  const sentBefore = wa.sent.length
  await bot.scheduler.tick(job2.at + 1000)
  await sleep(30)
  assert.equal(calls.placed.length, placedBefore + 1, 'aucun appel passé pendant la plage silencieuse')
  assert.match(wa.sent.slice(sentBefore).map((s) => s.text).join('\n'), /ignoré.*plage silencieuse/)
  await up(incoming(friend, '.ai', { fromMe: true }))
  const aiCalls = ai.calls.length
  await up(incoming(friend, 'Salut'), 120)
  assert.equal(ai.calls.length, aiCalls, 'aucune réponse IA pendant la plage silencieuse')
  bot.isQuiet = realIsQuiet
  await up(incoming(self, '.nuit off', { fromMe: true }))
  assert.equal(settings.get('quietHours'), '')
  assert.match(last(), /désactivée/)
  assert.equal(bot.isQuiet(), false)

  // .vocal : modes, test en note vocale OGG/Opus (ptt), repli texte ; .ecoute on/off
  assert.equal(settings.get('voiceReply'), 'off')
  await up(incoming(self, '.vocal', { fromMe: true }))
  assert.match(last(), /Notes vocales en réponse/)
  await up(incoming(self, '.vocal on', { fromMe: true }))
  assert.equal(settings.get('voiceReply'), 'on')
  await up(incoming(self, '.vocal auto', { fromMe: true }))
  assert.equal(settings.get('voiceReply'), 'auto')
  bot.voiceTts = () => ({ synthesize: async () => Buffer.from('PCM16K') })
  bot.voiceEncode = async (pcm) => Buffer.from(`OGG:${pcm.length}`)
  await up(incoming(self, '.vocal test', { fromMe: true }))
  assert.match(last(), /Note vocale de test envoyée/)
  const note = wa.sent.slice(-3).map((s) => s.content).find((c) => c?.ptt)
  assert.ok(note, 'note vocale de test envoyée')
  assert.equal(note.ptt, true)
  assert.equal(note.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(note.audio.toString(), 'OGG:6')
  await up(incoming(self, '.vocal off', { fromMe: true }))
  assert.equal(settings.get('voiceReply'), 'off')
  assert.equal(settings.get('voiceNotes'), true)
  await up(incoming(self, '.ecoute off', { fromMe: true }))
  assert.equal(settings.get('voiceNotes'), false)
  await up(incoming(self, '.ecoute on', { fromMe: true }))
  assert.equal(settings.get('voiceNotes'), true)

  await kv.close()
})

await test('Appels : numéros tapés, durée et réglages par défaut', () => {
  assert.equal(parseCallNumber('+33 6 12 34 56 78'), '33612345678')
  assert.equal(parseCallNumber('0033 6 12 34 56 78'), '33612345678')
  assert.equal(parseCallNumber('0612345678', '33'), '33612345678')
  assert.equal(parseCallNumber('+33 06 12 34 56 78'), '33612345678')
  assert.throws(() => parseCallNumber('abc'))
  assert.throws(() => parseCallNumber('123'))
  assert.equal(formatCallDuration(0), '0 s')
  assert.equal(formatCallDuration(65000), '1 min 05 s')
  assert.equal(formatCallDuration(3_725_000), '62 min 05 s')
  const d = new Settings({ get: () => null, set: () => {}, kind: 'test' })
  assert.ok(d.get('voice'))
  assert.equal(d.get('callBargeIn'), true)
  assert.equal(d.isCallEnabled(['x@s.whatsapp.net']), false)
})

// Entrée d'archive tar (en-tête 512 octets + contenu aligné).
function tarEntry(name, { type = '0', data = Buffer.alloc(0), link = '' } = {}) {
  const h = Buffer.alloc(512)
  h.write(name, 0, 'utf8')
  h.write('0000755\0', 100, 'ascii')
  h.write('0000000\0', 108, 'ascii')
  h.write('0000000\0', 116, 'ascii')
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii')
  h.write('        ', 148, 'ascii')
  h.write(type, 156, 'ascii')
  if (link) h.write(link, 157, 'utf8')
  h.write('ustar\0', 257, 'ascii')
  h.write('00', 263, 'ascii')
  let sum = 0
  for (const b of h) sum += b
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const body = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(body)
  return Buffer.concat([h, body])
}

await test('Outils : extraction .tar.gz conserve les liens symboliques (Piper / whisper Linux)', async () => {
  const dir = path.join(tmp, 'tar-test')
  const payload = Buffer.from('contenu-lib')
  const tar = Buffer.concat([
    tarEntry('pkg/libreal.so.1.0', { data: payload }),
    tarEntry('pkg/libreal.so.1', { type: '2', link: 'libreal.so.1.0' }),
    tarEntry('pkg/libreal.so', { type: '2', link: 'libreal.so.1' }),
    tarEntry('pkg/hard.so', { type: '1', link: 'pkg/libreal.so.1.0' }),
    tarEntry('pkg/sub/', { type: '5' }),
  ])
  extractTarGz(gzipSync(tar), dir)
  assert.equal(await fs.readFile(path.join(dir, 'pkg/libreal.so.1.0'), 'utf8'), 'contenu-lib')
  assert.ok((await fs.stat(path.join(dir, 'pkg/sub'))).isDirectory())
  // Lien vers un fichier puis lien vers le lien : lisible partout (lien symbolique sur Linux/macOS, copie de repli sur Windows)
  for (const name of ['libreal.so.1', 'libreal.so', 'hard.so']) {
    assert.equal(await fs.readFile(path.join(dir, 'pkg', name), 'utf8'), 'contenu-lib', name)
  }
  if (process.platform !== 'win32') assert.ok((await fs.lstat(path.join(dir, 'pkg/libreal.so.1'))).isSymbolicLink())
  // Modèles whisper : tailles et noms cohérents
  assert.equal(normalizeWhisperSize('base'), 'base')
  assert.equal(normalizeWhisperSize('large'), 'small')
  assert.equal(normalizeWhisperSize('inconnu'), 'base')
  assert.equal(WHISPER_MODELS.base.file, 'ggml-base-q5_1.bin')
})

await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
const failed = results.filter((ok) => !ok).length
console.log(`\n${results.length - failed}/${results.length} tests réussis (appels vocaux IA)`)
process.exit(failed ? 1 : 0)
