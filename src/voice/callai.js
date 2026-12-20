/**
 * IA des appels vocaux : routeur multi-fournisseurs 100 % gratuits, sans NVIDIA.
 * Le reste du bot (chat, vision, génération) continue d'utiliser NVIDIA : seul le téléphone change.
 *
 * Modèles utilisables dans .modelappel / VOICE_CALL_MODEL (préfixe = fournisseur) :
 *  - « zai/glm-4.7-flash » (défaut)  : Z.ai, gratuit et sans quota quotidien publié (~1 req/s)
 *  - « zai/glm-4.5-flash »           : Z.ai, secours gratuit
 *  - « gemini/gemini-3.5-flash-lite »: Google Gemini, gratuit (500 req/jour)
 *  - « groq/openai/gpt-oss-20b »     : Groq, gratuit (100 req/jour)
 *  - tout autre nom (ex : « nvidia/… », « meta/… ») : l'API NVIDIA du chat, comme avant.
 *
 * Clés : ZAI_API_KEY, GEMINI_API_KEY, GROQ_API_KEY (gratuites, sans carte bancaire).
 * Z.ai et Groq sont compatibles OpenAI ; Gemini utilise son API generateContent / SSE.
 * La « réflexion » des modèles est coupée (Z.ai « thinking: disabled », Gemini « thinkingLevel:
 * minimal », Groq « reasoning_effort: low ») : c'est elle qui ajoutait une seconde de silence.
 */
import { AIError, cleanOutput } from '../ai/nvidia.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ZAI_DEFAULT_URL = 'https://api.z.ai/api/paas/v4'
const GROQ_DEFAULT_URL = 'https://api.groq.com/openai/v1'
const GEMINI_DEFAULT_URL = 'https://generativelanguage.googleapis.com/v1beta'

// Balises de raisonnement, construites sans les écrire en dur (nettoyage des réponses des modèles qui « réfléchissent »)
const THINK_OPEN = ['<', 'think', '>'].join('')
const THINK_CLOSE = ['<', '/think', '>'].join('')

/** Fournisseur d'un modèle d'appel d'après son préfixe ('zai', 'groq', 'gemini' ou 'nvidia'). */
export function callProvider(model) {
  const m = String(model || '').trim()
  if (/^(zai|z\.ai|z-ai)\//i.test(m)) return 'zai'
  if (/^groq\//i.test(m)) return 'groq'
  if (/^gemini\//i.test(m)) return 'gemini'
  return 'nvidia'
}

/** Nom du modèle sans son préfixe de fournisseur. */
export function callModelId(model) {
  const m = String(model || '').trim()
  if (callProvider(m) === 'nvidia') return m
  return m.replace(/^[^/]+\//, '')
}

/** Filtre les balises de raisonnement même coupées entre deux morceaux de flux. */
class ThinkFilter {
  constructor() {
    this.buf = ''
    this.inThink = false
  }

  push(chunk) {
    this.buf += String(chunk ?? '')
    return this.#drain(false)
  }

  flush() {
    return this.#drain(true)
  }

  #drain(final) {
    let out = ''
    for (;;) {
      if (this.inThink) {
        const end = this.buf.indexOf(THINK_CLOSE)
        if (end === -1) {
          // garde un éventuel début de balise de fermeture coupé entre deux morceaux
          this.buf = final ? '' : this.buf.slice(Math.max(0, this.buf.length - (THINK_CLOSE.length - 1)))
          if (final) this.inThink = false
          break
        }
        this.buf = this.buf.slice(end + THINK_CLOSE.length)
        this.inThink = false
        continue
      }
      const start = this.buf.indexOf(THINK_OPEN)
      if (start !== -1) {
        out += this.buf.slice(0, start)
        this.buf = this.buf.slice(start + THINK_OPEN.length)
        this.inThink = true
        continue
      }
      // aucune balise complète : on émet tout sauf un début de balise ouvrante à la fin du tampon
      let cut = this.buf.length
      if (!final) {
        for (let k = Math.min(THINK_OPEN.length - 1, this.buf.length); k > 0; k--) {
          if (THINK_OPEN.startsWith(this.buf.slice(this.buf.length - k))) {
            cut = this.buf.length - k
            break
          }
        }
      }
      out += this.buf.slice(0, cut)
      this.buf = this.buf.slice(cut)
      if (final) this.buf = ''
      break
    }
    return out
  }
}

/** Contenu texte d'un message « delta » ou « message » (chaîne ou tableau de morceaux). */
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
  }
  return ''
}

/**
 * Lit un flux SSE (lignes « data: {...} ») et appelle onJson sur chaque objet JSON.
 * S'arrête sur « data: [DONE] ». Renvoie true si [DONE] a été reçu.
 */
async function readSse(body, onJson) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let done = false
  try {
    while (!done) {
      const { value, done: end } = await reader.read()
      if (end) break
      buf += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === '[DONE]') {
          done = true
          break
        }
        let json = null
        try {
          json = JSON.parse(payload)
        } catch {
          continue
        }
        onJson(json)
      }
    }
    if (!done && buf.trim().startsWith('data:')) {
      const payload = buf.trim().slice(5).trim()
      if (payload && payload !== '[DONE]') {
        try {
          onJson(JSON.parse(payload))
        } catch {}
      }
    }
  } finally {
    try {
      reader.cancel?.().catch?.(() => {})
    } catch {}
  }
  return done
}

