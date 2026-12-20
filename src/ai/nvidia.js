/**
 * Client minimal pour l'API NVIDIA (compatible OpenAI) : https://integrate.api.nvidia.com/v1
 * Clé gratuite sur https://build.nvidia.com
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class AIError extends Error {
  constructor(message, { status, kind = 'api' } = {}) {
    super(message)
    this.name = 'AIError'
    this.status = status
    this.kind = kind
  }
}

// Modèles qui ne servent pas à discuter (embeddings, vision seule, audio, biologie...)
const NON_CHAT =
  /(embed|rerank|retriev|nv-?clip|reward|guard|safety|parakeet|canary|whisper|riva|asr|tts|fastpitch|ocr|paddle|deplot|kosmos|fuyu|neva|vila|cosmos|grounding|bge-|e5-|audio2face|dinov|changenet|sdxl|stable-diffusion|flux|esm2|alphafold|diffdock|molmim|genmol|vista-3d|maisi|usdcode|usdsearch|eyecontact|studiovoice|bevformer|sparsedrive)/i

function httpMessage(status, detail) {
  if (status === 401 || status === 403) return `Clé NVIDIA invalide ou sans accès à ce modèle (${status}). Vérifie NVIDIA_API_KEY.`
  if (status === 404) return 'Modèle introuvable (404). Choisis-en un autre avec .models'
  if (status === 429) return 'Trop de requêtes ou quota NVIDIA atteint (429). Réessaie dans un moment.'
  if (status >= 500) return `Le service NVIDIA est indisponible (${status}). Réessaie plus tard.`
  return `Requête refusée par NVIDIA (${status})${detail ? ` : ${detail}` : ''}`
}

/** Retire le "raisonnement" que certains modèles renvoient entre <think>...</think>. */
export function cleanOutput(text) {
  let t = String(text ?? '')
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '')
  if (/<\/think>/i.test(t)) t = t.replace(/^[\s\S]*<\/think>/i, '')
  t = t.replace(/<\/?think>/gi, '')
  return t.trim()
}

export class NvidiaClient {
  constructor({ apiKey, baseUrl = 'https://integrate.api.nvidia.com/v1', log, fetchImpl } = {}) {
    this.apiKey = apiKey
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.log = log
    this.fetch = fetchImpl || globalThis.fetch
    this.modelsCache = null
  }

  get configured() {
    return !!this.apiKey
  }

