import { extractContent } from './message.js'
import { TTLCache } from '../utils/ttlCache.js'
import { MediaService, formatSeconds, userMessage } from '../media/youtube.js'

/**
 * .song et .video : miniature + choix du format, puis téléchargement en arrière-plan.
 *  .song  → 1. MP3 (fichier)  2. Audio WhatsApp  3. Les deux (MP3 + audio WhatsApp)
 *  .video → 1. MP4 (fichier)  2. Vidéo WhatsApp  3. Les deux (MP4 + vidéo WhatsApp)
 * L'option 3 ne télécharge la source qu'une seule fois, puis envoie les deux versions.
 */

const YT_SHORT = 'https://youtu.be/'
export const WA_INLINE_MAX_BYTES = 64 * 1024 * 1024 // au-delà, l'audio/la vidéo part en fichier

// « 3 », « les 2 », « les deux », « both », « tout »…
const BOTH_RE = /^(3|les ?2|les ?deux|2 en 1|both|tout|all|mp3 ?\+ ?audio|mp4 ?\+ ?vid[eé]o)$/i

/** Formats envoyés pour l'option « 3 » (dans l'ordre). */
export const BOTH_FORMATS = { audio: ['mp3', 'audio'], video: ['mp4', 'video'] }

export const MEDIA_KINDS = {
  audio: {
    step: 'song',
    icon: '🎵',
    options: [
      { format: 'mp3', label: '🎧 MP3 (fichier)', re: /^(1|mp3|fichier|file|doc|document)$/i },
      { format: 'audio', label: '🔊 Audio WhatsApp', re: /^(2|audio|vocal|son|wa|whatsapp|audio whatsapp)$/i },
      { format: 'both', label: '📦 Les 2 (MP3 + audio WhatsApp)', re: BOTH_RE },
    ],
  },
  video: {
    step: 'video',
    icon: '🎬',
    options: [
      { format: 'mp4', label: '📁 MP4 (fichier)', re: /^(1|mp4|fichier|file|doc|document)$/i },
      { format: 'video', label: '▶️ Vidéo WhatsApp', re: /^(2|vid[eé]o|wa|whatsapp|vid[eé]o whatsapp)$/i },
      { format: 'both', label: '📦 Les 2 (MP4 + vidéo WhatsApp)', re: BOTH_RE },
    ],
  },
}

const STEP_KIND = { song: 'audio', video: 'video' }
const SHORT = { mp3: 'MP3', audio: 'audio WhatsApp', mp4: 'MP4', video: 'vidéo WhatsApp', both: '' }
const DONE = { mp3: 'MP3 envoyé', audio: 'audio WhatsApp envoyé', mp4: 'MP4 envoyé', video: 'vidéo WhatsApp envoyée' }
const SHORT_BOTH = { audio: 'MP3 + audio WhatsApp', video: 'MP4 + vidéo WhatsApp' }
const DONE_BOTH = { audio: 'MP3 et audio WhatsApp envoyés', video: 'MP4 et vidéo WhatsApp envoyés' }

/** « 1 », « mp3 », « 2 », « audio »… → format choisi (ou null). */
export function parseMediaChoice(kind, input) {
  const s = String(input || '')
    .trim()
    .replace(/^\*+|\*+$/g, '')
    .replace(/[.!)\s]+$/, '')
    .trim()
  return MEDIA_KINDS[kind]?.options.find((o) => o.re.test(s))?.format || null
}

/** Légende de la miniature. */
export function previewText(item, kind, { where = '' } = {}) {
  const k = MEDIA_KINDS[kind]
  const lines = []
  if (where) lines.push(where)
  lines.push(`${k.icon} *${item.title || 'Sans titre'}*`)
  if (item.channel) lines.push(`👤 ${item.channel}`)
  const facts = [item.duration ? `⏱️ ${formatSeconds(item.duration)}` : '', item.views ? `👁️ ${item.views}` : ''].filter(Boolean)
  if (facts.length) lines.push(facts.join(' • '))
  const link = item.source === 'youtube' ? YT_SHORT + item.id : item.url
  if (link) lines.push(`🔗 ${link}`)
  lines.push('', ...k.options.map((o, i) => `*${i + 1}.* ${o.label}`), '', '_Réponds *1*, *2* ou *3* (*0* pour annuler)._')
  return lines.join('\n')
}