/** Client compatible OpenAI (Z.ai, Groq…). Même interface que NvidiaClient : chat({ onDelta, signal, … }). */
export class OpenAiCompatClient {
  constructor({ name = 'IA', apiKey, keyName = 'API_KEY', baseUrl, extraBody = null, log = null, fetchImpl } = {}) {
    this.name = name
    this.apiKey = apiKey
    this.keyName = keyName
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '')
    this.extraBody = extraBody // (model, reasoning) => champs ajoutés au corps de la requête
    this.log = log
    this.fetch = fetchImpl || globalThis.fetch
  }

  get configured() {
    return !!this.apiKey
  }

  #httpMessage(status, detail) {
    if (status === 401 || status === 403) return `Clé ${this.name} invalide ou sans accès (${status}). Vérifie ${this.keyName}.`
    if (status === 404) return `Modèle introuvable sur ${this.name} (404).`
    if (status === 429) return `${this.name} : trop de requêtes ou quota atteint (429).`
    if (status >= 500) return `${this.name} est momentanément indisponible (${status}).`
    return `Requête refusée par ${this.name} (${status})${detail ? ` : ${detail}` : ''}`
  }

  async #send(path, { method = 'GET', body, timeoutMs = 20_000, accept = 'application/json', signal = null, retries = 2 } = {}) {
    if (!this.apiKey) {
      throw new AIError(`${this.keyName} manquante : ajoute ta clé gratuite ${this.name} dans les variables d'environnement.`, { kind: 'config' })
    }
    const attempts = Number.isFinite(Number(retries)) ? Math.max(1, Math.floor(Number(retries))) : 2
    const aborted = () => !!signal?.aborted
    const cancel = () => new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
    let lastErr
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (aborted()) throw cancel()
      let res
      try {
        const timeout = AbortSignal.timeout(timeoutMs)
        res = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: accept,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
      } catch (err) {
        if (aborted()) throw cancel()
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new AIError(`${this.name} met trop de temps à répondre (délai dépassé).`, { kind: 'timeout' })
        }
        lastErr = new AIError(`Erreur réseau vers ${this.name} : ${err?.message || err}`, { kind: 'network' })
        if (attempt < attempts - 1) {
          await sleep(600 * (attempt + 1))
          if (aborted()) throw cancel()
          continue
        }
        throw lastErr
      }
      if (res.ok) return res
      const raw = await res.text().catch(() => '')
      let detail = raw
      try {
        const j = JSON.parse(raw)
        detail = j.error?.message || j.message || j.detail || raw
        if (j.error?.code) detail = `${j.error.code} ${detail}`
      } catch {}
      detail = (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)
      lastErr = new AIError(this.#httpMessage(res.status, detail), { status: res.status })
      if ((res.status === 429 || res.status >= 500) && attempt < attempts - 1) {
        if (aborted()) throw cancel()
        const retryAfter = Number(res.headers?.get?.('retry-after'))
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 700 * (attempt + 1)
        await sleep(waitMs)
        if (aborted()) throw cancel()
        continue
      }
      throw lastErr
    }
    throw lastErr
  }

  /** Réponse (flux ou complète) au format commun : { text, model, usage, finishReason }. */
  async chat({ model, messages, temperature = 0.8, maxTokens = 160, reasoning = false, signal = null, onDelta = null, retries = 2, timeoutMs = 20_000 } = {}) {
    const id = callModelId(model)
    const streaming = typeof onDelta === 'function'
    const body = {
      model: id,
      messages,
      temperature: Math.max(0, Math.min(1, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.8)),
      max_tokens: Math.max(16, Math.floor(Number(maxTokens) || 160)),
      stream: streaming,
      ...(this.extraBody ? this.extraBody(id, reasoning) : {}),
    }
    const res = await this.#send('/chat/completions', {
      method: 'POST',
      body,
      timeoutMs,
      accept: streaming ? 'text/event-stream' : 'application/json',
      signal,
      retries,
    })

    if (streaming && res.headers?.get?.('content-type')?.includes('text/event-stream')) {
      const filter = new ThinkFilter()
      let text = ''
      let last = null
      const emit = (chunk) => {
        const visible = filter.push(chunk)
        if (visible) {
          text += visible
          try {
            onDelta(visible)
          } catch {}
        }
      }
      try {
        await readSse(res.body, (j) => {
          last = j
          const choice = j.choices?.[0]
          const piece = textOf(choice?.delta?.content ?? choice?.message?.content)
          if (piece) emit(piece)
        })
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
        throw new AIError(`Flux ${this.name} interrompu : ${err?.message || err}`, { kind: 'network' })
      }
      const tail = filter.flush()
      if (tail) {
        text += tail
        try {
          onDelta(tail)
        } catch {}
      }
      const choice = last?.choices?.[0]
      const finish = choice?.finish_reason || null
      const clean = cleanOutput(text)
      if (!clean) throw new AIError(`Le modèle a renvoyé une réponse vide (${this.name}).`, { kind: 'empty' })
      return { text: clean, model: last?.model || id, usage: last?.usage || null, finishReason: finish }
    }

    // Réponse complète (non streamée, ou flux ignoré par le serveur)
    let data
    try {
      data = await res.json()
    } catch {
      if (signal?.aborted) throw new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
      throw new AIError(`Réponse illisible de ${this.name}.`, { kind: 'api' })
    }
    if (data?.error) {
      throw new AIError(`${this.name} : ${String(data.error.message || data.error.code || 'erreur').slice(0, 300)}`, {
        status: Number(data.error.code) || undefined,
      })
    }
    const choice = data?.choices?.[0]
    const raw = cleanOutput(textOf(choice?.message?.content ?? choice?.delta?.content))
    if (!raw) throw new AIError(`Le modèle a renvoyé une réponse vide (${this.name}).`, { kind: 'empty' })
    if (streaming) {
      try {
        onDelta(raw)
      } catch {}
    }
    return { text: raw, model: data?.model || id, usage: data?.usage || null, finishReason: choice?.finish_reason || null }
  }
}