  /**
   * Envoie la requête (avec nouvelles tentatives) et renvoie la Response HTTP réussie.
   * signal : annule aussi la requête (ex : un autre modèle a répondu plus vite pendant un appel).
   * retries : nombre total de tentatives (3 par défaut ; 1 = aucune nouvelle tentative, pour les appels).
   */
  async #send(path, { method = 'GET', body, timeoutMs = 90_000, accept = 'application/json', signal = null, retries = 3 } = {}) {
    if (!this.apiKey) {
      throw new AIError("NVIDIA_API_KEY manquante : ajoute ta clé (nvapi-...) dans les variables d'environnement.", { kind: 'config' })
    }
    const attempts = Number.isFinite(Number(retries)) ? Math.max(1, Math.floor(Number(retries))) : 3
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
          throw new AIError('Le modèle met trop de temps à répondre (délai dépassé). Essaie un modèle plus rapide.', { kind: 'timeout' })
        }
        lastErr = new AIError(`Erreur réseau vers NVIDIA : ${err?.message || err}`, { kind: 'network' })
        if (attempt < attempts - 1) {
          await sleep(1500 * (attempt + 1))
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
        detail = j.detail || j.error?.message || j.message || j.title || raw
      } catch {}
      detail = (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)
      lastErr = new AIError(httpMessage(res.status, detail), { status: res.status })
      if ((res.status === 429 || res.status >= 500) && attempt < attempts - 1) {
        if (aborted()) throw cancel()
        const retryAfter = Number(res.headers?.get?.('retry-after'))
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : 2000 * (attempt + 1))
        if (aborted()) throw cancel()
        continue
      }
      throw lastErr
    }
    throw lastErr
  }

  async #request(path, opts = {}) {
    const res = await this.#send(path, opts)
    return res.json()
  }

  /**
   * Réponse en flux (SSE) : appelle onThinking(raisonnement_jusqu'ici) à chaque morceau de raisonnement.
   * Le raisonnement arrive soit dans delta.reasoning_content / delta.reasoning, soit entre <think>…</think> dans le contenu.
   * -> même forme qu'une réponse non diffusée : { choices: [{ message: { content }, finish_reason }], model, usage }
   */
  async #stream(path, { body, timeoutMs, onThinking, onDelta, signal = null, retries = undefined }) {
    const res = await this.#send(path, { method: 'POST', body, timeoutMs, accept: 'text/event-stream', signal, retries })
    if (!res.body?.getReader) return res.json() // pas de flux (ex : faux client de test) : réponse classique
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let reasoning = ''
    let finish = null
    let usage = null
    let model = null
    let lastSent = ''
    let sentVisible = 0
    // retire les blocs de raisonnement éventuels du texte visible
    const stripThink = (s) => s.replace(/\x3c(think|thinking)>[\s\S]*?(?:\x3c\/(think|thinking)>|$)/gi, '')
    const notify = () => {
      let thinking = reasoning
      if (!thinking) {
        const open = content.lastIndexOf('<think>')
        if (open !== -1 && content.indexOf('</think>', open) === -1) thinking = content.slice(open + 7)
      }
      if (thinking && thinking !== lastSent) {
        lastSent = thinking
        try {
          onThinking?.(thinking)
        } catch {}
      }
      if (typeof onDelta === 'function') {
        const visible = stripThink(content)
        if (visible.length > sentVisible) {
          const piece = visible.slice(sentVisible)
          sentVisible = visible.length
          try {
            onDelta(piece)
          } catch {}
        }
      }
    }
    const handle = (line) => {
      const l = line.trim()
      if (!l.startsWith('data:')) return false
      const payload = l.slice(5).trim()
      if (payload === '[DONE]') return true
      let json
      try {
        json = JSON.parse(payload)
      } catch {
        return false
      }
      model = json.model || model
      usage = json.usage || usage
      const choice = json.choices?.[0]
      if (!choice) return false
      const delta = choice.delta || {}
      const r = delta.reasoning_content ?? delta.reasoning
      if (typeof r === 'string' && r) reasoning += r
      if (typeof delta.content === 'string') content += delta.content
      else if (Array.isArray(delta.content)) content += delta.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
      if (choice.finish_reason) finish = choice.finish_reason
      notify()
      return false
    }
    try {
      let done = false
      while (!done) {
        const { value, done: end } = await reader.read()
        if (end) break
        buffer += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (handle(line)) {
            done = true
            break
          }
        }
      }
      if (buffer.trim()) handle(buffer)
    } catch (err) {
      try {
        await reader.cancel()
      } catch {}
      if (signal?.aborted) throw new AIError('Requête annulée.', { kind: 'aborted', status: 0 })
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new AIError('Le modèle met trop de temps à répondre (délai dépassé). Essaie un modèle plus rapide.', { kind: 'timeout' })
      }
      throw new AIError(`Flux interrompu : ${err?.message || err}`, { kind: 'network' })
    }
    return { model, usage, choices: [{ message: { content }, finish_reason: finish }] }
  }

  /**
   * maxTokens <= 0 ou null : illimité (le modèle s'arrête à sa propre limite).
   * onThinking(texte) : réponse en flux, appelée pendant que le modèle réfléchit (raisonnement en direct).
   * onDelta(morceau) : appelé à chaque morceau de texte visible (pour parler pendant que le modèle écrit).
   * extra : champs supplémentaires du corps de la requête (ex : mm_processor_kwargs pour l'audio / la vidéo).
   */
  async chat({
    model,
    messages,
    temperature = 0.7,
    maxTokens = 1024,
    reasoning = false,
    onThinking = null,
    onDelta = null,
    extra = null,
    stream = null,
    signal = null,
    retries = undefined,
    timeoutMs = null,
  }) {
    const unlimited = !(Number(maxTokens) > 0)
    const streaming = typeof onThinking === 'function' || typeof onDelta === 'function' || stream === true
    const body = { model, messages, temperature, top_p: 0.95, stream: streaming }
    if (!unlimited) body.max_tokens = Number(maxTokens)
    if (extra) Object.assign(body, extra)
    // Sans limite ou avec raisonnement, une réponse peut prendre plusieurs minutes
    const limitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : unlimited || streaming || reasoning ? 300_000 : 90_000
    // Active/désactive le "mode réflexion" des modèles qui le proposent
    if (/nemotron|qwen3|deepseek-v3\.[1-9]|glm-4\.[5-9]/i.test(model)) {
      body.chat_template_kwargs = { enable_thinking: !!reasoning, thinking: !!reasoning }
    }
    const call = () =>
      streaming
        ? this.#stream('/chat/completions', { body, timeoutMs: limitMs, onThinking, onDelta, signal, retries })
        : this.#request('/chat/completions', { method: 'POST', body, timeoutMs: limitMs, signal, retries })
    let data
    try {
      data = await call()
    } catch (err) {
      if (!body.chat_template_kwargs || (err.status !== 400 && err.status !== 422) || signal?.aborted) throw err
      delete body.chat_template_kwargs // le modèle n'accepte pas l'option : on réessaie sans
      data = await call()
    }
    const choice = data?.choices?.[0]
    let content = choice?.message?.content
    if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
    const text = cleanOutput(content)
    if (!text) {
      const why =
        choice?.finish_reason === 'length'
          ? ' (limite de longueur atteinte : augmente-la avec .tokens, ou .tokens illimite, ou désactive le raisonnement)'
          : ''
      throw new AIError(`Le modèle a renvoyé une réponse vide${why}.`, { kind: 'empty' })
    }
    return { text, model: data.model || model, usage: data.usage || null, finishReason: choice?.finish_reason || null }
  }

  /** Liste des modèles de discussion disponibles (mise en cache 1 h). */
  async listModels({ force = false } = {}) {
    if (!force && this.modelsCache && Date.now() - this.modelsCache.at < 3_600_000) return this.modelsCache.ids
    const data = await this.#request('/models', { timeoutMs: 20_000 })
    const ids = [...new Set((data?.data || []).map((m) => m?.id).filter(Boolean))]
      .filter((id) => !NON_CHAT.test(id))
      .sort((a, b) => a.localeCompare(b))
    this.modelsCache = { at: Date.now(), ids }
    return ids
  }
}
