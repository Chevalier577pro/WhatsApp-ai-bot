import { normalizePhone } from '../utils/phone.js'
import { formatWhen, parseWhen } from '../utils/when.js'
import { isGroupJid, normalizeJid } from './message.js'
import { JOB_ICON } from './scheduler.js'

const clip = (s, n = 80) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const DATE_ERRORS = {
  format: (raw) => `je n'ai pas compris la date « ${clip(raw, 40)} »`,
  past: () => 'cette date est déjà passée',
  far: () => 'trop loin dans le futur (maximum 1 an)',
  date: () => "cette date n'existe pas",
}

/**
 * Ce que l'IA peut FAIRE : lancer des commandes et programmer des envois.
 * perm = 'owner' (toi, dans ta discussion « Moi » ou avec .aai) ou 'guest' (un contact : commandes publiques, programmation dans sa propre discussion).
 */
export function createAgent(bot) {
  const P = bot.prefix
  const tz = () => bot.config?.timeZone || 'Europe/Paris'

  /** Outils proposés à l'IA dans son prompt. */
  function tools(perm) {
    return { perm, commands: bot.commands.catalog(perm) }
  }

  // ---------- destinataires ----------

  function findByName(name) {
    const wanted = String(name || '').trim().toLowerCase()
    if (!wanted) return null
    const labels = bot.kv.get('labels', {})
    const hits = Object.entries(labels).filter(([, label]) => String(label).toLowerCase() === wanted)
    const fuzzy = hits.length ? hits : Object.entries(labels).filter(([, label]) => String(label).toLowerCase().includes(wanted))
    if (!fuzzy.length) return null
    const [jid, label] = fuzzy[0]
    return { jid: bot.resolveAlias(jid), label, many: fuzzy.length > 1 }
  }

  /** Numéro saisi librement (+33 6 12…, 0612…, 0033…) -> chiffres au format international, ou null. */
  function toDigits(raw) {
    const s = String(raw || '').trim()
    if (!/^[+()\d\s.-]{6,}$/.test(s)) return null
    let d = s.replace(/\D/g, '')
    if (s.startsWith('+')) d = s.slice(1).replace(/\D/g, '')
    else if (d.startsWith('00')) d = d.slice(2)
    else if (d.startsWith('0') && bot.config?.defaultCountryCode) d = bot.config.defaultCountryCode + d.slice(1)
    const cc = bot.config?.defaultCountryCode
    if (cc && d.startsWith(`${cc}0`) && d.length >= cc.length + 10) d = cc + d.slice(cc.length + 1) // +33 06… -> +33 6…
    return normalizePhone(d)
  }

  async function resolveRecipient(to, { here, name } = {}) {
    const t = String(to || '').trim()
    if (!t || /^(ici|here|cette discussion|ce chat|ce groupe)$/i.test(t)) return { jid: here, label: 'cette discussion', here: true }
    if (/^(moi|me|self|soi|moi-m[eê]me)$/i.test(t)) {
      const self = bot.wa.selfJid()
      if (!self) throw new Error('ma discussion « Moi » est introuvable')
      return { jid: self, label: 'toi' }
    }
    let digits = null
    try {
      digits = toDigits(t)
    } catch (err) {
      throw new Error(err.message.replace(/^Entre ton numéro WhatsApp avec l'indicatif du pays/, 'numéro invalide : ajoute l\'indicatif du pays'))
    }
    if (digits) {
      const jid = await bot.wa.checkNumber(digits)
      if (jid === null) throw new Error(`le numéro +${digits} n'est pas sur WhatsApp`)
      return { jid: normalizeJid(jid) || `${digits}@s.whatsapp.net`, label: name ? `${name} (+${digits})` : `+${digits}` }
    }
    const found = findByName(t) || findByName(name)
    if (found) return { jid: found.jid, label: found.label }
    throw new Error(`je ne connais pas « ${clip(t, 40)} » : donne-moi son numéro au format international (ex : +33612345678)`)
  }

  const destLabel = (dest, chat) => {
    if (dest.here) return bot.isSelf([chat]) ? 'toi' : 'cette discussion'
    return dest.label
  }

  // ---------- programmation ----------

  /** Crée une programmation à partir d'une balise <schedule>. -> ligne de confirmation. */
  async function scheduleOne(sc, { chat, perm, by }) {
    const when = parseWhen(sc.at, { tz: tz() })
    if (!when.at) throw new Error(DATE_ERRORS[when.error]?.(sc.at) || 'date invalide')
    const dest = perm === 'guest' ? { jid: chat, label: 'cette discussion', here: true } : await resolveRecipient(sc.to, { here: chat, name: sc.name })
    let body = sc.body
    if (sc.type === 'cmd') {
      body = body.replace(new RegExp(`^\\${P}`), '').trim()
      const name = (body.split(/\s+/)[0] || '').toLowerCase()
      if (!bot.commands.canExec(name, perm)) throw new Error(`la commande « ${name || '?'} » n'est pas disponible`)
    }
    const job = bot.scheduler.add({ type: sc.type, chat: dest.jid, body, at: when.at, perm, origin: chat, by, name: dest.here ? '' : dest.label })
    return confirmation(job, destLabel(dest, chat))
  }

  function confirmation(job, label) {
    const warn = storageWarning()
    return [
      `⏰ *Programmé* (n°${job.id}) : ${JOB_ICON[job.type]} « ${clip(job.body)} »`,
      `→ *${label}* • ${formatWhen(job.at, tz())}`,
      `_${P}programs pour voir • ${P}unprogram ${job.id} pour annuler_`,
      warn,
    ]
      .filter(Boolean)
      .join('\n')
  }

  function storageWarning() {
    if (bot.kv.kind === 'mongodb') return ''
    return process.env.GITHUB_ACTIONS ? "⚠️ _Sans MongoDB, les programmations sont perdues quand le bot redémarre (toutes les ~6 h sur GitHub Actions). Ajoute MONGODB_URI._" : ''
  }

  /**
   * Prépare les actions d'une réponse de l'IA : programme tout de suite (le récapitulatif s'ajoute au texte),
   * lancera les commandes juste après l'envoi du texte.
   * -> { lines: string[], run: () => Promise<void> }
   */
  async function plan(res, { chat, ids, isGroup, perm, by = '' }) {
    const lines = []
    for (const sc of res.schedules || []) {
      try {
        lines.push(await scheduleOne(sc, { chat, perm, by }))
      } catch (err) {
        lines.push(`⚠️ *Programmation impossible* : ${err?.message || err}`)
      }
    }
    const cmds = res.cmds || []
    const run = async () => {
      for (const cmd of cmds) await execCommand(cmd, { chat, ids, isGroup, perm })
    }
    return { lines, run }
  }

  async function execCommand(cmd, { chat, ids, isGroup, perm }) {
    try {
      const out = await bot.commands.exec({ name: cmd.name, arg: cmd.arg, chat, ids: ids || [chat], isGroup: !!isGroup, self: bot.isSelf(ids || [chat]), perm })
      if (!out.ok) await bot.wa.send(chat, { text: `⚠️ ${out.error}` }).catch(() => {})
      return out
    } catch (err) {
      bot.log.warn({ err: err?.message, cmd: cmd.name }, "Commande lancée par l'IA en échec")
      await bot.wa.send(chat, { text: `⚠️ ${P}${cmd.name} : ${err?.message || err}` }).catch(() => {})
      return { ok: false, error: err?.message }
    }
  }

  // ---------- exécution d'une programmation ----------

  async function runJob(job) {
    const chat = job.chat
    const ids = [chat]
    const isGroup = isGroupJid(chat)
    if (job.type === 'call') {
      // Appel programmé (.aicall … à 18h) : l'IA appelle le contact à l'heure dite
      const label = job.name || bot.label(chat)
      if (bot.isQuiet?.()) {
        if (job.perm === 'owner') {
          await bot.notifyOwner(`🌙 Appel programmé n°${job.id} vers *${label}* ignoré : plage silencieuse (.nuit) en cours.`)
        }
        return
      }
      if (!bot.calls?.ready) throw new Error("service d'appels indisponible pour l'instant")
      await bot.calls.place({ jid: chat, originChat: job.origin || chat, self: bot.isSelf([job.origin || chat]) })
      if (job.perm === 'owner' && !bot.isSelf(ids)) {
        await bot.notifyOwner(`✅ Appel programmé n°${job.id} lancé → *${label}*`)
      }
      return
    }
    if (job.type === 'text') {
      await bot.sendAll(chat, { text: job.body })
      bot.memory.add(chat, { r: 'me', text: job.body })
    } else if (job.type === 'cmd') {
      const line = job.body.replace(new RegExp(`^\\${P}`), '').trim()
      const name = (line.split(/\s+/)[0] || '').toLowerCase()
      const out = await execCommand({ name, arg: line.slice(name.length).trim() }, { chat, ids, isGroup, perm: job.perm })
      if (!out.ok) throw new Error(out.error || 'commande en échec')
    } else {
      const info = await bot.chatInfo({ chat, isGroup, self: bot.isSelf(ids) })
      const res = await bot.ai.task({
        instruction: job.body,
        history: bot.memory.get(chat),
        chat: info,
        ownerName: bot.ownerName(),
        tools: tools(job.perm),
        requester: job.by || undefined,
      })
      const p = await plan(res, { chat, ids, isGroup, perm: job.perm, by: job.by })
      const text = [res.text, ...p.lines].filter(Boolean).join('\n\n')
      await bot.sendAll(chat, { text, files: res.files || [] })
      bot.memory.add(chat, { r: 'bot', mode: 'ai', text: [res.text, ...(res.tags || [])].filter(Boolean).join('\n'), files: res.files })
      await p.run()
    }
    // Tu es prévenu quand un envoi programmé part vers quelqu'un d'autre
    if (job.perm === 'owner' && !bot.isSelf(ids)) {
      await bot.notifyOwner(`✅ Programmation n°${job.id} envoyée → *${job.name || bot.label(chat)}*\n${JOB_ICON[job.type]} « ${clip(job.body, 120)} »`)
    }
  }

  return { tools, plan, runJob, execCommand, resolveRecipient, scheduleOne, confirmation, toDigits }
}