/**
 * Réglage de la « réflexion » Gemini : coupée au minimum, car au téléphone chaque jeton de
 * raisonnement s'ajoute au silence avant la première phrase (et mange le quota de sortie).
 * Gemini 3.5 Flash-Lite refuse « thinkingBudget: 0 » (400) : « minimal » est son niveau le plus bas.
 */
export function geminiThinking(model) {
  const id = String(model || '').toLowerCase()
  if (/flash-lite/.test(id)) return { thinkingLevel: 'minimal' }
  if (/gemini-[3-9]/.test(id)) return { thinkingBudget: 0 }
  return null
}

/** Client Google Gemini (API generateContent, flux SSE avec ?alt=sse). */
export class GeminiClient {
  constructor({ apiKey, keyName = 'GEMINI_API_KEY', baseUrl = GEMINI_DEFAULT_URL, log = null, fetchImpl } = {}) {
    this.name = 'Gemini'
    this.apiKey = apiKey
    this.keyName = keyName
    this.baseUrl = String(baseUrl || GEMINI_DEFAULT_URL).replace(/\/+$/, '')
    this.log = log
    this.fetch = fetchImpl || globalThis.fetch
  }

  get configured() {
    return !!this.apiKey
  }

  #httpMessage(status, detail) {
    if (status === 400 && /api key|api_key/i.test(detail)) return `Clé Gemini invalide. Vérifie ${this.keyName}.`
    if (status === 401 || status === 403) return `Clé Gemini invalide ou sans accès (${status}). Vérifie ${this.keyName}.`
    if (status === 404) return 'Modèle introuvable sur Gemini (404).'
    if (status === 429) return 'Gemini : trop de requêtes ou quota atteint (429).'
    if (status >= 500) return `Gemini est momentanément indisponible (${status}).`
    return `Requête refusée par Gemini (${status})${detail ? ` : ${detail}` : ''}`
  }

  #convert(messages = []) {
    const system = []
    const contents = []
    for (const m of messages) {
      const text = textOf(m?.content)
      if (!text) continue
      if (m.role === 'system') {
        system.push(text)
        continue
      }
      const role = m.role === 'assistant' ? 'model' : 'user'
      const last = contents[contents.length - 1]
      if (last && last.role === role) last.parts[0].text += `\n${text}`
      else contents.push({ role, parts: [{ text }] })
    }
    if (!contents.length) contents.push({ role: 'user', parts: [{ text: '…' }] })
    return {
      contents,
      systemInstruction: system.length ? { parts: [{ text: system.join('\n\n') }] } : undefined,
    }
  }

  async chat({ model, messages, temperature = 0.8, maxTokens = 160, signal = null, onDelta = null, retries = 2, timeoutMs = 20_000 } = {}) {
    if (!this.apiKey) {
      throw new AIError("GEMINI_API_KEY manquante : ajoute ta clé gratuite Gemini dans les variables d'environnement.", { kind: 'config' })
    }
    const id = callModelId(model)
    const streaming = typeof onDelta === 'function'
    const { contents, systemInstruction } = this.#convert(messages)
    const thinking = geminiThinking(id)
    const body = {
      contents,
      ...(systemInstruction ? { systemInstruction } : {}),
      generationConfig: {
        temperature: Math.max(0, Math.min(2, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.8)),
        maxOutputTokens: Math.max(16, Math.floor(Number(maxTokens) || 160)),
        ...(thinking ? { thinkingConfig: thinking } : {}),
      },
    }
    const path = `/models/${encodeURIComponent(id)}:${streaming ? 'streamGenerateContent?alt=sse' : 'generateContent'}`

    const attempts = Number.isFinite(Number(retries)) ? Math.max(1, Math.floor(Number(retries))) : 2
    const aborted = () => !!signal?.aborted
    const cancel = () => new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
    let res = null
    let lastErr
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (aborted()) throw cancel()
      try {
        const timeout = AbortSignal.timeout(timeoutMs)
        res = await this.fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'x-goog-api-key': this.apiKey,
            'Content-Type': 'application/json',
            Accept: streaming ? 'text/event-stream' : 'application/json',
          },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
      } catch (err) {
        if (aborted()) throw cancel()
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new AIError('Gemini met trop de temps à répondre (délai dépassé).', { kind: 'timeout' })
        }
        lastErr = new AIError(`Erreur réseau vers Gemini : ${err?.message || err}`, { kind: 'network' })
        if (attempt < attempts - 1) {
          await sleep(600 * (attempt + 1))
          if (aborted()) throw cancel()
          continue
        }
        throw lastErr
      }
      if (res.ok) break
      const raw = await res.text().catch(() => '')
      let detail = raw
      let status = res.status
      try {
        const j = JSON.parse(raw)
        detail = j.error?.message || j.message || raw
        status = Number(j.error?.code) || res.status
      } catch {}
      detail = (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)
      lastErr = new AIError(this.#httpMessage(res.status, detail), { status })
      if ((res.status === 429 || res.status >= 500) && attempt < attempts - 1) {
        if (aborted()) throw cancel()
        const retryAfter = Number(res.headers?.get?.('retry-after'))
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 700 * (attempt + 1)
        await sleep(waitMs)
        if (aborted()) throw cancel()
        res = null
        continue
      }
      throw lastErr
    }
    if (!res) throw lastErr

    const partsText = (json) => {
      const parts = json?.candidates?.[0]?.content?.parts || []
      return parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('')
    }
    const usageOf = (json) => {
      const u = json?.usageMetadata
      if (!u) return null
      return {
        prompt_tokens: u.promptTokenCount,
        completion_tokens: u.candidatesTokenCount,
        total_tokens: u.totalTokenCount,
      }
    }

    if (streaming && res.headers?.get?.('content-type')?.includes('text/event-stream')) {
      let text = ''
      let last = null
      let streamErr = null
      try {
        await readSse(res.body, (j) => {
          if (j?.error) {
            streamErr = new AIError(`Gemini : ${String(j.error.message || j.error.status || 'erreur').slice(0, 300)}`, {
              status: Number(j.error.code) || undefined,
            })
            return
          }
          last = j
          const piece = partsText(j)
          if (piece) {
            text += piece
            try {
              onDelta(piece)
            } catch {}
          }
        })
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
        throw new AIError(`Flux Gemini interrompu : ${err?.message || err}`, { kind: 'network' })
      }
      if (streamErr) throw streamErr
      const clean = cleanOutput(text)
      if (!clean) throw new AIError('Le modèle a renvoyé une réponse vide (Gemini).', { kind: 'empty' })
      return {
        text: clean,
        model: last?.modelVersion || id,
        usage: usageOf(last),
        finishReason: last?.candidates?.[0]?.finishReason || null,
      }
    }

    let data
    try {
      data = await res.json()
    } catch {
      if (signal?.aborted) throw new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
      throw new AIError('Réponse illisible de Gemini.', { kind: 'api' })
    }
    if (data?.error) {
      throw new AIError(`Gemini : ${String(data.error.message || data.error.status || 'erreur').slice(0, 300)}`, {
        status: Number(data.error.code) || undefined,
      })
    }
    const raw = cleanOutput(partsText(data))
    if (!raw) throw new AIError('Le modèle a renvoyé une réponse vide (Gemini).', { kind: 'empty' })
    if (streaming) {
      try {
        onDelta(raw)
      } catch {}
    }
    return {
      text: raw,
      model: data?.modelVersion || id,
      usage: usageOf(data),
      finishReason: data?.candidates?.[0]?.finishReason || null,
    }
  }
}

