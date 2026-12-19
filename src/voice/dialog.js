/**
 * « Cerveau » de l'IA au téléphone : construit les consignes de l'appel et découpe ses réponses
 * en phrases pour que la voix commence à parler AVANT la fin de la génération (faible latence).
 */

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

export function callSystemPrompt({ settings, ownerName = '', peerName = '', direction = 'incoming', timeZone = 'Europe/Paris', language = 'fr' }) {
  const botName = settings.get('botName') || 'Nova'
  const personality = settings.get('personality') || 'amical'
  const custom = settings.get('customPrompt') || ''
  const who = ownerName ? `Tu es l'assistant vocal de ${ownerName}.` : "Tu es l'assistant vocal du propriétaire de ce compte."
  const caller = peerName ? `Ton interlocuteur s'appelle ${peerName}.` : ''
  const dir =
    direction === 'outgoing'
      ? `C'est TOI qui appelles ${peerName || 'cette personne'} : commence naturellement par dire bonjour (par exemple « Allô, bonjour ! »).`
      : `${peerName || "Ton interlocuteur"} t'appelle : c'est toi qui décroches, commence par une salutation brève et naturelle (par exemple « Allô ? »).`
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
    "N'utilise aucun outil ni commande. Tu n'envoies pas de messages : tu parles seulement.",
    'Si tu ne comprends pas ou que la phrase est coupée, demande simplement de répéter.',
    lang,
    dateStr ? `Nous sommes le ${dateStr}.` : '',
    custom ? `Consignes supplémentaires : ${custom}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const MODEL_ERRORS = new Set([400, 403, 404, 410, 422])

/** Erreur qui signifie « ce modèle ne marche pas / n'est pas accessible » (et non une panne réseau). */
export function isModelError(err) {
  return !!err && (MODEL_ERRORS.has(Number(err.status)) || err.kind === 'model')
}

export class CallDialog {
  constructor({ client, settings, ownerName = '', peerName = '', direction = 'incoming', timeZone = 'Europe/Paris', language = 'auto', model = '', fallbackModel = '', log, maxHistory = 24 }) {
    this.client = client // NvidiaClient (chat)
    this.settings = settings
    this.ownerName = ownerName
    this.peerName = peerName
    this.direction = direction
    this.timeZone = timeZone
    this.language = language
    this.modelOverride = model
    this.fallbackModelOverride = fallbackModel
    this.modelBroken = false
    this.log = log
    this.maxHistory = maxHistory
    this.history = [] // { role: 'user' | 'assistant', content }
    this.system = callSystemPrompt({ settings, ownerName, peerName, direction, timeZone, language })
  }

  get model() {
    return this.modelOverride || this.settings.get('model')
  }

  get fallbackModel() {
    return this.fallbackModelOverride || this.settings.get('model')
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

  /** Génère une réponse en flux et envoie chaque phrase complète à onSentence. */
  async #stream(messages, onSentence) {
    let buffer = ''
    let spoken = ''
    let sentenceIndex = 0
    let emitted = 0
    const say = (s) => {
      spoken += (spoken ? ' ' : '') + s
      try {
        onSentence?.(s, sentenceIndex++)
      } catch {}
    }
    const flush = (final = false) => {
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
    // Modèle rapide des appels ; si le modèle ne répond pas (accès refusé, introuvable), on bascule
    // une fois sur le modèle principal au lieu de laisser un blanc.
    let model = this.modelBroken ? this.fallbackModel : this.model
    let triedFallback = this.modelBroken
    let res = null
    while (true) {
      try {
        res = await this.client.chat({
          model,
          messages,
          temperature: 0.8,
          maxTokens: 180,
          reasoning: false,
          onDelta: (piece) => {
            buffer += piece
            flush(false)
          },
        })
        break
      } catch (err) {
        if (!spoken && !triedFallback && this.fallbackModel && this.fallbackModel !== model && isModelError(err)) {
          this.log?.warn?.({ model, fallback: this.fallbackModel, err: err?.message }, 'Modèle d’appel indisponible : bascule sur le modèle principal')
          this.modelBroken = true
          model = this.fallbackModel
          triedFallback = true
          continue
        }
        throw err
      }
    }
    const full = String(res?.text || spoken).trim()
    if (!full) return ''
    if (!spoken) {
      // réponse non streamée (ex : faux client de test) : on découpe maintenant
      buffer = full
      flush(true)
    } else {
      flush(true)
    }
    return { full, spoken: spoken || full }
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

  /**
   * Répond à `text` (ce que l'interlocuteur vient de dire).
   * onSentence(phrase, index) est appelé dès qu'une phrase est complète → à envoyer à la voix.
   * Retourne le texte complet de la réponse (ou '').
   */
  async respond(text, { onSentence } = {}) {
    const userText = String(text ?? '').trim()
    if (!userText) return ''
    this.history.push({ role: 'user', content: userText })
    const history = this.history.slice(-this.maxHistory)
    // Les messages de l'IA ne sont valides que si un tour « user » précède
    if (history[0]?.role !== 'user') history.unshift({ role: 'user', content: `(L'appel a commencé par : ${this.greeting || 'Allô ?'})` })
    const messages = [{ role: 'system', content: this.system }, ...history]
    try {
      const res = await this.#stream(messages, onSentence)
      if (res?.full) {
        this.history.push({ role: 'assistant', content: res.full })
        this.#trim()
      }
      return res?.spoken || ''
    } catch (err) {
      // le message non traité est retiré pour ne pas décaler l'historique
      if (this.history[this.history.length - 1]?.content === userText) this.history.pop()
      this.log?.warn?.({ err: err?.message }, 'Réponse IA pendant l’appel impossible')
      return ''
    }
  }

  /** Réponse de secours quand l'IA n'a pas pu répondre (panne, délai…). */
  static get FALLBACK_LINE() {
    return "Désolé, je n'ai pas bien saisi. Tu peux répéter ?"
  }
}
