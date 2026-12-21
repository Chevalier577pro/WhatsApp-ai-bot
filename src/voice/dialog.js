/**
 * « Cerveau » de l'IA au téléphone : construit les consignes de l'appel et découpe ses réponses
 * en phrases pour que la voix commence à parler AVANT la fin de la génération (faible latence).
 * Si l'interlocuteur demande quelque chose de récent, le modèle peut chercher sur Internet
 * (<web>…</web>) : le bot cherche, redonne les résultats au modèle, puis lit sa réponse.
 */
import { buildSearchRule, formatSearchResults, scanSearchIntent, stripSearchTags, webSearch } from '../ai/websearch.js'

/**
 * Extrait les phrases complètes d'un texte en cours de génération.
 * -> { sentences: string[], rest: string }  (rest = morceau incomplet à garder pour la suite)
 */
export function takeSentences(input, { maxLen = 180 } = {}) {
  const text = String(input ?? '')
  const sentences = []
  let start = 0
  let i = 0
  const push = (raw) => {
    const s = raw.trim()
    if (s) sentences.push(s)
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n') {
      push(text.slice(start, i))
      start = i + 1
      i++
      continue
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      // regroupe les ponctuations successives (« !? », « ... »)
      let j = i + 1
      while (j < text.length && '.!?…'.includes(text[j])) j++
      let k = j
      while (k < text.length && /\s/.test(text[k]) && text[k] !== '\n') k++
      const atEnd = k >= text.length
      const next = text[k]
      const endsHere = atEnd || /[\p{Lu}\p{N}"«(]/u.test(next) || text[j] === '\n' || text[k] === '\n'
      // cas particuliers du point : décimales, abréviations courtes, initiales
      let dotOk = true
      if (ch === '.') {
        const before = text.slice(start, i)
        const lastWord = before.match(/([A-Za-zÀ-ÿ]+)$/)?.[1] || ''
        if (/\d$/.test(before) && j < text.length && /^\d/.test(text.slice(k))) dotOk = false // 3.14
        if (lastWord.length === 1 && /[A-ZÀ-Ý]/.test(lastWord)) dotOk = false // initiales
        if (/^(M|MM|Mme|Mr|Dr|Pr|St|Ste|ex|cf|av|env|p|pp|n|nb|etc)$/i.test(lastWord) && next && /[\p{Ll}]/u.test(next)) dotOk = false
        if (!atEnd && next && /[\p{Ll}]/u.test(next)) dotOk = false
      }
      if (endsHere && dotOk) {
        push(text.slice(start, j))
        start = k
        i = k
        continue
      }
      i = j
      continue
    }
    i++
  }
  let rest = text.slice(start)
  // Pas de ponctuation depuis trop longtemps : on coupe au dernier espace pour parler vite
  if (rest.length > maxLen) {
    let cut = rest.lastIndexOf(' ', maxLen)
    if (cut < maxLen * 0.5) cut = maxLen
    sentences.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut)
  }
  return { sentences: sentences.filter((s) => /[\p{L}\p{N}]/u.test(s)), rest }
}

