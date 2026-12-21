import { DEFAULT_SETTINGS, PUBLIC_AI_HARD_MAX } from '../settings.js'
import { createMediaCommands } from './media.js'
import { WHEN_HELP, parseDurationMinutes, parseQuietRange, parseWhen } from '../utils/when.js'
import { isGroupJid, isPnJid, normalizeJid } from './message.js'
import { formatCallDuration } from '../voice/service.js'
import { normalizeVoice, voiceKey, voiceList, voicePreset } from '../voice/voices.js'
import { formatSearchResults, webSearch } from '../ai/websearch.js'

/** Une commande « publique » renvoie PASS quand elle ne doit rien faire : le message est alors traité normalement (par l'IA). */
export const PASS = Symbol('pass')

const ON = new Set(['on', 'oui', 'yes', 'activer', 'active', 'start', 'true'])
const OFF = new Set(['off', 'non', 'no', 'desactiver', 'désactiver', 'stop', 'false'])
const PAGE_SIZE = 15

export function parseSwitch(arg) {
  const a = String(arg || '').trim().toLowerCase()
  if (ON.has(a)) return true
  if (OFF.has(a)) return false
  return null
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  return [d && `${d} j`, h && `${h} h`, `${m} min`].filter(Boolean).join(' ')
}

/** maxTokens = 0 : illimité. */
/** 90 -> « 1 h 30 », 30 -> « 30 min » */
export const durationText = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`)

export const tokensText = (v) => (Number(v) > 0 ? `${v} tokens` : 'illimitée ♾️')

/**
 * Commandes du propriétaire (toi uniquement : seuls TES messages sont lus comme des commandes).
 * Chaque commande reçoit { t, arg, say, sayHere, menuChat, pending } :
 *  t        = discussion visée (chat, ids, isGroup, self)
 *  say      = répondre (dans ta discussion perso si le mode discret est actif)
 *  sayHere  = répondre dans la discussion elle-même (.ask)
 */
export function createCommands(bot) {
  const { settings, wa, ai, memory } = bot
  const P = bot.prefix
  const mediaCmds = createMediaCommands(bot) // .song / .video
  const publicPendingKey = (ctx) =>
    `public:${ctx?.chat || ''}${ctx?.isGroup ? `#${ctx?.key?.participant || ''}` : ''}`
  let modelList = [] // dernière liste de modèles affichée (pour « .model <numéro> »)
  const MODEL_FOOTER =
    'Réponds avec le *numéro* du modèle, *+* pour la page suivante, un *mot* pour chercher (ex : llama), ou *0* pour annuler.'

  // ---------- activation de l'IA ----------

  async function toggleMode(a, mode) {
    const { t, arg, say } = a
    if (mode === 'meai' && t.self) {
      return say(`🪞 Le mode « à ta place » sert dans une discussion avec quelqu'un d'autre.\nIci, utilise *${P}ai* pour discuter en privé avec ton IA.`)
    }
    const wanted = parseSwitch(arg)
    const on = wanted === null ? !settings.isActive(mode, t.ids) : wanted
    settings.setActive(mode, t.ids, on)
    if (on) {
      const other = mode === 'ai' ? 'meai' : 'ai'
      if (settings.isActive(other, t.ids)) settings.setActive(other, t.ids, false) // un seul mode à la fois
    } else {
      bot.cancel(t.chat)
      if (!bot.activeModes(t.ids).length) settings.setActive('aai', t.ids, false) // .aai a besoin de .ai ou .meai
    }
    const title = mode === 'ai' ? `🤖 Assistant IA (${settings.get('botName')})` : '🪞 Réponse à ta place'
    let extra = ''
    if (on && mode === 'ai') {
      extra = t.self
        ? '\nÉcris-moi ici, je te réponds en privé.'
        : `\nJe réponds aux messages reçus ici${t.isGroup && settings.get('groupMode') === 'mention' ? ' quand on te mentionne ou te répond' : ''}.`
    }
    if (on && mode === 'meai') extra = '\nJe réponds à ta place, avec ton style. Si tu réponds toi-même avant moi, je ne dis rien.'
    const warn = on && !ai.client.configured ? "\n⚠️ NVIDIA_API_KEY manquante : l'IA ne pourra pas répondre." : ''
    return say(`${title} : *${on ? 'activé ✅' : 'désactivé ⛔'}*${extra}${warn}`)
  }

  async function stopHere({ t, say }) {
    settings.setActive('ai', t.ids, false)
    settings.setActive('meai', t.ids, false)
    settings.setActive('aai', t.ids, false)
    const hadCalls = settings.isCallEnabled(t.ids)
    settings.setActive('aicall', t.ids, false)
    bot.calls?.stop({ ids: t.ids })
    bot.cancel(t.chat)
    return say(hadCalls ? '⛔ IA désactivée dans cette discussion (et appels IA entrants coupés).' : '⛔ IA désactivée dans cette discussion.')
  }

  async function stopAll({ say }) {
    settings.clearMode('ai')
    settings.clearMode('meai')
    settings.clearMode('aai')
    settings.clearMode('aicall')
    bot.cancelAll()
    bot.calls?.stop({ self: true })
    return say('⛔ IA désactivée dans *toutes* les discussions.')
  }

  async function listActive({ say }) {
    const { ai: aiChats, meai: meaiChats, aai: aaiChats, aicall: callChats } = bot.activeList()
    const fmt = (ids) => (ids.length ? ids.map((id) => `- ${bot.label(id)}`).join('\n') : '- _aucune_')
    const temps = [...new Map(settings.tempList().map(([id, until]) => [bot.resolveAlias(id), until])).entries()]
    const liveCalls = bot.calls?.describeActive(null, true) || []
    return say(
      [
        '📋 *Discussions actives*',
        '',
        `🤖 *Assistant IA* (${aiChats.length})`,
        fmt(aiChats),
        '',
        `🪞 *À ta place* (${meaiChats.length})`,
        fmt(meaiChats),
        '',
        `🙋 *L'IA te répond aussi* (${aaiChats.length})`,
        fmt(aaiChats),
        '',
        `📞 *Appels IA automatiques* (${callChats.length})`,
        fmt(callChats),
        ...(liveCalls.length ? [`📞 *Appels IA en cours* (${liveCalls.length})`, ...liveCalls.map((c) => `- ${c.direction === 'outgoing' ? '📤' : '📥'} ${c.peerName} — ${c.pending ? 'sonnerie…' : formatCallDuration(c.durationMs || 0)}`)] : []),
        ...(temps.length ? ['', `⏱️ *Sessions .ai temporaires* (${temps.length})`, ...temps.map(([id, until]) => `- ${bot.label(id)} — encore ${formatDuration(until - Date.now())}`)] : []),
      ].join('\n'),
    )
  }

  /** .aai : l'IA te répond aussi à toi dans cette discussion (il faut .ai ou .meai déjà actif). */
  async function toggleAai({ t, arg, say }) {
    if (t.self) {
      return say(`🙋 *${P}aai* sert dans une discussion avec quelqu'un (privée ou groupe).\nIci, *${P}ai* te répond déjà en privé.`)
    }
    const wanted = parseSwitch(arg)
    const on = wanted === null ? !settings.isActive('aai', t.ids) : wanted
    if (on && !bot.activeModes(t.ids).length) {
      return say(`❌ Active d'abord *${P}ai* ou *${P}meai* dans cette discussion, puis tape *${P}aai*.`)
    }
    settings.setActive('aai', t.ids, on)
    const extra = on
      ? `\nQuand tu écris ici, l'IA te répond aussi, en citant ton message. *${P}aai off* pour arrêter.`
      : "\nL'IA ne répond plus à tes propres messages ici."
    const warn = on && !ai.client.configured ? "\n⚠️ NVIDIA_API_KEY manquante : l'IA ne pourra pas répondre." : ''
    return say(`🙋 L'IA te répond aussi : *${on ? 'activé ✅' : 'désactivé ⛔'}*${extra}${warn}`)
  }

  // ---------- appels vocaux IA (.autoaicall / .aicall / .voix) ----------

  /** .autoaicall [on/off] : l'IA répond aux appels WhatsApp entrants de ce contact (vrai appel, pas de lien). */
  async function autoAiCall({ t, arg, say }) {
    if (t.self) {
      return say(
        `📞 *${P}autoaicall* s'active dans la discussion avec un contact (pas dans « Moi »).\nOuvre la discussion du contact et tape *${P}autoaicall* : quand il t'appelle, l'IA décroche à ta place avec la voix *${voicePreset(settings.get('voice')).label}* (modifiable avec *${P}voix*).`,
      )
    }
    if (t.isGroup) {
      return say(`📞 Les appels WhatsApp sont privés : ouvre la discussion avec le contact et tape *${P}autoaicall* là-bas.`)
    }
    const wanted = parseSwitch(arg)
    const on = wanted === null ? !settings.isCallEnabled(t.ids) : wanted
    settings.setActive('aicall', t.ids, on)
    if (!on) {
      const stopped = bot.calls?.stop({ ids: t.ids }) || 0
      return say(`📞 Appels IA : *désactivé ⛔*\nQuand ce contact t'appelle, ton téléphone sonne normalement.${stopped ? '\n_Appel IA en cours raccroché._' : ''}`)
    }
    const voice = voicePreset(settings.get('voice'))
    const warn = !ai.client.configured && !bot.calls?.client?.configured ? "\n⚠️ Aucune clé IA configurée : ajoute ZAI_API_KEY (gratuit, pour les appels) ou NVIDIA_API_KEY (chat)." : ''
    const notReady = !bot.calls?.ready ? "\n⚠️ Service d'appels en cours de connexion : patiente quelques secondes." : ''
    return say(
      `📞 Appels IA : *activé ✅*\nQuand *${bot.label(t.chat)}* t'appelle, l'IA décroche à ta place et répond avec la voix ${voice.emoji} *${voice.label}* (change-la avec *${P}voix*).\n_Sur ton téléphone, l'appel sera pris par le bot (il ne sonnera plus chez toi). *${P}autoaicall off* pour rendre la main à ton téléphone._${warn}${notReady}`,
    )
  }

  /** .voix [numéro ou nom] : choisit la voix de l'IA pendant les appels. */
  async function voiceCmd({ arg, say }) {
    const list = voiceList()
    const cur = voiceKey(settings.get('voice'))
    const curPreset = voicePreset(cur)
    const a = String(arg || '').trim()
    if (!a) {
      return say(
        [
          `🗣️ *Voix de l'IA au téléphone* : ${curPreset.emoji} *${curPreset.label}*`,
          '',
          ...list.map((v, i) => `*${i + 1}.* ${v.emoji} ${v.label}${v.key === cur ? ' ✅' : ''}`),
          '',
          `👉 *${P}voix <numéro ou nom>* pour choisir (ex : *${P}voix 2*, *${P}voix alien*, *${P}voix robot*)`,
        ].join('\n'),
      )
    }
    let key = null
    if (/^\d+$/.test(a)) key = list[Number(a) - 1]?.key || null
    else key = normalizeVoice(a)
    if (!key) {
      return say(`❌ Voix inconnue : *${a}*.\nTape *${P}voix* pour voir la liste (numéros ou noms : femme, homme, alien, robot…).`)
    }
    settings.set('voice', key)
    const v = voicePreset(key)
    return say(`🗣️ Voix de l'IA au téléphone : ${v.emoji} *${v.label}* ✅\n_Utilisée aux prochains appels (voix Piper française, gratuite et hors ligne)._`)
  }

  /** .transcription [on/off] : envoie dans « Moi » ce que l'interlocuteur a dit et ce que l'IA a répondu à chaque appel. */
  async function callTranscriptCmd({ arg, say }) {
    const a = String(arg || '').trim()
    const v = parseSwitch(a)
    if (v === null && a) return say('❌ Réponds par *on* ou *off*.')
    const next = v === null ? !settings.get('callTranscript') : v
    settings.set('callTranscript', next)
    return say(
      next
        ? `📝 Transcription des appels : *activée ✅*\nÀ la fin de chaque appel IA (reçu ou passé), je t'envoie dans « Moi » ce que l'interlocuteur a dit et ce que l'IA a répondu, avec le résumé.\n_*${P}transcription off* pour désactiver._`
        : `📝 Transcription des appels : *désactivée ⛔*\nSeul le court résumé des appels est envoyé dans « Moi ».\n_*${P}transcription on* pour réactiver._`,
    )
  }

  // ---------- notes vocales & plage silencieuse ----------

  const VOICE_REPLY_LABEL = {
    off: 'désactivées ⛔ (réponses en texte)',
    auto: "automatiques 🔁 (note vocale quand on t'envoie une note vocale)",
    on: 'toujours ✅ (note vocale si la réponse est courte)',
  }

  /** .vocal [off/auto/on/test] : réponses en note vocale (voix Piper) dans les discussions. */
  async function voiceReplyCmd({ t, arg, say }) {
    const a = String(arg || '').trim().toLowerCase()
    const mode = settings.get('voiceReply') || 'off'
    if (a === 'test') {
      const ok = await bot.sendVoiceNote(t.chat, "Bonjour ! C'est un test de ma voix : je peux maintenant répondre en note vocale.")
      return say(ok ? '🎙️ Note vocale de test envoyée.' : "❌ Impossible d'envoyer la note vocale (voix Piper ou ffmpeg indisponible).")
    }
    if (!a) {
      return say(
        [
          `🎙️ *Notes vocales en réponse* : ${VOICE_REPLY_LABEL[mode] || VOICE_REPLY_LABEL.off}`,
          '',
          `- *${P}vocal auto* : je réponds en vocal quand la dernière demande est une note vocale`,
          `- *${P}vocal on* : je réponds toujours en note vocale (si la réponse dépasse ~900 caractères ou contient un fichier : en texte)`,
          `- *${P}vocal off* : je réponds toujours en texte`,
          `- *${P}vocal test* : envoyer un exemple de note vocale`,
          '',
          `_La voix est celle des appels (${P}voix), gratuite et sans clé._`,
        ].join('\n'),
      )
    }
    if (a === 'auto' || a === 'automatique') settings.set('voiceReply', 'auto')
    else if (a === 'on' || a === 'toujours' || a === 'oui') settings.set('voiceReply', 'on')
    else if (a === 'off' || a === 'non' || a === 'texte') settings.set('voiceReply', 'off')
    else return say(`❌ Réponds par *auto*, *on*, *off* ou *test*.`)
    return say(`🎙️ Notes vocales en réponse : ${VOICE_REPLY_LABEL[settings.get('voiceReply')]}`)
  }

  /** .ecoute [on/off] : transcrit les notes vocales reçues pour que l'IA les comprenne et y réponde. */
  async function voiceNotesCmd({ arg, say }) {
    const a = String(arg || '').trim()
    const v = parseSwitch(a)
    if (v === null && a) return say('❌ Réponds par *on* ou *off*.')
    const next = v === null ? !settings.get('voiceNotes') : v
    settings.set('voiceNotes', next)
    return say(
      next
        ? `👂 Écoute des notes vocales : *activée ✅*\nLes notes vocales reçues sont transcrites (Groq / Gemini, ou whisper.cpp hors ligne) pour que l'IA les comprenne et y réponde ; la transcription est gardée dans la mémoire de la discussion.\n_*${P}ecoute off* pour désactiver._`
        : `👂 Écoute des notes vocales : *désactivée ⛔*\nLes notes vocales ne sont plus transcrites : l'IA ne répond qu'aux textes, images et fichiers.\n_*${P}ecoute on* pour réactiver._`,
    )
  }

  /** .nuit [plage|off] : plage silencieuse (mode nuit) — ni réponse aux messages ni appel décroché. */
  async function quietHoursCmd({ arg, say }) {
    const a = String(arg || '').trim()
    const cur = settings.get('quietHours') || ''
    if (!a) {
      return say(
        [
          `🌙 *Plage silencieuse (mode nuit)* : ${cur ? `*${cur}* ✅` : '_désactivée_'}`,
          '',
          "Pendant cette plage, l'IA ne répond pas aux messages et ne décroche pas aux appels entrants (ton téléphone sonne normalement). Les messages restent en mémoire.",
          `👉 *${P}nuit 22h-8h* (ou *22h30-7h*, *23:00 à 6:30*) • *${P}nuit off*`,
        ].join('\n'),
      )
    }
    if (/^(off|non|stop|aucune|desactiver|désactiver)$/i.test(a)) {
      settings.set('quietHours', '')
      return say('🌙 Plage silencieuse désactivée.')
    }
    const range = parseQuietRange(a)
    if (!range) {
      return say(`❌ Plage horaire incomprise : *${a}*.\nExemples : *${P}nuit 22h-8h*, *${P}nuit 23:30 à 7h*, *${P}nuit off*.`)
    }
    settings.set('quietHours', range.label)
    return say(
      `🌙 Plage silencieuse : *${range.label}* ✅${bot.isQuiet() ? '\n_En ce moment : active (mode nuit en cours)._' : ''}\nPendant cette plage : aucune réponse aux messages, aucun appel décroché.`,
    )
  }

  // Modèles rapides conseillés pour les appels (gratuits, réponse vocale en ~1 s) — préfixe = fournisseur
  const CALL_MODELS = ['zai/glm-4.7-flash', 'zai/glm-4.5-flash', 'gemini/gemini-3.5-flash-lite', 'groq/openai/gpt-oss-20b']

  /** .modelappel [modèle|auto] : choisit le modèle rapide utilisé pendant les appels vocaux. */
  async function modelCallCmd({ arg, say }) {
    const a = String(arg || '').trim()
    const current = settings.get('callModel') || ''
    if (!a) {
      return say(
        [
          `⚡ *Modèle des appels vocaux* : ${current ? `\`${current}\`` : '_comme le chat (plus lent)_'}`,
          '',
          'Pour répondre vite au téléphone, l’appel utilise un modèle rapide à part (réponses courtes).',
          'Modèles gratuits conseillés (préfixe = service : `zai/`, `gemini/`, `groq/` ; sinon NVIDIA) :',
          ...CALL_MODELS.map((m) => `- \`${m}\``),
          '',
          `👉 *${P}modelappel <nom>* pour changer • *${P}modelappel auto* pour utiliser le modèle du chat.`,
          "_S'il n'est pas accessible, l'appel bascule tout seul sur ton modèle habituel._",
        ].join('\n'),
      )
    }
    if (/^(auto|defaut|défaut|reset|meme|même|chat)$/i.test(a)) {
      settings.set('callModel', '')
      return say(`⚡ Modèle des appels : *comme le chat* (${settings.get('model')}).\n_Les réponses au téléphone peuvent être plus lentes._`)
    }
    settings.set('callModel', a)
    return say(
      `⚡ Modèle des appels vocaux : \`${a}\` ✅\n_Utilisé aux prochains appels (réponses courtes). Si ce modèle n'est pas accessible, l'appel bascule sur ${settings.get('model')}._`,
      // (le secours rapide gratuit — Gemini Flash-Lite par défaut — est essayé avant le modèle du chat)
    )
  }

  /** .aicall [numéro|nom|stop|statut] : passe un vrai appel WhatsApp et l'IA parle à la voix. */
  async function aiCall({ t, arg, say }) {
    const a = String(arg || '').trim()
    if (/^(stop|raccroche|raccrocher|hangup|end|fin)$/i.test(a)) {
      if (!bot.calls) return say("❌ Service d'appels indisponible.")
      const n = bot.calls.stop({ ids: t.ids, self: t.self })
      return say(n ? `📞 Appel${n > 1 ? 's' : ''} IA raccroché${n > 1 ? 's' : ''}.` : `📞 Aucun appel IA en cours${t.self ? '' : ' ici'}.`)
    }
    if (/^(statut|status|etat|état|en-cours)$/i.test(a)) {
      if (!bot.calls) return say("❌ Service d'appels indisponible.")
      const list = bot.calls.describeActive(t.ids, t.self)
      if (!list.length) {
        return say(`📞 Aucun appel IA en cours${t.self ? '' : ' ici'}.\n👉 *${P}aicall* (dans une discussion) ou *${P}aicall +33612345678* (depuis « Moi ») pour appeler • *${P}autoaicall* pour répondre aux appels entrants.`)
      }
      return say(
        [
          `📞 *Appels IA en cours* (${list.length})`,
          ...list.map((c) => {
            const arrow = c.direction === 'outgoing' ? '📤' : '📥'
            const status = c.pending ? 'sonnerie…' : formatCallDuration(c.durationMs || 0)
            const turns = c.turns ? ` • ${c.turns} échange${c.turns > 1 ? 's' : ''}` : ''
            return `- ${arrow} *${c.peerName || c.jid}* — ${status}${turns}`
          }),
          '',
          `Pour raccrocher : *${P}aicall stop*`,
        ].join('\n'),
      )
    }
    if (/^(aide|help|\?)$/i.test(a)) {
      return say(`📞 *${P}aicall* : l'IA passe un vrai appel WhatsApp et parle à la voix.\n- *${P}aicall* dans une discussion avec un contact : appelle ce contact.\n- *${P}aicall +33612345678* (ou un nom de contact connu) : appelle ce numéro, où que tu sois.\n- *${P}aicall +33612345678 à 18h* (ou *demain 9h*, *dans 2h*) : programme l'appel.\n- *${P}aicall statut* : appels en cours.\n- *${P}aicall stop* : raccroche.\nVoix : *${P}voix* • Réponse auto aux appels entrants : *${P}autoaicall*`)
    }
    if (!bot.calls) return say("❌ Service d'appels indisponible.")

    // Appel programmé : « .aicall +33612345678 à 18h », « .aicall à demain 9h » (dans une discussion avec le contact)
    const tz = bot.config?.timeZone || 'Europe/Paris'
    let when = null
    let destArg = a
    const isWhen = (text) => {
      const w = parseWhen(text, { tz })
      return w?.at ? w : null
    }
    if (a && !/^(stop|statut|etat|état|en-cours|aide|help|\?)$/i.test(a)) {
      const startsWithTime = /^(dans\s|demain\b|aujourd|ce soir|ce matin|cet après-midi|cet apres-midi|midi\b|minuit\b|lundi\b|mardi\b|mercredi\b|jeudi\b|vendredi\b|samedi\b|dimanche\b|\d{1,2}\s*(?:h|:))/i
      if (startsWithTime.test(a)) {
        const w = isWhen(a)
        if (w) {
          when = w
          destArg = ''
        }
      }
      if (!when) {
        const lead = a.match(/^(?:à|a|le|pour)\s+(.+)$/i)
        const w = lead ? isWhen(lead[1]) : null
        if (w) {
          when = w
          destArg = ''
        }
      }
      if (!when) {
        const words = a.split(/\s+/)
        for (let i = 1; i < words.length; i++) {
          const left = words.slice(0, i).join(' ')
          if (/^(dans|à|a|le|pour|demain|ce|cet|aujourd'hui|aujourd’hui)$/i.test(left)) continue
          const w = isWhen(words.slice(i).join(' '))
          if (w) {
            when = w
            destArg = left
            break
          }
        }
      }
    }

    let dest = null
    if (!destArg) {
      if (t.self) {
        return say(`📞 Depuis « Moi », précise qui appeler : *${P}aicall +33612345678* (ou le nom d'un contact connu).\nDans une discussion avec un contact, *${P}aicall* tout court l'appelle directement.`)
      }
      if (t.isGroup) {
        return say(`📞 Dans un groupe, précise le numéro à appeler : *${P}aicall +33612345678* (ou le nom d'un contact connu).`)
      }
      let target = bot.resolveAlias(t.chat)
      if (!isPnJid(target)) {
        const pn = await wa.pnForLid(target).catch(() => null)
        if (pn) target = normalizeJid(pn)
      }
      dest = { jid: target, label: bot.label(t.chat) }
    } else {
      try {
        dest = await bot.agent.resolveRecipient(destArg, { here: t.chat })
      } catch (err) {
        return say(`❌ ${err?.message || err}`)
      }
    }

    const target = normalizeJid(dest?.jid)
    if (!target || isGroupJid(target) || !/@(s\.whatsapp\.net|lid)$/.test(target)) {
      return say(`❌ Impossible d'appeler cette destination.`)
    }
    if (bot.isSelf([target])) {
      return say(`❌ Tu ne peux pas t'appeler toi-même : donne le numéro d'un contact (ex : *${P}aicall +33612345678*).`)
    }
    const label = dest.label && dest.label !== 'cette discussion' ? dest.label : bot.label(target)
    if (when) {
      let job
      try {
        job = bot.scheduler.add({
          type: 'call',
          chat: target,
          body: 'Appel IA',
          at: when.at,
          perm: 'owner',
          origin: t.chat,
          by: bot.ownerName(),
          name: label,
        })
      } catch (err) {
        return say(`❌ Programmation impossible : ${err?.message || err}`)
      }
      return say(bot.agent.confirmation(job, label))
    }
    if (!bot.calls.ready) {
      return say("❌ Les appels WhatsApp ne sont pas disponibles pour l'instant (bot non connecté ou service en cours de démarrage).")
    }
    const voice = voicePreset(settings.get('voice'))
    await say(
      `📞 *Appel IA* vers ${label}…\n_Préparation de la voix ${voice.emoji} ${voice.label} (le tout premier appel télécharge la voix et l'écoute : jusqu'à 1-2 min). Décroche et parle normalement, tu peux couper la parole à l'IA._`,
    )
    try {
      await bot.calls.place({ jid: target, originChat: t.chat, self: t.self })
      return say(`✅ ${label} a décroché — l'IA est en ligne au téléphone.\n_*${P}aicall stop* pour raccrocher._`)
    } catch (err) {
      return say(`❌ ${err?.message || err}`)
    }
  }

  // ---------- modèles ----------

  function renderModelPage(list, page, query = '', footer = '') {
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
    const p = Math.min(Math.max(1, page), pages)
    const current = settings.get('model')
    const start = (p - 1) * PAGE_SIZE
    const lines = list.slice(start, start + PAGE_SIZE).map((id, i) => `*${start + i + 1}.* ${id}${id === current ? ' ✅' : ''}`)
    const defaultFooter =
      `👉 *${P}model <numéro>* pour choisir` +
      (pages > 1 ? ` • *${P}models ${p < pages ? p + 1 : 1}* page suivante` : '') +
      ` • *${P}models <mot>* pour chercher`
    return [
      `🧠 *Modèles NVIDIA*${query ? ` (« ${query} »)` : ''} — page ${p}/${pages} • ${list.length} modèles`,
      `Actuel : *${current}*`,
      '',
      ...lines,
      '',
      footer || defaultFooter,
    ].join('\n')
  }

  async function listModels({ arg, say }) {
    const all = await ai.client.listModels()
    const q = String(arg || '').trim()
    if (!q || /^\d+$/.test(q)) {
      modelList = all
      return say(renderModelPage(all, q ? parseInt(q, 10) : 1))
    }
    const found = all.filter((id) => id.toLowerCase().includes(q.toLowerCase()))
    if (!found.length) return say(`🔎 Aucun modèle ne contient « ${q} ».`)
    modelList = found
    return say(renderModelPage(found, 1, q))
  }

  async function applyModel(id, say) {
    const previous = settings.get('model')
    settings.set('model', id)
    await say(`🧠 Modèle choisi : *${id}*\n⏳ Petit test en cours…`)
    try {
      const r = await ai.test({ ownerName: bot.ownerName() })
      return say(`✅ Le modèle répond en ${(r.ms / 1000).toFixed(1)} s :\n${r.text}`)
    } catch (err) {
      if (err?.status === 404 || err?.status === 400 || err?.status === 422) {
        settings.set('model', previous)
        return say(`❌ Ce modèle ne fonctionne pas : ${err.message}\nJe remets l'ancien : *${previous}*`)
      }
      return say(`⚠️ Le test a échoué : ${err?.message || err}\nJe garde quand même ce modèle (l'erreur est peut-être temporaire).`)
    }
  }

  async function setModel({ arg, say }) {
    const a = String(arg || '').trim()
    if (!a) {
      return say(`🧠 Modèle actuel : *${settings.get('model')}*\n👉 *${P}models* pour voir la liste, *${P}model <numéro ou nom>* pour changer.`)
    }
    if (/^\d+$/.test(a)) {
      if (!modelList.length) modelList = await ai.client.listModels()
      const id = modelList[parseInt(a, 10) - 1]
      if (!id) return say(`❌ Numéro invalide. Tape *${P}models* pour voir la liste.`)
      return applyModel(id, say)
    }
    if (!a.includes('/')) {
      const all = await ai.client.listModels()
      const found = all.filter((id) => id.toLowerCase().includes(a.toLowerCase()))
      if (found.length === 1) return applyModel(found[0], say)
      if (!found.length) return say(`🔎 Aucun modèle ne contient « ${a} ». Tape *${P}models* pour voir la liste.`)
      modelList = found
      return say(renderModelPage(found, 1, a))
    }
    return applyModel(a, say)
  }

  // ---------- réglages texte ----------

  function textSetting(key, { cmd, emoji, label, max, example = '', resetValue, show = (v) => `_${v}_`, empty = () => '_aucune_', done }) {
    return async ({ arg, say }) => {
      const a = String(arg || '').trim()
      const shown = () => (settings.get(key) ? show(settings.get(key)) : empty())
      if (!a) {
        return say(
          `${emoji} ${label} : ${shown()}\n👉 *${P}${cmd} <texte>* pour changer${example ? ` (ex : « ${example} »)` : ''}, *${P}${cmd} reset* pour revenir au défaut.`,
        )
      }
      if (a.toLowerCase() === 'reset') {
        settings.set(key, resetValue())
        return say(`${emoji} ${label} : valeur par défaut rétablie → ${shown()}`)
      }
      settings.set(key, a.slice(0, max))
      return say(done ? done(settings.get(key)) : `${emoji} ${label} : ${shown()} ✅`)
    }
  }

  const personality = textSetting('personality', {
    cmd: 'perso',
    emoji: '🎭',
    label: 'Personnalité',
    max: Infinity, // aucune limite de caractères
    example: 'sarcastique mais bienveillant',
    resetValue: () => DEFAULT_SETTINGS().personality,
  })
  const promptPreview = (v, n = 400) => (String(v).length > n ? `${String(v).slice(0, n)}…_ (${String(v).length} caractères)` : `${v}_`)
  const customPromptBase = textSetting('customPrompt', {
    cmd: 'prompt',
    emoji: '📝',
    label: 'Consignes perso',
    max: Infinity, // AUCUNE limite de caractères (avant : 2000)
    example: 'Je suis étudiant à Lyon, tutoie tout le monde',
    resetValue: () => '',
    show: (v) => `_${promptPreview(v)}`,
    done: (v) => `📝 Consignes perso enregistrées ✅ (${v.length} caractères, aucune limite)\n👉 *${P}prompt +<texte>* pour ajouter à la suite • *${P}prompt reset* pour effacer.`,
  })
  /** .prompt <texte> • .prompt +<texte> (ajoute à la suite) • .prompt + un fichier joint (son contenu devient les consignes) */
  async function customPrompt(a) {
    let text = String(a.arg || '').trim()
    const add = text.match(/^(?:\+|add\b|ajoute\b|ajouter\b)\s*([\s\S]*)$/i)
    if (add) text = add[1].trim()
    if (a.ctx?.content?.type === 'documentMessage') {
      let file
      try {
        file = await bot.readAttachmentFile(a.ctx)
      } catch (err) {
        return a.say(`❌ Impossible de lire ce fichier : ${err?.message || err}`)
      }
      if (!file?.text) return a.say(`❌ Je n'ai pas pu lire ce fichier${file?.error ? ` : ${file.error}` : ''}.`)
      text = [text, file.text].filter(Boolean).join('\n\n')
    } else if (add && !text) {
      return a.say(`📝 *${P}prompt +<texte>* ajoute ce texte à la suite de tes consignes actuelles.`)
    }
    if (add) text = [settings.get('customPrompt'), text].filter(Boolean).join('\n\n')
    return customPromptBase({ ...a, arg: text })
  }
  const botNameCmd = textSetting('botName', {
    cmd: 'nom',
    emoji: '🏷️',
    label: 'Nom du bot',
    max: 30,
    show: (v) => `*${v}*`,
    resetValue: () => DEFAULT_SETTINGS().botName,
  })
  const ownerNameCmd = textSetting('ownerName', {
    cmd: 'owner',
    emoji: '👤',
    label: 'Ton prénom',
    max: 60,
    show: (v) => `*${v}*`,
    empty: () => `_(nom de ton profil WhatsApp : ${wa.me?.name || '?'})_`,
    resetValue: () => DEFAULT_SETTINGS().ownerName,
    done: (v) => `👤 C'est noté, je t'appellerai *${v}* ✅`,
  })

  // ---------- réglages numériques ----------

  function numberSetting(key, { cmd, emoji, label, min, max, unit = '', float = false, hint = '', show = (v) => `${v}${unit}`, special = null }) {
    return async ({ arg, say, menuChat, pending }) => {
      const a = String(arg || '').trim().replace(',', '.')
      const alt = special ? ` ou *${P}${cmd} ${special.word}*` : ''
      if (!a) {
        return say(`${emoji} ${label} : *${show(settings.get(key))}*${hint ? `\n${hint}` : ''}\n👉 *${P}${cmd} <${min}-${max}>*${alt} pour changer.`)
      }
      if (special?.match.test(a)) {
        settings.set(key, special.value)
        return say(`${emoji} ${label} : *${show(special.value)}* ✅${special.note ? `\n${special.note}` : ''}`)
      }
      const valid = float ? /^\d+(\.\d+)?$/.test(a) : /^\d+$/.test(a)
      const n = float ? Number(a) : Number.parseInt(a, 10)
      if (!valid || !Number.isFinite(n) || n < min || n > max) {
        if (pending) bot.setPending(menuChat, { ...pending })
        const or = special ? ` (ou « ${special.word} »)` : ''
        return say(`❌ Valeur invalide : choisis un nombre entre ${min} et ${max}${or}.${pending ? ' Réessaie (ou *annuler*).' : ''}`)
      }
      settings.set(key, float ? Math.round(n * 100) / 100 : n)
      return say(`${emoji} ${label} : *${show(settings.get(key))}* ✅`)
    }
  }

  const temperature = numberSetting('temperature', {
    cmd: 'temp',
    emoji: '🌡️',
    label: 'Température (créativité)',
    min: 0,
    max: 2,
    float: true,
    hint: '0 = précis et constant • 0.7 = équilibré • 1.2+ = très créatif',
  })
  const tokens = numberSetting('maxTokens', {
    cmd: 'tokens',
    emoji: '📏',
    label: 'Longueur max des réponses',
    min: 64,
    max: 8192,
    show: tokensText,
    hint: '1 token ≈ 0,75 mot.',
    special: {
      word: 'illimite',
      match: /^(0|illimit[a-zé]*|infini[a-z]*|unlimited|sans ?limites?|aucune|max|∞)$/i,
      value: 0,
      note: "Plus de limite imposée par le bot : le modèle écrit jusqu'à sa propre limite. Les longues réponses arrivent en plusieurs messages.",
    },
  })
  const memorySize = numberSetting('memory', {
    cmd: 'memoire',
    emoji: '🧩',
    label: 'Mémoire',
    min: 2,
    max: 500,
    unit: ' messages',
    hint: "Nombre de messages récents dont l'IA se souvient dans chaque discussion.",
  })
  const delay = numberSetting('replyDelay', {
    cmd: 'delai',
    emoji: '⏱️',
    label: 'Délai avant réponse',
    min: 0,
    max: 120,
    unit: ' s',
    hint: "J'attends ce délai pour regrouper les messages envoyés à la suite.",
  })

  // ---------- interrupteurs ----------

  function switchSetting(key, { emoji, label, on: onText, off: offText }) {
    const text = (x) => (typeof x === 'function' ? x() : x)
    return async ({ arg, say }) => {
      const a = String(arg || '').trim()
      const v = parseSwitch(a)
      if (v === null && a) return say('❌ Réponds par *on* ou *off*.')
      const next = v === null ? !settings.get(key) : v
      settings.set(key, next)
      return say(`${emoji} ${label} : *${next ? 'activé ✅' : 'désactivé ⛔'}*\n${text(next ? onText : offText)}`)
    }
  }

  const signature = switchSetting('signature', {
    emoji: '✍️',
    label: 'Signature',
    on: () => `Les réponses de l'assistant finissent par « — ${settings.get('botName')} 🤖 ».`,
    off: "Les réponses de l'assistant n'ont plus de signature.",
  })
  const discreet = switchSetting('discreet', {
    emoji: '🕶️',
    label: 'Mode discret',
    on: 'Tes commandes sont effacées de la discussion et mes réponses arrivent dans ta discussion perso (« Moi »).',
    off: "Mes réponses aux commandes s'affichent dans la discussion où tu les tapes (visibles par tous).",
  })
  const reasoning = switchSetting('reasoning', {
    emoji: '🧠',
    label: 'Mode réflexion',
    on: 'Les modèles compatibles réfléchissent avant de répondre (plus lent, parfois plus juste).',
    off: 'Réponses directes et rapides.',
  })

  const liveThinking = switchSetting('liveThinking', {
    emoji: '💭',
    label: 'Raisonnement en direct',
    on: "Pendant que l'IA réfléchit, son raisonnement s'affiche dans un message modifié en temps réel, supprimé dès que la réponse est envoyée (le modèle réfléchit donc avant chaque réponse). Jamais en .meai.",
    off: "L'IA répond sans afficher son raisonnement.",
  })
  const generation = switchSetting('generation', {
    emoji: '🎬',
    label: 'Génération d’images et de vidéos',
    on: "Demande « génère une vidéo / une image… » : l'IA par défaut rédige le prompt et l'IA de génération (Cosmos3 Nano) te l'envoie.",
    off: 'Plus de génération d’images ni de vidéos.',
  })

  const docsSwitch = switchSetting('docs', {
    emoji: '📎',
    label: 'Lecture des fichiers',
    on: "L'IA lit les fichiers reçus (PDF, Word, Excel, texte, .md, .env, archives…) avant de répondre.",
    off: 'Les fichiers reçus restent de simples « [document] » pour l’IA.',
  })
  const webSwitch = switchSetting('web', {
    emoji: '🔎',
    label: 'Recherche Internet',
    on: "L'IA peut chercher sur Internet (gratuit, sans clé, avec tous les modèles : NVIDIA, Z.ai, Gemini, Groq…) quand on lui demande une info récente ou précise : actualité, météo, score, prix, horaire, sortie… Ça marche aussi pendant les appels.",
    off: "L'IA répond sans chercher sur Internet (elle ne peut plus vérifier les infos récentes).",
  })
  const progPublic = switchSetting('publicProgram', {
    emoji: '⏰',
    label: `${P}program / ${P}programai pour tes contacts`,
    on: 'Tes contacts (et les groupes) peuvent programmer un message ou une réponse de l’IA dans leur propre discussion.',
    off: 'Seul toi peux programmer des messages.',
  })

  const publicMax = () => Math.min(PUBLIC_AI_HARD_MAX, Math.max(1, Number(settings.get('publicAiMax')) || PUBLIC_AI_HARD_MAX))

  /** .publicai [on/off/durée max] : un contact peut écrire .ai pour activer l'IA quelque temps (max 1 h). */
  async function publicAiCmd({ arg, say }) {
    const a = String(arg || '').trim()
    const show = () => `🌐 *.ai pour tes contacts* : ${settings.get('publicAi') ? 'activé ✅' : 'désactivé ⛔'} • durée maximale : *${durationText(publicMax())}*`
    if (!a) {
      return say(
        `${show()}\nQuand c'est activé, quelqu'un qui t'écrit *${P}ai* dans une discussion où l'IA est coupée peut l'activer lui-même pour la durée qu'il choisit (jamais plus de ${PUBLIC_AI_HARD_MAX} min).\n👉 *${P}publicai on* • *${P}publicai off* • *${P}publicai 30* (durée max en minutes)`,
      )
    }
    const sw = parseSwitch(a)
    const minutes = parseDurationMinutes(a)
    if (sw !== null) settings.set('publicAi', sw)
    else if (minutes) settings.set('publicAiMax', Math.min(PUBLIC_AI_HARD_MAX, Math.max(1, minutes)))
    else return say('❌ Réponds *on*, *off* ou une durée max (ex : *30*, *1h*).')
    return say(show())
  }

  // ---------- .ai pour les contacts (activation temporaire) ----------

  function activateTemp(a, minutes) {
    const max = publicMax()
    const m = Math.min(max, Math.max(1, Math.round(minutes)))
    settings.setTemp(a.t.ids, Date.now() + m * 60_000)
    const note = minutes > max ? `\n_(durée limitée à ${durationText(max)})_` : ''
    return a.say(
      `✅ *IA activée pour ${durationText(m)}* !${note}\nÉcris-moi, je te réponds. Tu peux aussi m'envoyer des fichiers ou des images, me demander de lancer *${P}song* / *${P}video* ou de te programmer un rappel.\n_${P}ai off pour arrêter avant._`,
    )
  }

  /** .ai tapé par un contact : active l'IA dans sa discussion pour un temps limité (si tu l'as autorisé avec .publicai). */
  async function guestAi(a) {
    const { t, arg, say } = a
    if (!settings.get('publicAi')) return PASS
    const word = String(arg || '').trim()
    const until = settings.tempExpiry(t.ids)
    if (/^(off|non|no|stop|fin|arr[eê]t|d[eé]sactiver|couper)$/i.test(word)) {
      if (!until) return PASS
      settings.clearTemp(t.ids)
      bot.cancel(t.chat)
      return say('⛔ IA désactivée dans cette discussion.')
    }
    if (settings.isActive('ai', t.ids, { temp: false }) || settings.isActive('meai', t.ids)) return PASS // déjà activée par le propriétaire
    if (word && parseSwitch(word) !== true) {
      const minutes = parseDurationMinutes(word)
      if (minutes) return activateTemp(a, minutes)
    }
    if (until) return say(`🤖 L'IA est déjà active ici pour encore *${formatDuration(until - Date.now())}*.\n_${P}ai off pour l'arrêter._`)
    bot.setPending(a.pendingKey || a.menuChat, { step: 'tempai', target: t, perm: 'guest' })
    return say(
      `🤖 *Activer l'IA dans cette discussion*\n⏱️ Pendant combien de temps ? (maximum *${durationText(publicMax())}*)\nEx : *10 min* • *30* • *1h*\n\n_Réponds *0* pour annuler._`,
    )
  }

  // ---------- .program / .programai / .programs / .unprogram ----------

  const whenError = {
    format: "Je n'ai pas compris l'heure.",
    past: 'Cette date est déjà passée.',
    far: 'Trop loin dans le futur (maximum 1 an).',
    date: "Cette date n'existe pas.",
  }

  /** Premier pas : demande le message (ou la consigne pour l'IA). */
  async function programStart(a, kind) {
    const owner = a.perm === 'owner'
    if (!owner && !settings.get('publicProgram')) return PASS
    let dest = { jid: a.t.chat, label: '', here: true }
    const arg = String(a.arg || '').trim()
    if (owner && arg) {
      try {
        dest = await bot.agent.resolveRecipient(arg, { here: a.t.chat })
      } catch (err) {
        return a.say(`❌ ${err?.message || err}`)
      }
    }
    const destLabel = dest.here ? (a.t.self ? 'toi' : bot.label(a.t.chat)) : dest.label
    bot.setPending(a.pendingKey || a.menuChat, {
      step: kind === 'ai' ? 'proga_text' : 'prog_text',
      target: a.t,
      perm: a.perm,
      dest: dest.jid,
      destLabel,
    })
    const where = `📍 Destinataire : _${destLabel}_`
    if (kind === 'ai') {
      return a.say(
        `🤖 *Programmer une réponse de l'IA*\n${where}\n✍️ Que doit faire l'IA à l'heure choisie ? Donne-lui une consigne ou une demande.\nEx : « Souhaite-lui un bon anniversaire avec humour » • « Résume-moi l'actu du jour » • « .song bababoy »\n\n_Réponds *0* pour annuler._`,
      )
    }
    return a.say(`⏰ *Programmer un message*\n${where}\n✍️ Quel message veux-tu envoyer ? Écris-le tel qu'il doit arriver.\n\n_Réponds *0* pour annuler._`)
  }

  /** Deuxième pas : on a le texte, on demande l'heure. */
  async function programText(a, kind) {
    const body = String(a.arg || '').trim()
    const key = a.pendingKey || a.menuChat
    const step = kind === 'ai' ? 'proga_when' : 'prog_when'
    if (!body) {
      bot.setPending(key, { ...a.pending })
      return a.say('❌ Écris le message (ou *0* pour annuler).')
    }
    bot.setPending(key, { ...a.pending, step, body })
    return a.say(`⏰ *À quelle heure ?*\n${WHEN_HELP}\n_(fuseau ${bot.config?.timeZone || 'Europe/Paris'} • *0* pour annuler)_`)
  }

  /** Troisième pas : on a l'heure, on programme. */
  async function programWhen(a, kind) {
    const p = a.pending
    const key = a.pendingKey || a.menuChat
    const when = parseWhen(a.arg, { tz: bot.config?.timeZone || 'Europe/Paris' })
    if (!when.at) {
      bot.setPending(key, { ...p })
      return a.say(`❌ ${whenError[when.error] || whenError.format}\n${WHEN_HELP}`)
    }
    let job
    try {
      job = bot.scheduler.add({
        type: kind === 'ai' ? 'ai' : 'text',
        chat: p.dest,
        body: p.body,
        at: when.at,
        perm: p.perm,
        origin: p.target.chat,
        by: p.perm === 'owner' ? bot.ownerName() : bot.label(p.target.chat),
        name: p.dest === p.target.chat ? '' : p.destLabel,
      })
    } catch (err) {
      return a.say(`❌ Programmation impossible : ${err?.message || err}`)
    }
    return a.say(bot.agent.confirmation(job, p.destLabel || 'cette discussion'))
  }

  async function programsCmd(a) {
    const owner = a.perm === 'owner'
    if (!owner && !settings.get('publicProgram')) return PASS
    const jobs = bot.scheduler.list(owner ? {} : { origin: a.t.chat })
    if (!jobs.length) return a.say(`⏰ Aucune programmation en attente.\n👉 *${P}program* (message) • *${P}programai* (réponse de l'IA)`)
    const shown = jobs.slice(0, 30).map((j) => bot.scheduler.describe(j))
    return a.say(
      [`⏰ *Programmations en attente* (${jobs.length})`, '', ...shown, jobs.length > shown.length ? `… et ${jobs.length - shown.length} autres` : '', `🗑️ *${P}unprogram <n°>* pour annuler • *${P}unprogram all* pour tout annuler`]
        .filter((l) => l !== '')
        .join('\n'),
    )
  }

  async function unprogramCmd(a) {
    const owner = a.perm === 'owner'
    if (!owner && !settings.get('publicProgram')) return PASS
    const arg = String(a.arg || '').trim()
    const scope = owner ? {} : { origin: a.t.chat }
    if (!arg) return a.say(`🗑️ *${P}unprogram <n°>* annule une programmation (numéros : *${P}programs*) • *${P}unprogram all* les annule toutes.`)
    if (/^(all|tout|toutes)$/i.test(arg)) {
      const n = bot.scheduler.cancelAll(scope)
      return a.say(n ? `🗑️ ${n} programmation${n > 1 ? 's' : ''} annulée${n > 1 ? 's' : ''}.` : '⏰ Aucune programmation en attente.')
    }
    const job = bot.scheduler.cancel(arg, scope)
    return a.say(job ? `🗑️ Programmation n°${job.id} annulée.` : `❌ Aucune programmation n°${arg.replace(/^#/, '')} (voir *${P}programs*).`)
  }

  const programCmd = (a) => programStart(a, 'text')
  const programAiCmd = (a) => programStart(a, 'ai')

  async function groups({ arg, say, menuChat, pending }) {
    const a = String(arg || '').trim().toLowerCase()
    const describeMode = (v) => (v === 'all' ? 'à *tous* les messages' : 'seulement quand on te *mentionne* ou te répond')
    if (!a) return say(`👥 En groupe, je réponds ${describeMode(settings.get('groupMode'))}.\n👉 *${P}groupes tout* ou *${P}groupes mention*`)
    const map = { all: 'all', tout: 'all', tous: 'all', 1: 'all', mention: 'mention', mentions: 'mention', tag: 'mention', 2: 'mention' }
    const v = map[a]
    if (!v) {
      if (pending) bot.setPending(menuChat, { ...pending })
      return say('❌ Choisis *tout* (1) ou *mention* (2).')
    }
    settings.set('groupMode', v)
    return say(`👥 En groupe, je réponds maintenant ${describeMode(v)} ✅`)
  }

  // ---------- outils ----------

  async function resetMemory({ t, arg, say }) {
    if (/^(all|tout|toutes)$/i.test(String(arg || '').trim())) {
      memory.clearAll()
      return say('🧹 Mémoire de *toutes* les discussions effacée.')
    }
    for (const id of new Set([t.chat, ...t.ids])) memory.clear(id)
    return say('🧹 Mémoire de cette discussion effacée.')
  }

  async function test({ arg, say }) {
    if (!ai.client.configured) return say("❌ NVIDIA_API_KEY manquante : ajoute ta clé dans les secrets GitHub de ton dépôt (Settings → Secrets and variables → Actions).")
    const q = String(arg || '').trim()
    await say(`🧪 Test de *${settings.get('model')}*…`)
    const t0 = Date.now()
    const r = q ? await ai.ask(q, { ownerName: bot.ownerName() }) : await ai.test({ ownerName: bot.ownerName() })
    return say(`✅ Réponse en ${((Date.now() - t0) / 1000).toFixed(1)} s :\n\n${r.text}`, r.files)
  }

  async function ask({ t, arg, say, sayHere, ctx }) {
    const q = String(arg || '').trim()
    if (!q) return say(`❓ *${P}ask <question>* : l'IA répond directement dans cette discussion.`)
    await wa.presence(t.chat, 'composing')
    const gear = await bot.react(ctx, '⚙️')
    try {
      const r = await ai.ask(q, { ownerName: bot.ownerName() })
      return await (sayHere || say)(r.text, r.files)
    } finally {
      if (gear) await bot.react(ctx, '')
      await wa.presence(t.chat, 'paused')
    }
  }

  /**
   * .web [on/off] ou .web <question> : active/coupe la recherche Internet gratuite, ou cherche
   * tout de suite sur Internet puis fait répondre l'IA avec les résultats (tous les modèles, NVIDIA compris).
   */
  async function webCmd({ t, arg, say, sayHere, ctx }) {
    const a = String(arg || '').trim()
    const sw = parseSwitch(a)
    if (!a) {
      const on = !!settings.get('web')
      return say(
        `🔎 *Recherche Internet : ${on ? 'activée ✅' : 'désactivée ⛔'}*\n` +
          "L'IA cherche toute seule sur Internet (gratuit, sans clé, avec tous les modèles — chat et appels) dès qu'on lui demande une info récente ou précise.\n" +
          `👉 *${P}web on/off* pour activer ou couper • *${P}web <question>* pour chercher tout de suite`,
      )
    }
    if (sw !== null || /^(on|off|oui|non)$/i.test(a)) return webSwitch({ arg: a, say })
    await wa.presence(t.chat, 'composing')
    const gear = await bot.react(ctx, '🔎')
    try {
      await (sayHere || say)(`🔎 Je cherche « ${a.slice(0, 120)} »…`)
      let found
      try {
        found = await (ai.search || webSearch)(a, { limit: 5, pages: 2, log: bot.log })
      } catch (err) {
        return await (sayHere || say)(`❌ ${err?.message || 'Recherche Internet impossible.'}`)
      }
      const sources = found.results.slice(0, 4).map((r, i) => `${i + 1}. ${r.title}${r.url ? `\n${r.url}` : ''}`).join('\n')
      const prompt =
        `Question : ${a}\n\n` +
        `${formatSearchResults(found)}\n\n` +
        "Réponds à la question en t'appuyant sur ces résultats de recherche Internet, de façon claire et concise (mise en forme WhatsApp). Termine par « Sources : » avec les liens utiles (1 à 3). N'invente rien qui ne soit pas dans les résultats."
      const r = await ai.ask(prompt, { ownerName: bot.ownerName() })
      return await (sayHere || say)(`${r.text}\n\n_🔎 Recherche Internet (${found.provider})_`, r.files)
    } finally {
      if (gear) await bot.react(ctx, '')
      await wa.presence(t.chat, 'paused')
    }
  }

  /** .vision : l'IA regarde les images reçues (description par un modèle de vision). */
  async function vision({ arg, say }) {
    const a = String(arg || '').trim()
    const show = () => `👁️ Compréhension des médias (images, vidéos, audios) : *${settings.get('vision') ? 'activée ✅' : 'désactivée ⛔'}*\nIA de compréhension : *${settings.get('visionModel')}*`
    if (!a) {
      return say(`${show()}\n👉 *${P}vision on/off* • *${P}vision <modèle>* pour changer (il doit accepter les images) • *${P}vision reset*`)
    }
    const sw = parseSwitch(a)
    if (sw !== null) {
      settings.set('vision', sw)
      return say(`${show()}\n${sw ? "Quand tu me le demandes, l'IA de compréhension analyse les images, vidéos et audios reçus." : 'Les images, vidéos et audios reçus restent de simples « [image] » pour l’IA.'}`)
    }
    if (a.toLowerCase() === 'reset') {
      settings.update({ visionModel: DEFAULT_SETTINGS().visionModel, vision: true })
      return say(show())
    }
    let id = a
    if (!a.includes('/')) {
      const found = (await ai.client.listModels()).filter((m) => m.toLowerCase().includes(a.toLowerCase()))
      if (!found.length) return say(`🔎 Aucun modèle ne contient « ${a} ».`)
      if (found.length > 1) return say(`🔎 Plusieurs modèles correspondent :\n${found.slice(0, 15).map((m) => `- ${m}`).join('\n')}\n👉 *${P}vision <nom complet>*`)
      id = found[0]
    }
    settings.update({ visionModel: id, vision: true })
    return say(show())
  }

  async function session({ t, say }) {
    const id = wa.exportSession()
    const self = wa.selfJid()
    if (!id || !self) return say('❌ Aucune session active.')
    await wa.send(self, {
      text: '🔑 *Ton SESSION_ID* — garde-le secret, il donne accès à ton WhatsApp.\nColle-le dans le secret *SESSION_ID* de ton dépôt GitHub (message suivant) :',
    })
    await wa.send(self, { text: id })
    if (!t.self && !settings.get('discreet')) return say("🔑 Je t'ai envoyé ton SESSION_ID dans ta discussion perso (« Moi »).")
  }

  async function status({ say }) {
    const s = settings.all()
    const { ai: a, meai: m, aai: x, aicall: c } = bot.activeList()
    const st = wa.publicStatus()
    const liveCalls = bot.calls?.describeActive(null, true) || []
    return say(
      [
        `📊 *Statut de ${s.botName}*`,
        `- WhatsApp : ${st.connected ? 'connecté ✅' : st.status}${wa.me?.number ? ` (+${wa.me.number})` : ''}`,
        `- Modèle : ${s.model}`,
        `- Clé NVIDIA (chat) : ${ai.client.configured ? 'configurée ✅' : 'manquante ❌'}`,
        ...(bot.calls?.client?.providers
          ? [
              `- Appels gratuits (sans NVIDIA) : IA ${bot.calls.client.providers.zai?.configured ? 'Z.ai ✅' : 'Z.ai ❌'} • ${bot.calls.client.providers.gemini?.configured ? 'Gemini ✅' : 'Gemini ❌'} • écoute ${bot.calls.client.providers.groq?.configured ? 'Groq ✅' : 'Groq ❌'}`,
            ]
          : []),
        `- Discussions actives : ${a.length} assistant • ${m.length} à ta place • ${x.length} avec ${P}aai • ${c.length} appels IA`,
        `- Appels vocaux IA : ${bot.calls?.ready ? 'prêts ✅' : 'indisponibles ⚠️'}${liveCalls.length ? ` • ${liveCalls.length} en cours` : ''} • voix ${voicePreset(s.voice).emoji} ${voicePreset(s.voice).label}`,
        `- Conversations en mémoire : ${memory.count()}`,
        `- Stockage : ${bot.kv.kind === 'mongodb' ? 'MongoDB ✅' : 'fichier local (sans base de données : réglages remis à zéro à chaque redémarrage, la session revient grâce au SESSION_ID)'}`,
        `- En ligne depuis : ${formatDuration(Date.now() - bot.startedAt)}`,
        `- Musique/vidéo : ${mediaCmds.statusText()}`,
        `- Node ${process.version} • RAM ${Math.round(process.memoryUsage().rss / 1048576)} Mo`,
      ].join('\n'),
    )
  }

  async function showSettings({ say }) {
    const s = settings.all()
    return say(
      [
        '⚙️ *Réglages*',
        `- Nom du bot : ${s.botName}`,
        `- Ton prénom : ${s.ownerName || `_(profil WhatsApp : ${wa.me?.name || '?'})_`}`,
        `- Modèle : ${s.model}`,
        `- Vision (images) : ${s.vision ? s.visionModel : 'désactivée'}`,
        `- Personnalité : ${s.personality}`,
        `- Consignes perso : ${s.customPrompt ? (s.customPrompt.length > 200 ? `${s.customPrompt.slice(0, 200)}… (${s.customPrompt.length} caractères)` : s.customPrompt) : '_aucune_'}`,
        `- Lecture des fichiers : ${s.docs ? 'oui' : 'non'}`,
        `- Recherche Internet : ${s.web !== false ? 'oui (gratuite, tous les modèles, chat et appels)' : 'non'}`,
        `- Contacts : .ai ${s.publicAi ? `oui (max ${durationText(Math.min(PUBLIC_AI_HARD_MAX, s.publicAiMax || 60))})` : 'non'} • .program ${s.publicProgram ? 'oui' : 'non'}`,
        `- Température : ${s.temperature}`,
        `- Longueur max : ${tokensText(s.maxTokens)}`,
        `- Mémoire : ${s.memory} messages`,
        `- Délai : ${s.replyDelay} s`,
        `- Groupes : ${s.groupMode === 'all' ? 'répond à tout' : 'seulement si mentionné'}`,
        `- Signature : ${s.signature ? 'oui' : 'non'}`,
        `- Mode discret : ${s.discreet ? 'oui' : 'non'}`,
        `- Mode réflexion : ${s.reasoning ? 'oui' : 'non'}`,
        `- Raisonnement en direct : ${s.liveThinking ? 'oui' : 'non'}`,
        `- Génération d'images / vidéos : ${s.generation ? 'oui' : 'non'}`,
        `- IA de compréhension (audio / vidéo / image) : ${s.visionModel}`,
        `- Voix de l'IA au téléphone : ${voicePreset(s.voice).emoji} ${voicePreset(s.voice).label} (${P}voix pour changer)`,
        `- Modèle des appels vocaux : ${s.callModel ? `\`${s.callModel}\`` : 'comme le chat'} (${P}modelappel)`,
        `- Appels IA : ${bot.calls?.ready ? 'prêts ✅' : 'indisponibles ⚠️'} • ${P}autoaicall dans une discussion, ${P}aicall pour appeler`,
        `- Transcription des appels dans « Moi » : ${s.callTranscript ? 'oui' : 'non'} (${P}transcription)`,
        `- Notes vocales en réponse : ${{ off: 'non', auto: 'auto (quand on t\'envoie une note vocale)', on: 'oui' }[s.voiceReply] || 'non'} (${P}vocal)`,
        `- Écoute des notes vocales reçues : ${s.voiceNotes !== false ? 'oui' : 'non'} (${P}ecoute)`,
        `- Plage silencieuse (mode nuit) : ${s.quietHours || 'non'} (${P}nuit)`,
        `- Préfixe des commandes : ${P}`,
      ].join('\n'),
    )
  }

  async function factoryReset({ say }) {
    settings.reset()
    return say('♻️ Réglages remis par défaut (les discussions actives sont conservées).')
  }

  async function ping({ say }) {
    return say(`🏓 Pong ! En ligne depuis ${formatDuration(Date.now() - bot.startedAt)}.`)
  }

  // ---------- aide ----------

  // Une entrée par commande : résumé pour .help, détail et exemples pour .help <commande>
  const HELP_CATS = [
    ['ia', '🤖 IA dans une discussion'],
    ['appels', '📞 Appels vocaux IA'],
    ['modele', '🧠 Modèle & capacités'],
    ['perso', '🎨 Personnalisation'],
    ['reglages', '⚙️ Réglages'],
    ['media', '🎵 Musique & vidéos (ouvert à tous)'],
    ['prog', '⏰ Programmation (ouvert à tous)'],
    ['compte', '🔑 Compte'],
    ['outils', '🧰 Petits outils'],
  ]
  const HELP = [
    { cat: 'outils', cmd: 'calc', args: '<expression>', short: 'calculatrice rapide', detail: 'Calcule une expression mathématique (+ - * / parenthèses, % = modulo).', examples: ['calc 17*23', 'calc (5+3)/2'] },
    { cat: 'outils', cmd: 'de', args: '[faces]', short: 'lance un dé (6 faces par défaut)', detail: 'Lance un dé. Précise le nombre de faces si tu veux (2 à 1000).', examples: ['de', 'de 20'] },
    { cat: 'outils', cmd: 'pile', args: '', short: 'pile ou face', detail: 'Tire à pile ou face.', examples: ['pile'] },
    { cat: 'outils', cmd: '8ball', args: '<question>', short: 'la boule magique répond', detail: 'Pose une question fermée, la boule magique te répond.', examples: ['8ball Je vais réussir ?'] },
    { cat: 'outils', cmd: 'choix', args: '<a ou b ou c>', short: 'choisit au hasard pour toi', detail: 'Donne plusieurs options séparées par « ou » ou des virgules : le bot choisit.', examples: ['choix pizza ou tacos', 'choix film, série, jeu'] },
    { cat: 'outils', cmd: 'citation', args: '', short: 'une citation au hasard', detail: 'Envoie une citation inspirante au hasard.', examples: ['citation'] },
    { cat: 'outils', cmd: 'heure', args: '', short: 'date et heure actuelles', detail: 'Date et heure dans ton fuseau (TIME_ZONE).', examples: ['heure'] },
    { cat: 'ia', cmd: 'ai', args: '[on/off]', short: "l'IA répond aux messages reçus ici", detail: "L'assistant IA répond aux messages reçus dans cette discussion, en se présentant comme ton assistant. Dans « Moi », c'est ton IA privée.", examples: ['ai', 'ai off'] },
    { cat: 'ia', cmd: 'meai', args: '[on/off]', short: "l'IA répond à ta place, avec ton style", detail: "L'IA répond comme toi, en imitant ton style. Si tu réponds toi-même avant elle, elle se tait. Remplace .ai dans cette discussion.", examples: ['meai', 'meai off'] },
    { cat: 'ia', cmd: 'publicai', args: '[on/off/durée max]', short: "un contact peut écrire .ai (1 h max)", detail: "Si c'est activé, quelqu'un qui t'écrit .ai dans une discussion où l'IA est coupée peut l'activer lui-même pour la durée qu'il choisit (10 min, 30 min, 1h…) : jamais plus de 60 minutes. Il peut l'arrêter avec .ai off. Tu peux régler la durée maximale (en minutes).", examples: ['publicai on', 'publicai 30', 'publicai off'] },
    { cat: 'ia', cmd: 'aai', args: '[on/off]', short: "l'IA te répond aussi ici", detail: "L'IA répond aussi à TES messages dans cette discussion (privée ou groupe), en les citant. Il faut d'abord .ai ou .meai.", examples: ['aai', 'aai off'] },
    { cat: 'ia', cmd: 'stop', short: "coupe l'IA dans cette discussion", detail: 'Désactive .ai, .meai, .aai et .autoaicall dans cette discussion (et raccroche un appel IA en cours ici).' },
    { cat: 'ia', cmd: 'stopall', short: "coupe l'IA partout", detail: "Désactive l'IA dans toutes les discussions (et raccroche tous les appels IA)." },
    { cat: 'ia', cmd: 'actifs', short: "discussions où l'IA est active" },
    { cat: 'ia', cmd: 'ask', args: '<question>', short: 'question directe, réponse ici', detail: "L'IA répond à ta question directement dans cette discussion (visible par tous). Elle peut aussi envoyer un fichier.", examples: ['ask résume la Révolution française', 'ask fais-moi un CV en page html'] },
    { cat: 'ia', cmd: 'web', args: '[question]', short: 'recherche Internet gratuite', detail: "L'IA cherche sur Internet (gratuit, sans clé) pour les infos récentes : actualité, météo, score, prix, horaire… Avec tous les modèles (NVIDIA compris) et pendant les appels. *web on/off* active ou coupe, *web <question>* cherche tout de suite avec les sources.", examples: ['web météo Paris demain', 'web off'] },
    { cat: 'ia', cmd: 'reset', args: '[tout]', short: 'efface la mémoire de cette discussion', detail: "L'IA oublie la conversation ici ; *tout* : dans toutes les discussions.", examples: ['reset', 'reset tout'] },
    {
      cat: 'appels',
      cmd: 'autoaicall',
      args: '[on/off]',
      short: "l'IA répond aux appels entrants ici",
      detail:
        "Vrai appel WhatsApp (pas de lien) : quand ce contact t'appelle, l'IA décroche à ta place et parle avec la voix choisie (Piper, gratuite). À activer dans la discussion privée du contact. Le bot doit rester en ligne pendant l'appel (max 20 min) ; ton téléphone ne sonne plus quand l'IA décroche. Le bot te résume l'appel et sa transcription dans « Moi » (désactivable avec .transcription off). L'interlocuteur peut couper la parole à l'IA.",
      examples: ['autoaicall', 'autoaicall off'],
    },
    {
      cat: 'appels',
      cmd: 'aicall',
      args: '[numéro|nom|stop|quand]',
      short: 'appelle à la voix (ou programme un appel)',
      detail:
        "L'IA appelle et parle à la voix (voix choisie avec .voix, réponse instantanée, elle comprend la conversation et se tait si on lui coupe la parole).\n• Dans une discussion avec un contact : *.aicall* tout court l'appelle.\n• Depuis « Moi » (ou partout) : *.aicall +33612345678* ou le nom d'un contact connu.\n• Appel programmé : *.aicall +33612345678 à 18h* (ou *demain 9h*, *dans 2h*) ; dans la discussion du contact, *.aicall à 18h* suffit.\n• *.aicall statut* : appels en cours • *.aicall stop* : raccrocher.\nPendant l'appel, dis à voix haute « cherche sur Internet… » pour une recherche, ou « raccroche » pour terminer.\nLa personne appelée doit décrocher sur son téléphone (max 45 s). Le tout premier appel télécharge la voix et l'écoute (1-2 min). À la fin, le bot t'envoie le résumé et la transcription dans « Moi » (.transcription off pour couper).",
      examples: ['aicall', 'aicall +33612345678', 'aicall +33612345678 à 18h', 'aicall stop'],
    },
    {
      cat: 'appels',
      cmd: 'voix',
      args: '[nom]',
      short: "voix de l'IA au téléphone",
      detail:
        'Choisit la voix de l\'IA au téléphone : femme, homme, femme-2, homme-2, alien, robot, chipmunk (voix aiguë), demon. Tape .voix pour voir la liste numérotée, puis .voix <numéro ou nom>. Toutes les voix sont françaises, gratuites et illimitées (synthèse Piper hors ligne).',
      examples: ['voix', 'voix 2', 'voix alien', 'voix robot'],
    },
    {
      cat: 'appels',
      cmd: 'transcription',
      args: '[on/off]',
      short: 'transcription des appels',
      detail:
        "À la fin de chaque appel IA (reçu ou passé), le bot t'envoie dans « Moi » ce que l'interlocuteur a dit et ce que l'IA a répondu, en plus du résumé. Activé par défaut ; désactivable avec .transcription off.",
      examples: ['transcription', 'transcription off', 'transcription on'],
    },
    {
      cat: 'ia',
      cmd: 'vocal',
      args: '[off/auto/on/test]',
      short: 'réponses en note vocale',
      detail:
        "L'IA répond par une vraie note vocale WhatsApp (voix Piper gratuite, la même que celle des appels : .voix pour la choisir). *vocal auto* : note vocale quand la dernière demande est une note vocale ; *vocal on* : toujours en vocal (si la réponse dépasse ~900 caractères ou contient un fichier, elle part en texte) ; *vocal off* : toujours en texte. *vocal test* envoie un exemple.",
      examples: ['vocal auto', 'vocal on', 'vocal test', 'vocal off'],
    },
    {
      cat: 'ia',
      cmd: 'ecoute',
      args: '[on/off]',
      short: 'transcrit les notes vocales',
      detail:
        "Les notes vocales reçues (dans une discussion où l'IA est active) sont transcrites automatiquement — Groq Whisper, sinon Gemini, sinon whisper.cpp hors ligne — pour que l'IA les comprenne et y réponde. La transcription remplace la note vocale dans la mémoire de la discussion. *ecoute off* coupe l'écoute.",
      examples: ['ecoute', 'ecoute off', 'ecoute on'],
    },
    {
      cat: 'reglages',
      cmd: 'nuit',
      args: '[plage|off]',
      short: 'plage silencieuse (mode nuit)',
      detail:
        "Pendant la plage horaire indiquée (heure locale, ex. *22h-8h*, *23h30-7h*, *minuit-8h*), l'IA ne répond plus aux messages et ne décroche plus aux appels entrants : ton téléphone sonne normalement. Les messages restent en mémoire. *nuit off* désactive la plage.",
      examples: ['nuit 22h-8h', 'nuit 23h30-7h', 'nuit off'],
    },
    {
      cat: 'appels',
      cmd: 'modelappel',
      args: '[modèle|auto]',
      short: 'modèle rapide des appels',
      detail:
        "Pendant les appels, l'IA utilise un modèle rapide à part (réponses courtes et immédiates) pour ne pas faire attendre l'interlocuteur. Tape .modelappel pour voir le modèle actuel et les modèles conseillés, .modelappel <nom> pour le changer, .modelappel auto pour reprendre le modèle du chat. Si le modèle choisi n'est pas accessible, l'appel bascule tout seul sur le modèle habituel.",
      examples: ['modelappel', 'modelappel zai/glm-4.7-flash', 'modelappel gemini/gemini-3.5-flash-lite', 'modelappel auto'],
    },
    { cat: 'modele', cmd: 'models', args: '[page ou mot]', short: 'liste des modèles NVIDIA', detail: 'Liste des modèles NVIDIA par pages de 15, ou recherche par mot.', examples: ['models', 'models 2', 'models llama'] },
    { cat: 'modele', cmd: 'model', args: '<numéro ou nom>', short: 'choisir le modèle', detail: "Change le modèle de l'IA. Il est testé tout de suite ; s'il ne marche pas, l'ancien revient.", examples: ['model 3', 'model deepseek'] },
    { cat: 'modele', cmd: 'vision', args: '[on/off ou modèle]', short: 'comprend images, vidéos et audios', detail: "Quand on envoie une photo, un modèle de vision la décrit à l'IA, qui peut y réagir et s'en souvenir. *vision <modèle>* change ce modèle, *vision reset* remet celui par défaut.", examples: ['vision', 'vision off', 'vision llama-3.2-90b-vision'] },
    { cat: 'modele', cmd: 'reflexion', args: '[on/off]', short: 'réfléchir avant de répondre (plus lent)', detail: 'Les modèles compatibles réfléchissent avant de répondre : plus lent, parfois plus juste.' },
    { cat: 'modele', cmd: 'pensee', args: '[on/off]', short: "raisonnement de l'IA en direct", detail: "Pendant que l'IA réfléchit, son raisonnement apparaît dans un message qui se modifie en temps réel ; il est supprimé dès que la réponse est envoyée. Activé par défaut (le modèle réfléchit avant chaque réponse). Jamais utilisé en .meai.", examples: ['pensee off', 'pensee on'] },
    { cat: 'modele', cmd: 'generation', args: '[on/off]', short: "génère images et vidéos", detail: "Demande « génère-moi une vidéo de… » ou « dessine-moi… » : l'IA par défaut comprend, rédige le prompt, puis l'IA de génération (NVIDIA Cosmos3 Nano) envoie l'image ou la vidéo. Pour comprendre un audio / une vidéo / une image reçue, il suffit de poser la question : l'IA par défaut passe le prompt à l'IA de compréhension (Nemotron 3 Nano Omni) qui répond.", examples: ['generation off', 'generation on'] },
    { cat: 'modele', cmd: 'test', args: '[question]', short: "tester l'IA et son temps de réponse", examples: ['test', 'test Combien font 17 × 23 ?'] },
    { cat: 'perso', cmd: 'perso', args: '<texte>', short: "personnalité de l'IA", examples: ['perso sarcastique mais bienveillant', 'perso reset'] },
    { cat: 'perso', cmd: 'prompt', args: '<texte>', short: "consignes perso (style, identité…)", examples: ['prompt Je suis étudiant à Lyon, tutoie tout le monde', 'prompt reset'] },
    { cat: 'perso', cmd: 'owner', args: '<prénom>', short: "ton prénom, utilisé par l'IA", examples: ['owner Alex'] },
    { cat: 'perso', cmd: 'nom', args: '<nom>', short: 'nom du bot', examples: ['nom Nova'] },
    { cat: 'reglages', cmd: 'temp', args: '<0-2>', short: 'créativité des réponses', detail: '0 = précis et constant • 0.7 = équilibré • 1.2+ = très créatif.', examples: ['temp 0.7'] },
    { cat: 'reglages', cmd: 'tokens', args: '<64-8192 ou illimite>', short: 'longueur max des réponses', detail: "1 token ≈ 0,75 mot. *illimite* (ou 0) : plus de limite, le modèle s'arrête à sa propre limite et les longues réponses arrivent en plusieurs messages. Augmente-la pour les gros fichiers.", examples: ['tokens 2048', 'tokens illimite'] },
    { cat: 'reglages', cmd: 'memoire', args: '<2-500>', short: 'messages retenus par discussion', examples: ['memoire 30'] },
    { cat: 'reglages', cmd: 'delai', args: '<0-120>', short: "secondes d'attente avant de répondre", detail: "J'attends ce délai pour regrouper les messages envoyés à la suite.", examples: ['delai 5'] },
    { cat: 'reglages', cmd: 'groupes', args: 'tout/mention', short: 'en groupe : tout, ou si mentionné', examples: ['groupes mention'] },
    { cat: 'reglages', cmd: 'discret', args: '[on/off]', short: 'efface tes commandes et répond dans « Moi »' },
    { cat: 'reglages', cmd: 'fichiers', args: '[on/off]', short: "l'IA lit les fichiers reçus", detail: "L'IA lit le contenu des fichiers reçus : PDF, Word, Excel, PowerPoint, .txt, .md, .env, .json, code, archives .zip… (et regarde les images). Plusieurs fichiers à la suite sont lus ensemble.", examples: ['fichiers off'] },
    { cat: 'reglages', cmd: 'progpublic', args: '[on/off]', short: 'contacts : .program / .programai' },
    { cat: 'reglages', cmd: 'signature', args: '[on/off]', short: "signe les réponses" },
    { cat: 'reglages', cmd: 'reglages', short: 'voir tous les réglages' },
    { cat: 'reglages', cmd: 'reinit', short: 'remettre les réglages par défaut', detail: 'Les discussions actives sont conservées.' },
    { cat: 'media', cmd: 'song', args: '<titre ou lien>', short: 'musique : MP3 ou audio WhatsApp', detail: 'Envoie la miniature, puis réponds :\n*1* → MP3 (fichier, avec pochette et titre)\n*2* → audio WhatsApp (lecteur dans la discussion)\n*3* → *les 2 en même temps* (MP3 + audio WhatsApp, téléchargés une seule fois)\n*0* annule. Tu peux répondre en citant la miniature. Marche aussi avec un lien (YouTube, TikTok, SoundCloud…). Tes contacts peuvent aussi l’utiliser.', examples: ['song bababoy', 'song https://youtu.be/xxxxxxxxxxx'] },
    { cat: 'media', cmd: 'video', args: '<titre ou lien>', short: 'vidéo : MP4 ou vidéo WhatsApp', detail: 'Envoie la miniature, puis réponds :\n*1* → MP4 (fichier)\n*2* → vidéo WhatsApp (lecture directe, 480p max)\n*3* → *les 2 en même temps* (MP4 + vidéo WhatsApp, téléchargés une seule fois)\n*0* annule. Tu peux répondre en citant la miniature. Marche aussi avec un lien (YouTube, TikTok, Instagram…). Tes contacts peuvent aussi l’utiliser.', examples: ['video daft punk around the world', 'video https://youtu.be/xxxxxxxxxxx'] },
    { cat: 'media', cmd: 'ytcookies', args: '[test/reset]', short: 'compte YouTube pour .song/.video', detail: "Si YouTube bloque le serveur (« confirme que tu n'es pas un robot »), connecte ton compte : envoie un *cookies.txt* ici avec la légende .ytcookies (exporté depuis une fenêtre privée). Les cookies sont ensuite renouvelés et sauvegardés automatiquement, testés toutes les 12 h, et tu es prévenu s'ils expirent. *test* vérifie, *reset* déconnecte.", examples: ['ytcookies', 'ytcookies test', 'ytcookies reset'] },
    { cat: 'prog', cmd: 'program', args: '[numéro]', short: 'programmer un message à une heure précise', detail: "Le bot te demande le message, puis l'heure (ex : 16h30, demain 9h, dans 2h, vendredi 18h, 25/12 à 10h). Il l'envoie tout seul à l'heure dite, dans la discussion. Toi seul peux ajouter un numéro pour écrire à quelqu'un d'autre.", examples: ['program', 'program +33612345678'] },
    { cat: 'prog', cmd: 'programai', args: '[numéro]', short: "programmer une réponse de l'IA", detail: "Comme .program, mais tu donnes une consigne ou une demande : à l'heure dite, l'IA rédige elle-même sa réponse (ou lance une commande) et l'envoie.", examples: ['programai', 'programai +33612345678'] },
    { cat: 'prog', cmd: 'programs', short: 'programmations en attente' },
    { cat: 'prog', cmd: 'unprogram', args: '<n° ou all>', short: 'annuler une programmation', examples: ['unprogram a1b2', 'unprogram all'] },
    { cat: 'compte', cmd: 'statut', short: 'état du bot' },
    { cat: 'compte', cmd: 'session', short: 'ton SESSION_ID dans « Moi »', detail: 'Garde-le secret : il donne accès à ton WhatsApp.' },
    { cat: 'compte', cmd: 'ping', short: 'vérifier que le bot répond' },
    { cat: 'compte', cmd: 'menu', short: 'menu numéroté (tout régler)' },
    { cat: 'compte', cmd: 'help', args: '[commande]', short: "aide, ou détail d'une commande", examples: ['help', 'help tokens'] },
  ]
  const usage = (h) => `*${P}${h.cmd}*${h.args ? ` ${h.args}` : ''}`

  /** .help <commande> : détail, exemples et autres noms d'une commande. */
  function commandHelp(query) {
    const name = query.startsWith(P) ? query.slice(P.length) : query
    const fn = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null
    const entry = fn && HELP.find((h) => COMMANDS[h.cmd] === fn)
    if (!entry) {
      const close = HELP.filter((h) => name && (h.cmd.includes(name) || name.includes(h.cmd))).map((h) => `*${P}${h.cmd}*`)
      return `❓ Je ne connais pas « ${query} ».${close.length ? ` Tu cherches peut-être ${close.slice(0, 3).join(', ')} ?` : ''}\n👉 *${P}help* pour toutes les commandes.`
    }
    const aliases = Object.keys(COMMANDS).filter((k) => k !== entry.cmd && COMMANDS[k] === fn)
    const detail = entry.detail || `${entry.short.charAt(0).toUpperCase()}${entry.short.slice(1)}.`
    return [
      `📖 ${usage(entry)}`,
      detail,
      entry.examples?.length ? `\n*Exemples*\n${entry.examples.map((e) => `- ${P}${e}`).join('\n')}` : '',
      aliases.length ? `\n_Autres noms : ${aliases.map((x) => P + x).join(', ')}_` : '',
    ]
      .filter(Boolean)
      .join('\n')
  }

  /** .help : toutes les commandes par thème ; .help <commande> : le détail. */
  async function commandList({ arg, say }) {
    const query = String(arg || '').trim().toLowerCase()
    if (query) return say(commandHelp(query))
    const lines = [`📖 *Aide de ${settings.get('botName')}*`, `_Réservé à toi, sauf 🎵 ⏰${settings.get('publicAi') ? ` et *${P}ai* (activation temporaire par tes contacts)` : ''}._`]
    for (const [cat, title] of HELP_CATS) {
      lines.push('', `*${title}*`, ...HELP.filter((h) => h.cat === cat).map((h) => `${usage(h)} — ${h.short}`))
    }
    lines.push(
      '',
      '💡 *Bon à savoir*',
      settings.get('vision')
        ? "- Envoie une photo, vidéo ou vocal avec ta question : l'IA de compréhension répond. Demande une image ou une vidéo : l'IA de génération l'envoie."
        : `- La vision est coupée : *${P}vision on* pour que l'IA voie les photos.`,
      `- *${P}song* / *${P}video* : réponds *1* (fichier), *2* (WhatsApp) ou *3* (les deux en même temps).`,
      "- Demande un fichier (.html, .txt, .csv…) : l'IA l'envoie en pièce jointe.",
      "- Envoie-lui des fichiers (PDF, Word, .md, .env, zip…) et plusieurs images à la fois : elle les lit.",
      "- Demande-lui de faire des commandes (« télécharge cette vidéo… ») ou de programmer un message (« demain 16h, écris à Valentin +33… : salut »).",
      `- *${P}help <commande>* : détail et exemples (ex : *${P}help tokens*).`,
      `- *${P}menu* : tout régler en répondant par des numéros.`,
    )
    return say(lines.join('\n'))
  }

  // ---------- menu numéroté ----------

  const ZERO_IS_VALUE = new Set(['temp', 'delai', 'tokens']) // étapes où « 0 » est une vraie valeur (tokens : 0 = illimité)
  const CANCEL = /^(annuler|cancel|x)$/i
  const yes = (v) => (v ? '✅' : '⛔')
  const cut = (s, n = 28) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s))
  const onOff = (v) => (v ? 'activé' : 'désactivé')

  /** Question d'une option du menu : la réponse revient dans STEPS[step], puis le menu se rouvre. */
  function askFor(a, step, text) {
    bot.setPending(a.menuChat, { step, target: a.t, menu: true })
    return a.say(`${text}\n\n_Réponds *${ZERO_IS_VALUE.has(step) ? 'annuler' : '0'}* pour revenir au menu._`)
  }

  async function chooseModel(a) {
    const list = await ai.client.listModels()
    modelList = list
    bot.setPending(a.menuChat, { step: 'model', target: a.t, page: 1, list, query: '', menu: true })
    return a.say(renderModelPage(list, 1, '', MODEL_FOOTER))
  }

  // Les numéros suivent l'ordre d'affichage ; value = état actuel montré dans le menu
  const MENU_SECTIONS = [
    [
      '🤖 IA dans cette discussion',
      [
        { icon: '🤖', label: 'Assistant IA', value: (t) => yes(settings.isActive('ai', t.ids)), run: (a) => toggleMode(a, 'ai') },
        { icon: '🪞', label: 'Répondre à ma place', value: (t) => yes(settings.isActive('meai', t.ids)), run: (a) => toggleMode(a, 'meai') },
        { icon: '🙋', label: 'Me répondre aussi', value: (t) => yes(settings.isActive('aai', t.ids)), run: toggleAai },
        { icon: '🛑', label: "Couper l'IA ici", run: stopHere },
        {
          icon: '📋',
          label: 'Discussions actives',
          value: () => {
            const { ai: x, meai: y } = bot.activeList()
            return String(new Set([...x, ...y]).size)
          },
          run: listActive,
        },
      ],
    ],
    [
      '🧠 Intelligence',
      [
        { icon: '🧠', label: 'Modèle', value: () => `_${cut(String(settings.get('model')).split('/').pop(), 32)}_`, run: chooseModel },
        {
          icon: '👁️',
          label: 'Vision des images',
          value: () => yes(settings.get('vision')),
          run: (a) =>
            askFor(
              a,
              'vision',
              `👁️ Vision : *${onOff(settings.get('vision'))}* • modèle : *${settings.get('visionModel')}*\n\n*1.* Activer\n*2.* Désactiver\n*3.* Modèle par défaut\nOu envoie le nom d'un modèle qui accepte les images (ex : llama-3.2-90b-vision).`,
            ),
        },
        { icon: '💭', label: 'Mode réflexion', value: () => yes(settings.get('reasoning')), run: reasoning },
        { icon: '🧪', label: "Tester l'IA", run: test },
      ],
    ],
    [
      '🎨 Personnalisation',
      [
        {
          icon: '🎭',
          label: 'Personnalité',
          value: () => `_${cut(settings.get('personality'))}_`,
          run: (a) => askFor(a, 'perso', `🎭 Personnalité actuelle : _${settings.get('personality')}_\n\nEnvoie la nouvelle personnalité (ex : « sarcastique mais bienveillant »), ou *reset*.`),
        },
        {
          icon: '📝',
          label: 'Consignes perso',
          value: () => (settings.get('customPrompt') ? `_${cut(settings.get('customPrompt'))}_` : '_aucune_'),
          run: (a) => {
            const current = settings.get('customPrompt')
            return askFor(a, 'prompt', `📝 Consignes actuelles : ${current ? `_${promptPreview(current)}` : '_aucune_'}\n\nEnvoie tes consignes (ex : « Je suis étudiant à Lyon, tutoie tout le monde »), sans limite de longueur. *+texte* ajoute à la suite, *reset* efface.`)
          },
        },
        {
          icon: '👤',
          label: 'Ton prénom',
          value: () => `_${bot.ownerName() || '?'}_`,
          run: (a) => askFor(a, 'owner', `👤 Prénom actuel : *${bot.ownerName() || '?'}*\n\nEnvoie ton prénom (l'IA l'utilise pour parler de toi et à ta place).`),
        },
        {
          icon: '🏷️',
          label: 'Nom du bot',
          value: () => `_${settings.get('botName')}_`,
          run: (a) => askFor(a, 'nom', `🏷️ Nom actuel du bot : *${settings.get('botName')}*\n\nEnvoie le nouveau nom.`),
        },
      ],
    ],
    [
      '⚙️ Réglages',
      [
        {
          icon: '🌡️',
          label: 'Créativité',
          value: () => `_${settings.get('temperature')}_`,
          run: (a) => askFor(a, 'temp', `🌡️ Température actuelle : *${settings.get('temperature')}*\n\nEnvoie un nombre entre 0 et 2 (0 = précis • 0.7 = équilibré • 1.2 = très créatif).`),
        },
        {
          icon: '📏',
          label: 'Longueur max',
          value: () => `_${tokensText(settings.get('maxTokens'))}_`,
          run: (a) =>
            askFor(a, 'tokens', `📏 Longueur max actuelle : *${tokensText(settings.get('maxTokens'))}*\n\nEnvoie un nombre entre 64 et 8192 (1 token ≈ 0,75 mot), ou *illimite* (ou *0*) pour ne plus limiter.`),
        },
        {
          icon: '🧩',
          label: 'Mémoire',
          value: () => `_${settings.get('memory')} messages_`,
          run: (a) => askFor(a, 'memoire', `🧩 Mémoire actuelle : *${settings.get('memory')} messages*\n\nEnvoie un nombre entre 2 et 500.`),
        },
        {
          icon: '⏱️',
          label: 'Délai avant réponse',
          value: () => `_${settings.get('replyDelay')} s_`,
          run: (a) => askFor(a, 'delai', `⏱️ Délai actuel : *${settings.get('replyDelay')} s*\n\nEnvoie un nombre de secondes entre 0 et 120.`),
        },
        {
          icon: '👥',
          label: 'En groupe',
          value: () => (settings.get('groupMode') === 'all' ? '_répond à tout_' : '_si mentionné_'),
          run: (a) =>
            askFor(
              a,
              'groupes',
              `👥 En groupe, je réponds actuellement ${settings.get('groupMode') === 'all' ? 'à *tous* les messages' : 'seulement quand on te *mentionne*'}.\n\n*1.* Répondre à tous les messages\n*2.* Seulement quand on te mentionne ou te répond`,
            ),
        },
        {
          icon: '🕶️',
          label: 'Discret / signature',
          value: () => `${yes(settings.get('discreet'))} / ${yes(settings.get('signature'))}`,
          run: (a) =>
            askFor(
              a,
              'discret',
              `🕶️ Mode discret : *${onOff(settings.get('discreet'))}* • ✍️ Signature : *${onOff(settings.get('signature'))}*\n\n*1.* Activer le mode discret\n*2.* Désactiver le mode discret\n*3.* Activer la signature\n*4.* Désactiver la signature`,
            ),
        },
      ],
    ],
    [
      '🔧 Outils',
      [
        { icon: '🧹', label: 'Effacer la mémoire ici', run: resetMemory },
        {
          icon: '📊',
          label: 'Statut & SESSION_ID',
          run: async (a) => {
            await status(a)
            return session(a)
          },
        },
        {
          icon: '🌐',
          label: 'Contacts & fichiers',
          value: () => `${yes(settings.get('publicAi'))} .ai • ${yes(settings.get('publicProgram'))} .program • ${yes(settings.get('docs'))} fichiers • ${yes(settings.get('web'))} web`,
          run: (a) =>
            askFor(
              a,
              'contacts',
              `🌐 *Contacts & fichiers*\n- *.ai* par les contacts : ${onOff(settings.get('publicAi'))} (max ${durationText(publicMax())})\n- *.program* par les contacts : ${onOff(settings.get('publicProgram'))}\n- Lecture des fichiers : ${onOff(settings.get('docs'))}\n- Recherche Internet : ${onOff(settings.get('web'))}\n\n*1.* Contacts : activer .ai\n*2.* Contacts : désactiver .ai\n*3.* Durée max de .ai : 15 min\n*4.* Durée max de .ai : 30 min\n*5.* Durée max de .ai : 1 h\n*6.* Activer .program pour les contacts\n*7.* Désactiver .program pour les contacts\n*8.* Activer la lecture des fichiers\n*9.* Désactiver la lecture des fichiers\n*10.* Activer la recherche Internet\n*11.* Désactiver la recherche Internet`,
            ),
        },
      ],
    ],
    [
      '🛰️ IA spécialisées',
      [
        { icon: '💭', label: 'Raisonnement en direct', value: () => yes(settings.get('liveThinking')), run: liveThinking },
        { icon: '🎬', label: 'Génération image / vidéo', value: () => yes(settings.get('generation')), run: generation },
      ],
    ],
    [
      '📞 Appels vocaux IA',
      [
        {
          icon: '📞',
          label: 'Répondre aux appels',
          value: (t) => (t.self ? '_—_' : t.isGroup ? '_en privé_' : yes(settings.isCallEnabled(t.ids))),
          run: autoAiCall,
        },
        {
          icon: '🗣️',
          label: "Voix de l'IA au téléphone",
          value: () => `${voicePreset(settings.get('voice')).emoji} _${voicePreset(settings.get('voice')).label}_`,
          run: (a) =>
            askFor(
              a,
              'voix',
              [
                `🗣️ Voix actuelle : ${voicePreset(settings.get('voice')).emoji} *${voicePreset(settings.get('voice')).label}*`,
                '',
                ...voiceList().map((v, i) => `*${i + 1}.* ${v.emoji} ${v.label}${v.key === voiceKey(settings.get('voice')) ? ' ✅' : ''}`),
                '',
                'Réponds avec le *numéro* ou le *nom* de la voix.',
              ].join('\n'),
            ),
        },
        {
          icon: '📝',
          label: 'Transcription des appels dans « Moi »',
          value: () => yes(settings.get('callTranscript')),
          run: callTranscriptCmd,
        },
        {
          icon: '⚡',
          label: 'Modèle rapide des appels',
          value: () => (settings.get('callModel') ? `_${String(settings.get('callModel')).split('/').pop()}_` : '_comme le chat_'),
          run: modelCallCmd,
        },
      ],
    ],
    [
      '🎙️ Notes vocales & nuit',
      [
        {
          icon: '🎙️',
          label: 'Notes vocales en réponse',
          value: () => ({ off: '_non_', auto: '_auto_', on: '_oui_' }[settings.get('voiceReply')] || '_non_'),
          run: (a) =>
            askFor(
              a,
              'vocal',
              `🎙️ Notes vocales en réponse : *${{ off: 'non', auto: 'automatique', on: 'toujours' }[settings.get('voiceReply')] || 'non'}*\n\n*1.* Toujours (réponses courtes en vocal)\n*2.* Automatique (quand on t'envoie une note vocale)\n*3.* Jamais (texte)`,
            ),
        },
        { icon: '👂', label: 'Écouter les notes vocales reçues', value: () => yes(settings.get('voiceNotes')), run: voiceNotesCmd },
        {
          icon: '🌙',
          label: 'Plage silencieuse (mode nuit)',
          value: () => (settings.get('quietHours') ? `_${settings.get('quietHours')}_` : '_non_'),
          run: (a) =>
            askFor(
              a,
              'nuit',
              `🌙 Plage silencieuse actuelle : ${settings.get('quietHours') ? `*${settings.get('quietHours')}*` : '_désactivée_'}\n\nEnvoie la plage horaire (ex : *22h-8h*, *23h30-7h*, *minuit-8h*) ou *off*.`,
            ),
        },
      ],
    ],
  ]
  const MENU_ITEMS = MENU_SECTIONS.flatMap(([, items]) => items)
  const MENU = [...MENU_ITEMS.map((it, i) => [i + 1, it.icon, it.label]), [0, '❌', 'Fermer le menu']]

  function menuText(t) {
    const lines = [`📋 *Menu de ${settings.get('botName')}*`, `📍 Discussion : _${bot.label(t.chat)}_`]
    let n = 0
    for (const [title, items] of MENU_SECTIONS) {
      lines.push('', `*${title}*`)
      for (const it of items) {
        const v = it.value?.(t)
        lines.push(`*${++n}.* ${it.icon} ${it.label}${v ? ` — ${v}` : ''}`)
      }
    }
    lines.push('', '*0.* ❌ Fermer le menu', '', '_Réponds avec un numéro. Le menu reste ouvert : enchaîne les numéros, *menu* pour le revoir, *0* pour le fermer._')
    return lines.join('\n')
  }

  async function menu({ t, say, sayRaw, menuChat }) {
    bot.setPending(menuChat, { step: 'menu', target: t })
    return (sayRaw || say)(menuText(t))
  }

  async function runMenuItem(n, a) {
    if (n === 0) return a.say('👋 Menu fermé.')
    const item = MENU_ITEMS[n - 1]
    if (!item) {
      bot.setPending(a.menuChat, { step: 'menu', target: a.t })
      return a.say(`❌ Choisis un numéro entre 0 et ${MENU_ITEMS.length} (*menu* pour revoir la liste).`)
    }
    return item.run({ ...a, arg: '', pending: null })
  }

  /** Réponses aux questions du menu (le texte que tu envoies après avoir choisi un numéro). */
  const STEPS = {
    ...mediaCmds.STEPS,
    voix: voiceCmd,
    async vocal(a) {
      const choice = { 1: 'on', 2: 'auto', 3: 'off' }[a.arg.trim()]
      if (!choice) {
        bot.setPending(a.menuChat, { ...a.pending })
        return a.say('❌ Réponds *1*, *2* ou *3* (*0* pour revenir au menu).')
      }
      return voiceReplyCmd({ ...a, arg: choice })
    },
    async nuit(a) {
      const input = a.arg.trim()
      const range = /^(off|non|aucune|desactiver|désactiver)$/i.test(input) ? { label: '' } : parseQuietRange(input)
      if (!range) {
        bot.setPending(a.menuChat, { ...a.pending })
        return a.say('❌ Plage incomprise. Exemples : *22h-8h*, *23h30-7h*, *off* (*0* pour revenir au menu).')
      }
      return quietHoursCmd({ ...a, arg: range.label || 'off' })
    },
    tempai: (a) => {
      const minutes = parseDurationMinutes(a.arg)
      if (!minutes) {
        bot.setPending(a.pendingKey || a.menuChat, { ...a.pending })
        return a.say('❌ Je n\'ai pas compris la durée. Exemples : *10 min*, *30*, *1h* (*0* pour annuler).')
      }
      return activateTemp(a, minutes)
    },
    prog_text: (a) => programText(a, 'text'),
    prog_when: (a) => programWhen(a, 'text'),
    proga_text: (a) => programText(a, 'ai'),
    proga_when: (a) => programWhen(a, 'ai'),
    async contacts(a) {
      const choice = {
        1: () => publicAiCmd({ ...a, arg: 'on' }),
        2: () => publicAiCmd({ ...a, arg: 'off' }),
        3: () => publicAiCmd({ ...a, arg: '15' }),
        4: () => publicAiCmd({ ...a, arg: '30' }),
        5: () => publicAiCmd({ ...a, arg: '60' }),
        6: () => progPublic({ ...a, arg: 'on' }),
        7: () => progPublic({ ...a, arg: 'off' }),
        8: () => docsSwitch({ ...a, arg: 'on' }),
        9: () => docsSwitch({ ...a, arg: 'off' }),
        10: () => webSwitch({ ...a, arg: 'on' }),
        11: () => webSwitch({ ...a, arg: 'off' }),
      }[a.arg.trim()]
      if (!choice) {
        bot.setPending(a.menuChat, { ...a.pending })
        return a.say('❌ Réponds par un numéro de *1* à *11* (*0* pour revenir au menu).')
      }
      return choice()
    },
    perso: personality,
    prompt: customPrompt,
    owner: ownerNameCmd,
    nom: botNameCmd,
    temp: temperature,
    tokens,
    memoire: memorySize,
    delai: delay,
    groupes: groups,
    async discret(a) {
      const choice = { 1: [discreet, 'on'], 2: [discreet, 'off'], 3: [signature, 'on'], 4: [signature, 'off'] }[a.arg.trim()]
      if (!choice) {
        bot.setPending(a.menuChat, { ...a.pending })
        return a.say('❌ Réponds *1*, *2*, *3* ou *4* (*0* pour annuler).')
      }
      return choice[0]({ ...a, arg: choice[1] })
    },
    async vision(a) {
      const input = a.arg.trim()
      const choice = { 1: 'on', 2: 'off', 3: 'reset' }[input]
      if (!choice && /^\d+$/.test(input)) {
        bot.setPending(a.menuChat, { ...a.pending })
        return a.say("❌ Réponds *1*, *2*, *3* ou le nom d'un modèle (*0* pour revenir au menu).")
      }
      return vision({ ...a, arg: choice || input })
    },
    async model(a) {
      const input = a.arg.trim()
      const state = a.pending
      const list = state.list?.length ? state.list : modelList
      if (/^\d+$/.test(input)) {
        const id = list[Number.parseInt(input, 10) - 1]
        if (!id) {
          bot.setPending(a.menuChat, { ...state })
          return a.say('❌ Numéro invalide, réessaie (*0* pour annuler).')
        }
        return applyModel(id, a.say)
      }
      if (/^(\+|>|s|suivant|suite|next)$/i.test(input)) {
        const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
        const page = ((state.page || 1) % pages) + 1
        bot.setPending(a.menuChat, { ...state, page })
        return a.say(renderModelPage(list, page, state.query, MODEL_FOOTER))
      }
      if (input.includes('/')) return applyModel(input, a.say)
      const all = await ai.client.listModels()
      const found = all.filter((id) => id.toLowerCase().includes(input.toLowerCase()))
      if (!found.length) {
        bot.setPending(a.menuChat, { ...state })
        return a.say(`🔎 Aucun modèle ne contient « ${input} ». Essaie un autre mot (*0* pour annuler).`)
      }
      modelList = found
      bot.setPending(a.menuChat, { step: 'model', target: a.t, page: 1, list: found, query: input, menu: state.menu })
      return a.say(renderModelPage(found, 1, input, MODEL_FOOTER))
    },
  }

  async function handlePending(ctx, pending, key = ctx.chat) {
    const input = String(ctx.text || '').trim()
    const menuChat = ctx.chat
    const say = (text) => wa.send(menuChat, { text }).catch((err) => bot.log.warn({ err: err?.message }, 'Envoi impossible'))
    if (mediaCmds.isStep(pending.step) && !mediaCmds.accepts(pending, input) && !CANCEL.test(input) && !/^\d{1,2}$/.test(input)) {
      bot.clearPending(key)
      return false // message normal : le choix du format se ferme et le message est traité normalement
    }
    if (pending.step === 'menu' && !/^\d{1,2}$/.test(input)) {
      if (/^menu$/i.test(input)) {
        bot.setPending(key, { ...pending })
        await say(menuText(pending.target))
        return true
      }
      bot.clearPending(key)
      if (CANCEL.test(input)) {
        await say('👋 Menu fermé.')
        return true
      }
      return false // message normal : le menu se ferme et le message est traité normalement
    }
    bot.clearPending(key)
    const backToMenu = () => bot.setPending(key, { step: 'menu', target: pending.target })
    if (CANCEL.test(input) || (input === '0' && pending.step !== 'menu' && !ZERO_IS_VALUE.has(pending.step))) {
      if (!pending.menu) {
        await say('❎ Annulé.')
        return true
      }
      backToMenu()
      await say('❎ Annulé. Le menu est toujours ouvert : envoie un numéro (*menu* pour le revoir, *0* pour le fermer).')
      return true
    }
    const a = { t: pending.target, arg: input, say, sayHere: say, sayRaw: say, menuChat, pending, pendingKey: key }
    try {
      if (pending.step === 'menu') await runMenuItem(Number.parseInt(input, 10), a)
      else if (STEPS[pending.step]) await STEPS[pending.step](a)
      else return false
    } catch (err) {
      bot.log.error({ err: err?.message, step: pending.step }, 'Erreur du menu')
      await say(`⚠️ ${err?.message || err}`)
    }
    // Le menu reste ouvert pour enchaîner les réglages (sauf « 0 » ou si une autre question attend sa réponse)
    const fromMenu = pending.step === 'menu' ? input !== '0' : !!pending.menu
    if (fromMenu && !bot.getPending(key)) backToMenu()
    return true
  }

  // ---------- commandes tapées ----------

  const aiCmd = (a) => toggleMode(a, 'ai')
  // ── 🧰 Petits outils (ajoutés par maj.py — sans dépendance) ──
  function calcCmd(a) {
    const { arg, say } = a
    const expr = String(arg || '').trim()
    if (!expr) return say('🧮 Donne une expression : *calc 17*23* ou *calc (5+3)/2*')
    if (expr.length > 120 || !/^[0-9+\-*/().,%\s]+$/.test(expr)) return say('🧮 Expression invalide : chiffres et + - * / ( ) . , % uniquement.')
    try {
      const val = Function('"use strict"; return (' + expr.replace(/,/g, '.') + ')')()
      if (typeof val !== 'number' || !Number.isFinite(val)) throw new Error()
      return say('🧮 ' + expr + ' = *' + (Math.round(val * 1e10) / 1e10) + '*')
    } catch { return say('🧮 Impossible de calculer ça. Exemple : *calc (12+8)*3*') }
  }
  function deCmd(a) {
    const { arg, say } = a
    const faces = Math.min(1000, Math.max(2, parseInt(String(arg || '6'), 10) || 6))
    return say('🎲 Dé ' + faces + ' faces → *' + (1 + Math.floor(Math.random() * faces)) + '*')
  }
  function pileCmd(a) { return a.say(Math.random() < 0.5 ? '🪙 *Pile !*' : '🪙 *Face !*') }
  function ballCmd(a) {
    const { arg, say } = a
    if (!String(arg || '').trim()) return say('🎱 Pose une question fermée : *8ball Est-ce que je vais réussir ?*')
    const R = ['Oui, clairement ✅', 'Sans aucun doute 😎', 'Très probable 👍', 'Les signes disent oui ✨', 'Hmm… redemande plus tard 🌫️', 'Je ne me prononce pas 🤐', 'Ne compte pas dessus 😬', 'Non ❌', 'Très peu probable 👎']
    return say('🎱 ' + R[Math.floor(Math.random() * R.length)])
  }
  function choixCmd(a) {
    const { arg, say } = a
    const opts = String(arg || '').split(/\bou\b|,/i).map((s) => s.trim()).filter(Boolean)
    if (opts.length < 2) return say('🤔 Donne au moins deux choix : *choix pizza ou tacos* (ou *choix a, b, c*)')
    return say('🤔 Je choisis… *' + opts[Math.floor(Math.random() * opts.length)] + '* !')
  }
  function citationCmd(a) {
    const Q = [
      ['La simplicité est la sophistication suprême.', 'Léonard de Vinci'],
      ['Ils ne savaient pas que c’était impossible, alors ils l’ont fait.', 'Mark Twain'],
      ['Le succès, c’est tomber sept fois, se relever huit.', 'Proverbe japonais'],
      ['Fais de ta vie un rêve, et d’un rêve, une réalité.', 'Antoine de Saint-Exupéry'],
      ['Rien ne sert de courir, il faut partir à point.', 'Jean de La Fontaine'],
      ['La meilleure façon de prédire l’avenir, c’est de le créer.', 'Peter Drucker'],
      ['On ne voit bien qu’avec le cœur. L’essentiel est invisible pour les yeux.', 'Antoine de Saint-Exupéry'],
      ['Chaque jour est une nouvelle chance.', 'Anonyme'],
    ]
    const q = Q[Math.floor(Math.random() * Q.length)]
    return a.say('💬 « ' + q[0] + ' »\n— _' + q[1] + '_')
  }
  function heureCmd(a) {
    try {
      const tz = process.env.TIME_ZONE || 'Europe/Paris'
      const now = new Date()
      const date = new Intl.DateTimeFormat('fr-FR', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(now)
      const heure = new Intl.DateTimeFormat('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(now)
      return a.say('🕒 ' + date + '\n⏰ *' + heure + '* (' + tz + ')')
    } catch { return a.say('🕒 ' + new Date().toLocaleString('fr-FR')) }
  }

  const COMMANDS = {
    calc: calcCmd,
    calcul: calcCmd,
    de: deCmd,
    dice: deCmd,
    pile: pileCmd,
    pileouface: pileCmd,
    '8ball': ballCmd,
    boule: ballCmd,
    choix: choixCmd,
    citation: citationCmd,
    quote: citationCmd,
    heure: heureCmd,
    date: heureCmd,
    time: heureCmd,
    menu,
    help: commandList,
    aide: commandList,
    commandes: commandList,
    cmds: commandList,
    commands: commandList,
    ai: aiCmd,
    ia: aiCmd,
    publicai: publicAiCmd,
    aipublic: publicAiCmd,
    contactsai: publicAiCmd,
    program: programCmd,
    programme: programCmd,
    programmer: programCmd,
    programai: programAiCmd,
    progai: programAiCmd,
    programia: programAiCmd,
    programs: programsCmd,
    programmes: programsCmd,
    programmations: programsCmd,
    unprogram: unprogramCmd,
    deprogram: unprogramCmd,
    annuleprog: unprogramCmd,
    progpublic: progPublic,
    fichiers: docsSwitch,
    docs: docsSwitch,
    files: docsSwitch,
    meai: (a) => toggleMode(a, 'meai'),
    aai: toggleAai,
    autoaicall: autoAiCall,
    autoaiappels: autoAiCall,
    aicall: aiCall,
    appelai: aiCall,
    voix: voiceCmd,
    voice: voiceCmd,
    transcription: callTranscriptCmd,
    transcript: callTranscriptCmd,
    transcripts: callTranscriptCmd,
    transcrire: callTranscriptCmd,
    vocal: voiceReplyCmd,
    vocaux: voiceReplyCmd,
    notevocale: voiceReplyCmd,
    notesvocales: voiceReplyCmd,
    ecoute: voiceNotesCmd,
    'écoute': voiceNotesCmd,
    ecouter: voiceNotesCmd,
    nuit: quietHoursCmd,
    plage: quietHoursCmd,
    silencieux: quietHoursCmd,
    modelappel: modelCallCmd,
    modelappels: modelCallCmd,
    modeleappel: modelCallCmd,
    callmodel: modelCallCmd,
    stop: stopHere,
    stopall: stopAll,
    actifs: listActive,
    actives: listActive,
    liste: listActive,
    list: listActive,
    models: listModels,
    modeles: listModels,
    'modèles': listModels,
    model: setModel,
    modele: setModel,
    'modèle': setModel,
    perso: personality,
    personnalite: personality,
    'personnalité': personality,
    prompt: customPrompt,
    consignes: customPrompt,
    owner: ownerNameCmd,
    proprio: ownerNameCmd,
    prenom: ownerNameCmd,
    'prénom': ownerNameCmd,
    nom: botNameCmd,
    name: botNameCmd,
    temp: temperature,
    temperature,
    'température': temperature,
    tokens,
    memoire: memorySize,
    'mémoire': memorySize,
    memory: memorySize,
    delai: delay,
    'délai': delay,
    delay,
    groupes: groups,
    groupe: groups,
    groups,
    signature,
    discret: discreet,
    discreet,
    reflexion: reasoning,
    'réflexion': reasoning,
    raisonnement: reasoning,
    reasoning,
    think: reasoning,
    vision,
    images: vision,
    comprendre: vision,
    pensee: liveThinking,
    'pensée': liveThinking,
    live: liveThinking,
    thinking: liveThinking,
    generation: generation,
    'génération': generation,
    generer: generation,
    'générer': generation,
    reset: resetMemory,
    oublie: resetMemory,
    test,
    ask,
    q: ask,
    question: ask,
    web: webCmd,
    internet: webCmd,
    recherche: webCmd,
    search: webCmd,
    session,
    statut: status,
    status,
    reglages: showSettings,
    'réglages': showSettings,
    settings: showSettings,
    config: showSettings,
    reinit: factoryReset,
    'réinit': factoryReset,
    factory: factoryReset,
    ping,
    ...mediaCmds.COMMANDS,
    ...mediaCmds.OWNER_COMMANDS,
  }

  async function run(ctx) {
    const body = String(ctx.text || '').slice(P.length).trim()
    const name = (body.split(/\s+/)[0] || '').toLowerCase()
    const fn = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null
    if (!fn) return false
    const arg = body.slice(name.length).trim()
    // .program / .programai : les questions (message, heure) passent TOUJOURS par ta discussion « Moi », jamais par la discussion visée
    const privateFlow = PRIVATE_FLOW.has(fn) && !!wa.selfJid()
    const menuChat = privateFlow ? wa.selfJid() : bot.replyChat(ctx)
    bot.clearPending(menuChat) // une nouvelle commande annule le menu en cours
    if ((settings.get('discreet') || privateFlow) && !ctx.self) {
      Promise.resolve()
        .then(() => wa.deleteForEveryone(ctx.chat, ctx.key))
        .catch(() => {})
    }
    const a = {
      t: { chat: ctx.chat, ids: ctx.ids, isGroup: ctx.isGroup, self: ctx.self },
      arg,
      say: privateFlow
        ? (text, files) => bot.sendAll(menuChat, { text: ctx.self ? text : `📍 _${bot.label(ctx.chat)}_\n${text}`, files }).catch(() => {})
        : (text, files) => bot.reply(ctx, text, { files }),
      sayHere: (text, files) => bot.reply(ctx, text, { here: true, files }),
      sayRaw: (text) => wa.send(menuChat, { text }).catch(() => {}),
      menuChat,
      perm: 'owner',
      pending: null,
      ctx,
    }
    try {
      await fn(a)
    } catch (err) {
      bot.log.error({ err: err?.message, cmd: name }, 'Erreur de commande')
      await a.say(`⚠️ ${err?.message || err}`)
    }
    return true
  }

  /** .song / .video : ouverts à tout le monde, sans toucher aux autres commandes (réservées au propriétaire). */
  // Commandes que tout le monde peut taper (le reste est réservé au propriétaire)
  const PRIVATE_FLOW = new Set([programCmd, programAiCmd])
  const { song: songFn, video: videoFn } = mediaCmds.COMMANDS
  const GUEST = {
    ...mediaCmds.COMMANDS,
    ai: guestAi,
    ia: guestAi,
    program: programCmd,
    programme: programCmd,
    programmer: programCmd,
    programai: programAiCmd,
    progai: programAiCmd,
    programia: programAiCmd,
    programs: programsCmd,
    programmes: programsCmd,
    programmations: programsCmd,
    unprogram: unprogramCmd,
    deprogram: unprogramCmd,
    annuleprog: unprogramCmd,
  }
  const PUBLIC_COMMANDS = new Set(Object.keys(GUEST))
  const PUBLIC_STEPS = new Set(['tempai', 'prog_text', 'prog_when', 'proga_text', 'proga_when'])

  async function runPublic(ctx) {
    const body = String(ctx.text || '').slice(P.length).trim()
    const name = (body.split(/\s+/)[0] || '').toLowerCase()
    if (!PUBLIC_COMMANDS.has(name)) return false
    const arg = body.slice(name.length).trim()
    const menuChat = ctx.chat
    const pendingKey = publicPendingKey(ctx)
    bot.clearPending(pendingKey)
    const a = {
      t: { chat: ctx.chat, ids: ctx.ids, isGroup: ctx.isGroup, self: ctx.self },
      arg,
      say: (text) => bot.reply(ctx, text, { here: true }),
      sayHere: (text) => bot.reply(ctx, text, { here: true }),
      sayRaw: (text) => wa.send(menuChat, { text }).catch(() => {}),
      menuChat,
      pendingKey,
      perm: 'guest',
      pending: null,
      ctx,
    }
    try {
      if ((await GUEST[name](a)) === PASS) return false
    } catch (err) {
      bot.log.error({ err: err?.message, cmd: name }, 'Erreur de commande publique')
      await a.say(`⚠️ ${err?.message || err}`)
    }
    return true
  }

  async function handlePublicPending(ctx, pending, key) {
    if (!mediaCmds.isStep(pending?.step) && !PUBLIC_STEPS.has(pending?.step)) return false
    return handlePending(ctx, pending, key)
  }

  // ---------- commandes lancées par l'IA ----------

  // Pour toi : tout sauf ce qui est interactif ou sensible. Pour un contact : .song, .video et les petits outils sans danger.
  const OWNER_AI_BLOCKED = new Set([menu, session, factoryReset, stopAll, programCmd, programAiCmd, mediaCmds.ytCookies, aiCall])
  const GUEST_AI_ALLOWED = new Set([songFn, videoFn, calcCmd, deCmd, pileCmd, ballCmd, choixCmd, citationCmd, heureCmd])

  function canExec(name, perm) {
    const fn = Object.hasOwn(COMMANDS, String(name || '')) ? COMMANDS[name] : null
    if (!fn) return false
    return perm === 'owner' ? !OWNER_AI_BLOCKED.has(fn) : GUEST_AI_ALLOWED.has(fn)
  }

  /** Liste des commandes que l'IA a le droit de lancer (pour son prompt). */
  function catalog(perm) {
    return HELP.filter((h) => canExec(h.cmd, perm)).map((h) => `- ${P}${h.cmd}${h.args ? ` ${h.args}` : ''} — ${h.short}`)
  }

  /** Lance une commande « comme si on l'avait tapée » et envoie le résultat dans la discussion. -> { ok, error? } */
  async function exec({ name, arg = '', chat, ids, isGroup = false, self = false, perm = 'guest' }) {
    const key = String(name || '').toLowerCase()
    if (!canExec(key, perm)) return { ok: false, error: `La commande « ${P}${key} » n'existe pas ou n'est pas autorisée ici.` }
    const fn = COMMANDS[key]
    try {
      if (fn === songFn || fn === videoFn) {
        const r = await mediaCmds.direct({ chat, arg, kind: fn === songFn ? 'audio' : 'video' })
        return { ok: true, ...r }
      }
      const say = (text, files) => bot.sendAll(chat, { text, files }).catch((err) => bot.log.warn({ err: err?.message }, 'Envoi impossible'))
      await fn({ t: { chat, ids: ids || [chat], isGroup, self }, arg, say, sayHere: say, sayRaw: (text) => say(text), menuChat: chat, perm, pending: null, ctx: null })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  return {
    run,
    runPublic,
    handlePending,
    handlePublicPending,
    publicPendingKey,
    handleReply: mediaCmds.handleReply,
    exec,
    canExec,
    catalog,
    mediaIdle: mediaCmds.idle,
    COMMANDS,
    MENU,
    HELP,
    HELP_CATS,
  }
}