/**
 * Routeur utilisé par CallDialog : envoie chaque modèle au bon fournisseur selon son préfixe.
 * - « zai/… » → Z.ai (GLM Flash, gratuit)
 * - « groq/… » → Groq (gratuit)
 * - « gemini/… » → Google Gemini (gratuit)
 * - autre → NVIDIA (client du chat, comportement d'avant)
 */
export class CallAiClient {
  constructor({ nvidia = null, zai = null, groq = null, gemini = null, log = null } = {}) {
    this.log = log
    this.nvidia = nvidia
    this.providers = {
      zai: zai || new OpenAiCompatClient({ name: 'Z.ai', apiKey: '', keyName: 'ZAI_API_KEY', baseUrl: ZAI_DEFAULT_URL, log }),
      groq: groq || new OpenAiCompatClient({ name: 'Groq', apiKey: '', keyName: 'GROQ_API_KEY', baseUrl: GROQ_DEFAULT_URL, log }),
      gemini: gemini || new GeminiClient({ apiKey: '', log }),
    }
  }

  get configured() {
    return !!(this.nvidia?.configured || Object.values(this.providers).some((c) => c?.configured))
  }

  /** Indique si un modèle donné peut être appelé (clé du fournisseur présente). */
  can(model) {
    const p = callProvider(model)
    if (p === 'nvidia') return !!this.nvidia?.configured
    return !!this.providers[p]?.configured
  }