export function callSystemPrompt({ settings, ownerName = '', peerName = '', direction = 'incoming', timeZone = 'Europe/Paris', language = 'fr', web = false }) {
  const botName = settings.get('botName') || 'Nova'
  const personality = settings.get('personality') || 'amical'
  const custom = settings.get('customPrompt') || ''
  const who = ownerName ? `Tu es l'assistant vocal de ${ownerName}.` : "Tu es l'assistant vocal du propriétaire de ce compte."
  const caller = peerName ? `Ton interlocuteur s'appelle ${peerName}.` : ''
  const dir =
    direction === 'outgoing'
      ? `La conversation a DÉJÀ commencé : tu as appelé ${peerName || 'cette personne'} et tu as dit « Allô, bonjour ! ». Ne répète plus « Allô » ni « bonjour » : réponds directement à ce qu'on te dit.`
      : `${peerName || "Ton interlocuteur"} t'appelle : c'est toi qui décroches et tu as déjà dit « Allô ? ». Ne répète plus « Allô » ni « bonjour » : réponds directement à ce qu'on te dit.`
  const lang = language && language !== 'auto' ? `Parle en priorité en ${language === 'fr' ? 'français' : language}.` : 'Parle dans la langue de ton interlocuteur (français par défaut).'
  let dateStr = ''
  try {
    dateStr = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'full', timeStyle: 'short', timeZone }).format(new Date())
  } catch {}
  return [
    `Tu es « ${botName} », une IA qui parle EN DIRECT au téléphone (appel vocal WhatsApp). ${who} ${caller}`,
    dir,
    `Tu es une vraie personne au téléphone : réponses COURTES (1 à 2 phrases, 25 mots maximum), spontanées, chaleureuses, personnalité : ${personality}.`,
    "IMPORTANT : ta réponse est lue à voix haute par une synthèse vocale. Donc jamais de listes, de titres, de liens, d'emojis, de markdown ni de parenthèses. Uniquement des phrases parlées naturelles.",
    `N'utilise aucun outil ni commande${web ? ' (sauf la balise de recherche Internet ci-dessous)' : ''}. Tu n'envoies pas de messages : tu parles seulement.`,
    web ? buildSearchRule({ voice: true }) : '',
    'Si tu ne comprends pas ou que la phrase est coupée, demande simplement de répéter.',
    lang,
    dateStr ? `Nous sommes le ${dateStr}.` : '',
    custom ? `Consignes supplémentaires : ${custom}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const MODEL_ERRORS = new Set([400, 403, 404, 410, 422])

/** Durée pendant laquelle un modèle saturé (429 : quota / trop de requêtes) n'est plus retenté. */
export const RATE_COOLDOWN_MS = 90_000

/** Modèle de secours rapide si le modèle d'appel (ex : Z.ai) est indisponible ou saturé : Gemini Flash-Lite gratuit. */
export const CALL_BACKUP_MODEL = 'gemini/gemini-3.5-flash-lite'

/** Erreur qui signifie « ce modèle ne marche pas / n'est pas accessible » (et non une panne réseau). */
export function isModelError(err) {
  return !!err && (MODEL_ERRORS.has(Number(err.status)) || err.kind === 'model' || err.kind === 'config')
}

export class CallDialog {
  constructor({ client, settings, ownerName = '', peerName = '', direction = 'incoming', timeZone = 'Europe/Paris', language = 'auto', model = '', fallbackModel = '', altModel = CALL_BACKUP_MODEL, extraModels = [], hedgeMs = 1200, callTimeoutMs = 20_000, web = null, search = null, searchTimeoutMs = 3500, log, maxHistory = 24 }) {
    this.client = client // CallAiClient (routeur Z.ai / Gemini / Groq / NVIDIA) ou NvidiaClient
    this.settings = settings
    this.webEnabled = web === null ? settings.get('web') !== false : !!web // recherche Internet (gratuite, côté bot)
    this.search = search || webSearch // remplaçable dans les tests
    this.searchTimeoutMs = searchTimeoutMs // au téléphone, on préfère répondre vite sans la recherche qu'attendre trop
    this.extraModels = Array.isArray(extraModels) ? extraModels.filter(Boolean) : [] // secours supplémentaires (ex : anciens modèles NVIDIA)
    this.ownerName = ownerName
    this.peerName = peerName
    this.direction = direction
    this.timeZone = timeZone
    this.language = language
    this.modelOverride = model
    this.fallbackModelOverride = fallbackModel
    this.altModelOverride = altModel
    this.modelBroken = false // au moins le modèle rapide a été refusé pendant cet appel
    this.brokenModels = new Set() // modèles en erreur (403 / 404 / 400…) : plus réessayés pendant l'appel
    this.cooling = new Map() // modèle saturé (429) -> instant (ms) jusqu'auquel on l'ignore
    this.rateHits = new Map() // modèle -> nombre de 429 pendant cet appel (pour espacer de plus en plus)
    this.hedgeMs = hedgeMs // délai avant de lancer le modèle principal en parallèle
    this.callTimeoutMs = callTimeoutMs
    this.log = log
    this.maxHistory = maxHistory
    this.history = [] // { role: 'user' | 'assistant', content }
    this.system = callSystemPrompt({ settings, ownerName, peerName, direction, timeZone, language, web: this.webEnabled })
  }

  get model() {
    return this.modelOverride || this.settings.get('model')
  }

  get fallbackModel() {
    return this.fallbackModelOverride || this.settings.get('model')
  }

  get altModel() {
    return this.altModelOverride || ''
  }

  /** Ajoute une phrase dite par l'IA (ex : message d'accueil) dans l'historique. */
  noteAssistant(text) {
    if (!text) return
    this.history.push({ role: 'assistant', content: String(text) })
    this.#trim()
  }

  /** Ajoute ce que l'interlocuteur a dit sans générer de réponse. */
  noteUser(text) {
    if (!text) return
    this.history.push({ role: 'user', content: String(text) })
    this.#trim()
  }

  #trim() {
    while (this.history.length > this.maxHistory) this.history.shift()
    // commence toujours par un tour « user » (certains modèles l'exigent)
    while (this.history.length && this.history[0].role !== 'user') this.history.shift()
  }

  /**
   * Extrait la première phrase au plus vite : en plus des ponctuations fortes, on coupe à la
   * première virgule dès qu'elle suit quelques mots (« Bonjour, … », « Oui, … ») pour que la voix
   * commence à parler sans attendre la fin de la phrase. Le reste du texte continue normalement.
   */
  #takeFirst(buffer) {
    const m = buffer.match(/^([^,;:]{2,60}),\s+/)
    if (m) {
      const before = m[1].trim()
      const next = buffer.charAt(m[0].length)
      if (!/\d$/.test(before) && !/\d/.test(next) && /\p{L}/u.test(before) && before.split(/\s+/).length <= 8) {
        return { sentences: [`${before},`], rest: buffer.slice(m[0].length) }
      }
    }
    return null
  }

  /**
   * Génère une réponse en flux et envoie chaque phrase complète à onSentence.
   * Latence : le modèle rapide part tout de suite ; si aucun mot n'arrive (ou s'il est refusé),
   * le modèle principal est lancé en parallèle et le premier qui parle gagne (l'autre est annulé).
   */
  async #stream(messages, onSentence, signal = null) {
    const startedAt = performance.now()
    let buffer = ''
    let spoken = ''
    let searchQuery = ''
    let sentenceIndex = 0
    let emitted = 0
    const say = (s) => {
      spoken += (spoken ? ' ' : '') + s
      try {
        onSentence?.(s, sentenceIndex++)
      } catch {}
    }
    const flush = (final = false) => {
      // Recherche Internet (<web>…</web>) : rien n'est lu à voix haute tant que la balise est ouverte
      if (!this.webEnabled) buffer = stripSearchTags(buffer)
      else {
        const intent = scanSearchIntent(buffer)
        if (intent.state === 'query') {
          searchQuery = intent.query
          buffer = ''
          return
        }
        if (intent.state === 'wait') {
          if (!final) return
          // balise jamais fermée : on garde seulement le texte éventuel avant la balise
          const open = buffer.match(/<\s*(?:web|cherche|recherche|search)\s*>/i)
          buffer = stripSearchTags(open ? buffer.slice(0, open.index) : '')
          if (!buffer) return
        }
      }
      if (!final && emitted === 0) {
        const first = this.#takeFirst(buffer)
        if (first) {
          buffer = first.rest
          for (const s of first.sentences) say(s)
          emitted++
        }
      }
      const { sentences, rest } = takeSentences(buffer, emitted === 0 ? { maxLen: 90 } : {})
      buffer = rest
      for (const s of sentences) say(s)
      emitted += sentences.length
      if (final && buffer.trim()) {
        const tail = buffer.trim()
        buffer = ''
        if (/[\p{L}\p{N}]/u.test(tail)) say(tail)
      }
    }

    // Ordre : modèle rapide des appels (ex : Z.ai GLM Flash), secours rapide gratuit (ex : Gemini Flash-Lite),
    // autres secours (anciens modèles rapides NVIDIA), puis modèle principal du chat.
    // Un modèle qui a répondu « inaccessible » (403, 404…) n'est plus retenté pendant le reste de l'appel ;
    // un modèle saturé (429) est mis de côté un moment (de plus en plus longtemps) pour ne pas perdre une seconde à chaque tour.
    const allModels = [...new Set([this.model, this.altModel, ...this.extraModels, this.fallbackModel].filter(Boolean))]
    const now = Date.now()
    let models = allModels.filter((m) => !this.brokenModels.has(m) && (this.cooling.get(m) || 0) <= now)
    if (!models.length) {
      this.brokenModels.clear()
      this.cooling.clear()
      models = allModels
    }
    const attempts = new Map() // id -> { id, model, role, ctl, done }
    let winnerId = null
    let finished = false
    let hedgeTimer = null
    let nextModelIndex = 0
    let settle = null
    const done = new Promise((resolve, reject) => {
      settle = { resolve, reject }
    })

    const end = (fn, value) => {
      if (finished) return
      finished = true
      if (hedgeTimer) clearTimeout(hedgeTimer)
      for (const a of attempts.values()) {
        if (!a.ctl.signal.aborted) a.ctl.abort()
      }
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => end(settle.reject, Object.assign(new Error('Requête annulée.'), { kind: 'aborted' }))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.('abort', onAbort, { once: true })

    const pickWinner = (id, a) => {
      winnerId = id
      if (hedgeTimer) clearTimeout(hedgeTimer)
      for (const other of attempts.values()) {
        if (other.id !== id && !other.ctl.signal.aborted) other.ctl.abort()
      }
      this.log?.info?.(
        { model: a.model, ms: Math.round(performance.now() - startedAt), role: a.role },
        'Appel : premier mot du modèle',
      )
    }

    // Lance le modèle suivant disponible (immédiatement après une erreur, ou après hedgeMs si le précédent se tait).
    const launchNext = (why) => {
      while (nextModelIndex < models.length) {
        const model = models[nextModelIndex]
        const index = nextModelIndex++
        if ([...attempts.values()].some((a) => a.model === model)) continue
        if (why === 'hedge') {
          this.log?.info?.({ model, ms: this.hedgeMs }, 'Appel : autre modèle lancé en parallèle (le précédent tarde)')
        }
        runAttempt(model, index === 0 ? 'fast' : `fallback${index}`, why)
        return true
      }
      return false
    }

    const armHedge = () => {
      if (finished || winnerId || nextModelIndex >= models.length) return
      if (hedgeTimer) clearTimeout(hedgeTimer)
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null
        if (finished || winnerId) return
        if (launchNext('hedge')) armHedge()
      }, Math.max(10, this.hedgeMs || 1200))
      hedgeTimer.unref?.()
    }

    const runAttempt = (model, role) => {
      const id = `${role}:${model}`
      const ctl = new AbortController()
      const a = { id, model, role, ctl, done: false }
      attempts.set(id, a)
      Promise.resolve()
        .then(() =>
          this.client.chat({
            model,
            messages,
            temperature: 0.8,
            maxTokens: 160,
            reasoning: false,
            signal: ctl.signal,
            retries: 1,
            timeoutMs: this.callTimeoutMs,
            onDelta: (piece) => {
              if (finished || (winnerId && winnerId !== id)) return
              if (!winnerId) pickWinner(id, a)
              buffer += piece
              flush(false)
            },
          }),
        )
        .then((res) => {
          a.done = true
          if (finished || (winnerId && winnerId !== id)) return
          if (!winnerId) {
            pickWinner(id, a)
            // réponse non streamée (ex : faux client de test) : on découpe maintenant
            buffer = String(res?.text || '')
            flush(true)
          }
          end(settle.resolve, res)
        })
        .catch((err) => {
          a.done = true
          if (finished) return
          if (signal?.aborted) return end(settle.reject, err)
          if (winnerId === id) return end(settle.reject, err)
          if (winnerId) return // un autre modèle a gagné : erreur de l'annulé, sans importance
          if (Number(err?.status) === 429) {
            // Service saturé (quota gratuit atteint ou trop de requêtes) : on l'écarte au lieu de
            // retenter à chaque tour et de faire attendre l'interlocuteur.
            const hits = (this.rateHits.get(model) || 0) + 1
            this.rateHits.set(model, hits)
            const cooldownMs = Math.min(10 * 60_000, RATE_COOLDOWN_MS * 2 ** (hits - 1))
            this.cooling.set(model, Date.now() + cooldownMs)
            if (role === 'fast') this.modelBroken = true
            this.log?.warn?.({ model, cooldownMs, err: err?.message }, 'Modèle d’appel saturé (429) : écarté pour un moment')
          } else if (isModelError(err)) {
            this.brokenModels.add(model)
            if (role === 'fast') this.modelBroken = true
            this.log?.warn?.({ model, err: err?.message }, 'Modèle d’appel indisponible : bascule sur un autre modèle')
          } else {
            this.log?.warn?.({ model, err: err?.message }, 'Modèle d’appel en erreur : bascule sur un autre modèle')
          }
          if (launchNext('error')) {
            armHedge()
            return
          }
          if ([...attempts.values()].some((x) => !x.done)) return // un autre modèle est encore en cours
          end(settle.reject, err)
        })
    }

    if (!finished) {
      launchNext('start')
      armHedge()
    }

    const res = await done
    const full = String(res?.text || spoken).trim()
    if (finished && !spoken && !buffer && signal?.aborted) return ''
    if (!full) return ''
    if (!spoken) {
      buffer = full
      flush(true)
    } else {
      flush(true)
    }
    return { full, spoken: searchQuery ? spoken : spoken || full, searchQuery }
  }

  /**
   * Commence l'appel : salutation immédiate (aucun appel au modèle, donc zéro latence au décroché).
   * Le reste de la conversation est généré par le modèle rapide.
   */
  async greet({ onSentence } = {}) {
    const line = this.direction === 'outgoing' ? 'Allô, bonjour !' : 'Allô ?'
    this.greeting = line
    try {
      onSentence?.(line, 0)
    } catch {}
    this.history.push({ role: 'assistant', content: line })
    return line
  }

  /** Recherche Internet demandée pendant l'appel : bornée dans le temps pour ne pas faire attendre trop longtemps. */
  async #searchForCall(query, signal) {
    const ctl = new AbortController()
    const onAbort = () => ctl.abort()
    if (signal) {
      if (signal.aborted) ctl.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let timer = null
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          ctl.abort()
          resolve({ error: 'délai dépassé' })
        }, this.searchTimeoutMs)
      })
      const found = await Promise.race([
        Promise.resolve().then(() =>
          this.search(query, { limit: 4, pages: 1, timeoutMs: 2500, deadlineMs: this.searchTimeoutMs, signal: ctl.signal, log: this.log }),
        ),
        timeout,
      ])
      return found?.results?.length ? found : { error: found?.error || 'aucun résultat' }
    } catch (err) {
      return { error: err?.message || String(err) }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  /**
   * Répond à `text` (ce que l'interlocuteur vient de dire).
   * onSentence(phrase, index) est appelé dès qu'une phrase est complète → à envoyer à la voix.
   * signal : annule la génération (barge-in : l'interlocuteur reprend la parole).
   * Retourne le texte complet de la réponse (ou '').
   */
  async respond(text, { onSentence, signal, search = null } = {}) {
    const userText = String(text ?? '').trim()
    if (!userText || signal?.aborted) return ''
    this.history.push({ role: 'user', content: userText })
    try {
      // Jusqu'à 1 recherche Internet + la réponse finale (2 passages chez le modèle au maximum)
      const maxRounds = this.webEnabled ? 1 : 0
      let extra = []
      // Recherche demandée à voix haute (« cherche sur Internet… ») : on cherche tout de suite, même si la recherche auto est coupée
      if (search) {
        const found = await this.#searchForCall(search, signal)
        if (signal?.aborted) return ''
        const content = found?.results?.length
          ? `${formatSearchResults(found, { links: false, maxChars: 1800 })}\n\n[Recherche Internet terminée] Réponds maintenant à la question à la voix, en une ou deux phrases, sans lire d'adresse ni de balise.`
          : `[Recherche Internet pour « ${search} » : aucun résultat${found?.error ? ` (${found.error})` : ''}. Dis-le simplement à l'interlocuteur, sans rien inventer.]`
        extra = [
          { role: 'assistant', content: `(recherche Internet : ${search})` },
          { role: 'user', content },
        ]
      }
      for (let round = 0; round <= maxRounds; round++) {
        const history = [...this.history.slice(-this.maxHistory), ...extra]
        // Les messages de l'IA ne sont valides que si un tour « user » précède
        if (history[0]?.role !== 'user') history.unshift({ role: 'user', content: `(L'appel a commencé par : ${this.greeting || 'Allô ?'})` })
        const messages = [{ role: 'system', content: this.system }, ...history]
        const res = await this.#stream(messages, onSentence, signal)
        if (!res) return ''
        if (res.searchQuery) {
          const query = res.searchQuery
          const found = await this.#searchForCall(query, signal)
          if (signal?.aborted) return ''
          const content = found?.results?.length
            ? `${formatSearchResults(found, { links: false, maxChars: 1800 })}\n\n[Recherche Internet terminée] Réponds maintenant à la question à la voix, en une ou deux phrases, sans lire d'adresse ni de balise.`
            : `[Recherche Internet pour « ${query} » : aucun résultat${found?.error ? ` (${found.error})` : ''}. Dis-le simplement à l'interlocuteur, sans rien inventer.]`
          extra = [
            { role: 'assistant', content: `(recherche Internet : ${query})` },
            { role: 'user', content },
          ]
          continue
        }
        const clean = stripSearchTags(res.full)
        if (clean) {
          this.history.push({ role: 'assistant', content: clean })
          this.#trim()
        }
        return res.spoken || ''
      }
      return ''
    } catch (err) {
      // le message non traité est retiré pour ne pas décaler l'historique
      if (this.history[this.history.length - 1]?.content === userText) this.history.pop()
      if (signal?.aborted || err?.kind === 'aborted') return ''
      this.log?.warn?.({ err: err?.message }, 'Réponse IA pendant l’appel impossible')
      return ''
    }
  }

  /** Réponse de secours quand l'IA n'a pas pu répondre (panne, délai…). */
  static get FALLBACK_LINE() {
    return "Désolé, je n'ai pas bien saisi. Tu peux répéter ?"
  }
}