/** Message WhatsApp à envoyer pour un fichier prêt. */
export function buildMediaMessage(job) {
  const thumb = job.thumb ? { jpegThumbnail: job.thumb } : {}
  const doc = (mimetype) => ({ document: { url: job.file }, mimetype, fileName: job.fileName, ...thumb })
  const seconds = Number.isFinite(job.seconds) && job.seconds > 0 ? { seconds: Math.round(job.seconds) } : {}
  const tooBig = job.size > WA_INLINE_MAX_BYTES
  const note = '_(trop lourd pour la lecture directe dans WhatsApp : envoyé en fichier)_'
  switch (job.format) {
    case 'mp3':
      return { content: doc('audio/mpeg') }
    case 'audio':
      if (tooBig) return { content: doc(job.mimetype), note }
      return { content: { audio: { url: job.file }, mimetype: job.mimetype, ptt: false, ...seconds } }
    case 'mp4':
      return { content: doc('video/mp4') }
    default: {
      if (tooBig) return { content: doc('video/mp4'), note }
      const dims = job.width && job.height ? { width: job.width, height: job.height } : {}
      return {
        content: { video: { url: job.file }, mimetype: 'video/mp4', caption: `🎬 *${job.title}*`, ...seconds, ...dims, ...thumb },
      }
    }
  }
}