  chat(opts = {}) {
    const provider = callProvider(opts.model)
    if (provider === 'nvidia') {
      if (!this.nvidia) return Promise.reject(new AIError('Client NVIDIA indisponible.', { kind: 'config' }))
      return this.nvidia.chat(opts)
    }
    const client = this.providers[provider]
    return client.chat({ ...opts, model: callModelId(opts.model) })
  }
}

/** Modèles d'appel gratuits (préfixe = service) et anciens modèles rapides NVIDIA (repli si aucune clé gratuite). */
export const FREE_CALL_MODELS = ['zai/glm-4.7-flash', 'gemini/gemini-3.5-flash-lite', 'groq/openai/gpt-oss-20b']
export const NVIDIA_FAST_MODELS = ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning']

/**
 * Ordre d'essai des modèles pendant un appel : modèle choisi (.modelappel), puis secours rapide gratuit
 * (Gemini Flash-Lite par défaut), puis les autres services gratuits dont la clé est présente, puis NVIDIA.
 * -> { altModel, extraModels } (transmis à CallDialog)
 */
export function callModelChain({ client = null, primary = '', backup = '' } = {}) {
  const can = (m) => (typeof client?.can === 'function' ? client.can(m) : true)
  const free = FREE_CALL_MODELS.filter((m) => m !== primary && can(m))
  const altModel = backup && backup !== primary && can(backup) ? backup : free.shift() || ''
  const extraModels = [...free, ...NVIDIA_FAST_MODELS].filter((m) => m !== primary && m !== altModel)
  return { altModel, extraModels }
}