export function createMediaCommands(bot) {
  const P = bot.prefix
  const previews = new TTLCache({ ttlMs: 30 * 60_000, max: 300 }) // miniature envoyée → résultat (réponses en citant)
  const running = new Set()
  const pendingKey = (ctx) => `public:${ctx?.chat || ''}${ctx?.isGroup ? `#${ctx?.key?.participant || ''}` : ''}`
  const send = (chat, content, options) => bot.wa.send(chat, content, options)
  /** Alerte « cookies YouTube expirés » : envoyée dans ta discussion « Moi ». */
  const wireAlerts = (media) => {
    if (!media?.setAlert || media._alertWired) return media
    media._alertWired = true
    media.setAlert(async (text) => {
      const self = bot.wa.selfJid?.()
      if (self) await send(self, { text })
    })
    return media
  }
  const service = () => {
    if (!bot.media) bot.media = new MediaService({ options: bot.config?.media, log: bot.log, kv: bot.kv })
    return wireAlerts(bot.media)
  }
  wireAlerts(bot.media)

  const usage = (kind) =>
    (kind === 'audio'
      ? [`🎵 *${P}song <titre ou lien>*`, `Ex. : ${P}song bababoy`, '', "Je t'envoie la miniature, puis tu choisis :", '*1.* 🎧 MP3 (fichier)', '*2.* 🔊 Audio WhatsApp', '*3.* 📦 Les 2 (MP3 + audio WhatsApp)']
      : [`🎬 *${P}video <titre ou lien>*`, `Ex. : ${P}video bababoy`, '', "Je t'envoie la miniature, puis tu choisis :", '*1.* 📁 MP4 (fichier)', '*2.* ▶️ Vidéo WhatsApp', '*3.* 📦 Les 2 (MP4 + vidéo WhatsApp)']
    ).join('\n')

  function quotedText(ctx) {
    const quoted = ctx?.content?.contextInfo?.quotedMessage
    if (!quoted) return ''
    try {
      return extractContent(quoted).text || ''
    } catch {
      return ''
    }
  }

  /** .song / .video : recherche + miniature + choix. */
  async function request(a, kind) {
    const query = String(a.arg || '').trim() || quotedText(a.ctx)
    if (!query) return a.say(usage(kind))
    const media = service()
    let item
    try {
      item = await media.search(query, kind)
    } catch (err) {
      bot.log.warn({ err: err?.message, detail: err?.detail }, 'Recherche musique/vidéo impossible')
      return a.say(`❌ ${userMessage(err)}`)
    }
    if (!item) return a.say(`🔎 Aucun résultat pour « ${query} ».`)
    const max = media.maxSeconds(kind)
    if (item.duration && item.duration > max) {
      return a.say(`⏱️ *${item.title}* dure ${formatSeconds(item.duration)} : c'est trop long (max ${Math.round(max / 60)} min).`)
    }
    const where = a.menuChat !== a.t.chat ? `📍 _${bot.label(a.t.chat)}_` : ''
    const caption = previewText(item, kind, { where })
    const discreet = bot.settings.get('discreet') && !a.ctx?.self
    const options = a.ctx?.msg && !where && !discreet ? { quoted: a.ctx.msg } : {}
    const thumb = await media.thumbnail(item).catch(() => null)
    let sent = null
    if (thumb?.image) {
      const content = { image: thumb.image, caption, ...(thumb.small ? { jpegThumbnail: thumb.small } : {}) }
      sent = await send(a.menuChat, content, options).catch((err) => {
        bot.log.warn({ err: err?.message }, 'Miniature non envoyée')
        return null
      })
    }
    if (!sent) sent = await send(a.menuChat, { text: caption }, options).catch(() => null)
    bot.setPending(a.pendingKey || a.menuChat, { step: MEDIA_KINDS[kind].step, target: a.t, item, kind })
    if (sent?.key?.id) previews.set(sent.key.id, { item, kind })
  }

  /** Réponse « 1 » ou « 2 » après la miniature. */
  async function choose(a, kind) {
    const format = parseMediaChoice(kind, a.arg)
    if (!format) {
      bot.setPending(a.pendingKey || a.menuChat, { ...a.pending })
      return a.say('❌ Réponds *1*, *2* ou *3* (*0* pour annuler).')
    }
    deliver(a.menuChat, a.pending.item, format, kind)
  }

  /**
   * Télécharge, convertit et envoie (en arrière-plan, un fichier à la fois).
   * format « both » (choix 3) : une seule source téléchargée, puis les deux versions envoyées l'une après l'autre.
   */
  function deliver(chat, item, format, kind = 'audio') {
    const media = service()
    const title = item.title || 'Sans titre'
    const both = format === 'both'
    const what = both ? SHORT_BOTH[kind] : SHORT[format]
    const task = (async () => {
      const ahead = media.queue.size
      const status = await send(chat, {
        text: ahead ? `⏳ *${title}* — en file d'attente (${ahead} avant).` : `⏳ *${title}* — téléchargement (${what})…`,
      }).catch(() => null)
      const edit = async (text) => {
        if (status?.key) await send(chat, { text, edit: status.key }).catch(() => {})
      }
      try {
        await media.queue.run(async () => {
          if (ahead) await edit(`⏳ *${title}* — téléchargement (${what})…`)
          const onStage = (stage) => (stage === 'convert' ? edit(`🎛️ *${title}* — conversion (${what})…`) : null)
          const jobs = both ? await media.prepareMany(item, BOTH_FORMATS[kind], { onStage }) : [await media.prepare(item, format, { onStage })]
          try {
            const notes = []
            for (const [i, job] of jobs.entries()) {
              const part = both ? ` ${i + 1}/${jobs.length}` : ''
              await edit(`📤 *${title}* — envoi${part} (${(job.size / 1048576).toFixed(1).replace('.', ',')} Mo)…`)
              const { content, note } = buildMediaMessage(job)
              await send(chat, content)
              if (note && !notes.includes(note)) notes.push(note)
            }
            await edit(`✅ *${title}* — ${both ? DONE_BOTH[kind] : DONE[format]}.${notes.length ? `\n${notes.join('\n')}` : ''}`)
          } finally {
            await Promise.all(jobs.map((job) => job.cleanup()))
          }
        })
      } catch (err) {
        bot.log.warn({ err: err?.message, detail: err?.detail, url: item.url, format }, 'Échec de .song/.video')
        await edit(`❌ *${title}* — échec.`)
        await send(chat, { text: `❌ *${title}* — ${userMessage(err)}` }).catch(() => {})
      }
    })()
    running.add(task)
    task.then(
      () => running.delete(task),
      () => running.delete(task),
    )
    return task
  }

  /** Réponse en citant une miniature (marche même si le choix a expiré ou si plusieurs recherches sont en cours). */
  async function handleReply(ctx) {
    const id = ctx?.content?.contextInfo?.stanzaId
    if (!id) return false
    const preview = previews.get(id)
    if (!preview) return false
    const format = parseMediaChoice(preview.kind, ctx.text)
    if (!format) return false
    for (const key of new Set([ctx.chat, pendingKey(ctx)])) {
      const pending = bot.getPending(key)
      if (pending && STEP_KIND[pending.step] && pending.item?.id === preview.item.id) bot.clearPending(key)
    }
    deliver(ctx.chat, preview.item, format, preview.kind)
    return true
  }

  /**
   * Version « sans question » pour l'IA : cherche, puis télécharge directement au format voulu.
   * arg = titre ou lien, éventuellement suivi de « mp3 » / « mp4 » / « fichier » pour recevoir un fichier.
   */
  async function direct({ chat, arg, kind }) {
    let query = String(arg || '').trim()
    const asFile = /(?:^|\s)(mp3|mp4|fichier|file|document)\s*$/i.test(query)
    query = query.replace(/(?:^|\s)(mp3|mp4|fichier|file|document)\s*$/i, '').trim()
    if (!query) throw new Error(`Il manque le titre ou le lien (${P}${kind === 'audio' ? 'song' : 'video'} <titre ou lien>).`)
    const media = service()
    let item
    try {
      item = await media.search(query, kind)
    } catch (err) {
      bot.log.warn({ err: err?.message, detail: err?.detail }, 'Recherche musique/vidéo impossible (IA)')
      throw new Error(userMessage(err))
    }
    if (!item) throw new Error(`Aucun résultat pour « ${query} ».`)
    const max = media.maxSeconds(kind)
    if (item.duration && item.duration > max) {
      throw new Error(`« ${item.title} » dure ${formatSeconds(item.duration)} : c'est trop long (max ${Math.round(max / 60)} min).`)
    }
    const format = kind === 'audio' ? (asFile ? 'mp3' : 'audio') : asFile ? 'mp4' : 'video'
    deliver(chat, item, format, kind) // en arrière-plan : file d'attente, progression et erreurs sont gérées dedans
    return { title: item.title, format }
  }

  const song = (a) => request(a, 'audio')
  const video = (a) => request(a, 'video')

  // ── .ytcookies : connexion du compte YouTube (cookies), sans passer par GitHub ──

  const fmtDate = (ms) =>
    new Date(ms).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: bot.config?.timeZone || 'Europe/Paris' })

  function cookiesGuide() {
    return [
      '*Comment connecter ton compte (méthode qui tient dans le temps) :*',
      '1️⃣ Ouvre une *fenêtre de navigation privée* et connecte-toi à YouTube (compte secondaire conseillé).',
      '2️⃣ Dans *ce même onglet*, va sur https://www.youtube.com/robots.txt (ça empêche YouTube de renouveler la session dans le navigateur).',
      '3️⃣ Exporte les cookies *youtube.com* avec une extension (« Get cookies.txt LOCALLY »), puis *ferme la fenêtre privée* sans jamais la rouvrir.',
      `4️⃣ Envoie le fichier *cookies.txt* ici avec la légende *${P}ytcookies*.`,
      '',
      `_${P}ytcookies test_ : tester • _${P}ytcookies reset_ : supprimer`,
    ].join('\n')
  }

  function cookiesStatus(media) {
    const d = media.auth?.describe?.() || { state: 'none' }
    if (d.state === 'none') return ['🔓 *Aucun compte YouTube connecté.*', '.song / .video marchent sans compte tant que YouTube ne bloque pas le serveur.']
    const lines = [
      d.state === 'ok' ? '🔐 *Compte YouTube connecté ✅*' : '🔐 *Compte YouTube : session expirée ⚠️*',
      d.state === 'invalid' ? `YouTube a fermé la session${d.invalidAt ? ` le ${fmtDate(d.invalidAt)}` : ''} : envoie un nouveau fichier.` : '',
      d.updatedAt ? `🔄 Dernier renouvellement automatique : ${fmtDate(d.updatedAt)}` : '',
      d.expiresAt && d.state === 'ok' ? `📅 Cookies valables jusqu'au ${fmtDate(d.expiresAt)} (renouvelés tout seuls à l'usage)` : '',
      d.persistent ? '💾 Sauvegarde : MongoDB ✅ (survit aux redémarrages)' : "💾 Sauvegarde : fichier local ⚠️ (effacé à chaque run GitHub Actions : ajoute MONGODB_URI pour que ça tienne)",
    ]
    return lines.filter(Boolean)
  }

  async function ytCookies(a) {
    const media = service()
    if (!media.auth) return a.say('⚙️ Cette version du bot ne gère pas les cookies YouTube.')
    const arg = String(a.arg || '').trim()
    const forget = () => {
      if (a.ctx?.chat && a.ctx?.key) Promise.resolve().then(() => bot.wa.deleteForEveryone(a.ctx.chat, a.ctx.key)).catch(() => {})
    }
    if (/^(reset|supprimer|delete|clear|off|d[ée]connecter|logout)$/i.test(arg)) {
      await media.auth.clear()
      return a.say('🗑️ Compte YouTube déconnecté : les cookies ont été supprimés.')
    }
    if (/^(test|check|v[ée]rifier|verifier)$/i.test(arg)) {
      await a.say('🔎 Test des cookies en cours…')
      try {
        const r = await media.checkCookies()
        return a.say(`${r.ok ? '✅' : '⚠️'} ${r.message}\n\n${cookiesStatus(media).join('\n')}`)
      } catch (err) {
        return a.say(`❌ ${userMessage(err)}`)
      }
    }

    // Import : fichier joint (cookies.txt) ou cookies collés dans le message
    let text = ''
    if (a.ctx?.content?.type === 'documentMessage') {
      try {
        const file = await bot.readAttachmentFile(a.ctx)
        text = file?.text || ''
        if (!text) return a.say(`❌ Je n'ai pas pu lire ce fichier${file?.error ? ` : ${file.error}` : ''}.`)
      } catch (err) {
        return a.say(`❌ Impossible de lire ce fichier : ${err?.message || err}`)
      }
    } else if (arg.length > 60) {
      text = arg
    }
    if (!text) return a.say([...cookiesStatus(media), '', cookiesGuide()].join('\n'))

    try {
      const info = await media.auth.setCookies(text, 'whatsapp')
      forget() // le fichier donne accès à ton compte : on l'efface de la discussion
      const lines = ['✅ *Compte YouTube connecté.*', `${info.loginCount} cookies de connexion détectés${info.expiresAt ? ` • valables jusqu'au ${fmtDate(info.expiresAt)}` : ''}.`, '🧹 Ton message avec les cookies a été effacé de la discussion.']
      await a.say(lines.join('\n'))
      const r = await media.checkCookies().catch((err) => ({ ok: false, message: userMessage(err) }))
      return a.say(r.ok ? '🔎 Test réussi : YouTube accepte ces cookies ✅' : `🔎 Test : ${r.message}\n_(si c'est un blocage temporaire, réessaie .song plus tard ; sinon refais l'export en fenêtre privée)_`)
    } catch (err) {
      return a.say(`❌ ${err?.message || err}\n\n${cookiesGuide()}`)
    }
  }

  return {
    COMMANDS: { song, musique: song, music: song, chanson: song, play: song, video, 'vidéo': video, vid: video, clip: video },
    // Réservées au propriétaire (jamais ouvertes aux contacts : elles touchent à ton compte YouTube)
    OWNER_COMMANDS: { ytcookies: ytCookies, ytlogin: ytCookies, cookies: ytCookies },
    ytCookies,
    STEPS: { song: (a) => choose(a, 'audio'), video: (a) => choose(a, 'video') },
    isStep: (step) => Object.hasOwn(STEP_KIND, step || ''),
    accepts: (pending, input) => !!parseMediaChoice(STEP_KIND[pending?.step], input),
    handleReply,
    direct,
    idle: () => Promise.allSettled([...running]),
    statusText: () => (bot.media ? bot.media.statusText() : 'prêt au premier usage'),
  }
}