/** Construit les clients des fournisseurs d'appels à partir de la config (clés facultatives). */
export function createCallAiClient({ config, nvidia = null, log = null, fetchImpl } = {}) {
  const v = config?.voice || {}
  const zai = new OpenAiCompatClient({
    name: 'Z.ai',
    apiKey: v.zaiApiKey || '',
    keyName: 'ZAI_API_KEY',
    baseUrl: v.zaiBaseUrl || ZAI_DEFAULT_URL,
    extraBody: (model, reasoning) => (/glm-4\.[5-9]|glm-5/i.test(model) ? { thinking: { type: reasoning ? 'enabled' : 'disabled' } } : {}),
    log,
    fetchImpl,
  })
  const groq = new OpenAiCompatClient({
    name: 'Groq',
    apiKey: v.groqApiKey || '',
    keyName: 'GROQ_API_KEY',
    baseUrl: v.groqBaseUrl || GROQ_DEFAULT_URL,
    // GPT-OSS « réfléchit » par défaut : au téléphone, on garde le minimum pour parler vite
    extraBody: (model) => (/gpt-oss/i.test(model) ? { reasoning_effort: 'low' } : {}),
    log,
    fetchImpl,
  })
  const gemini = new GeminiClient({
    apiKey: v.geminiApiKey || '',
    keyName: 'GEMINI_API_KEY',
    baseUrl: v.geminiBaseUrl || GEMINI_DEFAULT_URL,
    log,
    fetchImpl,
  })
  return new CallAiClient({ nvidia, zai, groq, gemini, log })
}
