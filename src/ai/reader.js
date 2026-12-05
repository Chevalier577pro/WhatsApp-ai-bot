/**
 * Lecteur de fichiers universel : transforme (presque) n'importe quel fichier reçu sur WhatsApp en texte lisible par l'IA.
 *  - texte, code, .md, .env, .json, .csv, .html, .log… : détecté d'après le contenu (pas seulement l'extension)
 *  - PDF (texte extrait avec « unpdf »)
 *  - Word (.docx), Excel (.xlsx), PowerPoint (.pptx), LibreOffice (.odt .ods .odp), EPUB, RTF
 *  - archives .zip : liste des fichiers + contenu des fichiers texte à l'intérieur
 *  - anciens formats Office binaires (.doc .xls .ppt) : texte récupéré au mieux
 *  - images : renvoyées à part (l'IA les regarde avec le modèle de vision)
 *  - audio / vidéo / binaire : l'IA reçoit au moins le nom, le type et la taille
 */
import { strFromU8, unzipSync } from 'fflate'

export const DEFAULT_MAX_CHARS = 60_000

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic', 'heif', 'tif', 'tiff', 'avif'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'amr', 'wma'])
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', '3gp', 'wmv', 'flv'])
const ZIP_TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'csv', 'tsv', 'xml', 'html', 'htm', 'css', 'scss',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'php', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'swift', 'sh', 'bat',
  'ps1', 'sql', 'log', 'gitignore', 'dockerfile', 'lock', 'properties', 'vue', 'svelte', 'rtf', 'tex', 'srt', 'vtt',
])

const extOf = (name) => {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase()
  if (!base.includes('.')) return base
  return base.split('.').pop()
}

const decodeEntities = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')

const stripTags = (xml) => decodeEntities(xml.replace(/<[^>]+>/g, ''))
const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

export function clip(text, maxChars = DEFAULT_MAX_CHARS) {
  const t = String(text || '')
  if (t.length <= maxChars) return { text: t, truncated: false, total: t.length }
  return { text: `${t.slice(0, maxChars)}\n[… fichier tronqué : ${maxChars} caractères lus sur ${t.length}]`, truncated: true, total: t.length }
}

/** Le contenu est-il du texte ? Renvoie le texte décodé, ou null si c'est du binaire. */
export function decodeText(buf) {
  if (!buf?.length) return ''
  const b = Buffer.from(buf)
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2))
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2))
  const sample = b.subarray(0, 8000)
  let bad = 0
  for (const c of sample) {
    if (c === 0) return null
    if (c < 9 || (c > 13 && c < 32 && c !== 27)) bad++
  }
  if (bad / sample.length > 0.02) return null
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    text = new TextDecoder('windows-1252').decode(b)
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function rtfToText(rtf) {
  return tidy(
    rtf
      .replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode(Number(n) < 0 ? Number(n) + 65536 : Number(n)))
      .replace(/\{\\\*[^{}]*\}/g, '')
      .replace(/\\par[d]?/g, '\n')
      .replace(/\\tab/g, '\t')
      .replace(/\\[a-z]+-?\d* ?/gi, '')
      .replace(/[{}]/g, ''),
  )
}

// ---------- archives et formats Office ----------

function unzip(buf) {
  return unzipSync(new Uint8Array(buf), { filter: (f) => f.originalSize <= 8_000_000 })
}

const byNumber = (a, b) => (Number(a.match(/(\d+)\.xml$/)?.[1]) || 0) - (Number(b.match(/(\d+)\.xml$/)?.[1]) || 0)

function readDocx(files) {
  const parts = ['word/document.xml', ...Object.keys(files).filter((n) => /^word\/(header|footer|footnotes|endnotes)\d*\.xml$/.test(n))]
  const out = []
  for (const name of parts) {
    if (!files[name]) continue
    const xml = strFromU8(files[name])
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
    out.push(stripTags(xml))
  }
  return { label: 'document Word', text: tidy(out.join('\n\n')) }
}

function readPptx(files) {
  const slides = Object.keys(files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber)
  const notes = Object.keys(files).filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)).sort(byNumber)
  const text = slides
    .map((name, i) => {
      const body = stripTags(strFromU8(files[name]).replace(/<\/a:p>/g, '\n'))
      const note = notes.find((n) => n.match(/(\d+)\.xml$/)?.[1] === name.match(/(\d+)\.xml$/)?.[1])
      const noteText = note ? tidy(stripTags(strFromU8(files[note]).replace(/<\/a:p>/g, '\n'))) : ''
      return `--- Diapositive ${i + 1} ---\n${tidy(body)}${noteText ? `\n(notes : ${noteText})` : ''}`
    })
    .join('\n\n')
  return { label: `présentation PowerPoint (${slides.length} diapositives)`, text }
}

function readXlsx(files) {
  const shared = []
  if (files['xl/sharedStrings.xml']) {
    for (const m of strFromU8(files['xl/sharedStrings.xml']).matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(stripTags(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '')))
  }
  const names = []
  if (files['xl/workbook.xml']) {
    for (const m of strFromU8(files['xl/workbook.xml']).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)) names.push(decodeEntities(m[1]))
  }
  const sheets = Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber)
  const out = sheets.map((name, i) => {
    const rows = []
    for (const r of strFromU8(files[name]).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = []
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]
        const inner = c[2] || ''
        const type = attrs.match(/\bt="([^"]*)"/)?.[1]
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1] || ''
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1]
        let val = ''
        if (type === 's') val = shared[Number(v)] ?? ''
        else if (type === 'inlineStr') val = stripTags(inner)
        else if (v !== undefined) val = decodeEntities(v)
        const f = inner.match(/<f[^>]*>([\s\S]*?)<\/f>/)?.[1]
        if (f && val !== '') val = `${val} (=${decodeEntities(f)})`
        const col = ref.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1
        while (cells.length < col) cells.push('')
        cells.push(val)
      }
      if (cells.some((x) => x !== '')) rows.push(cells.join(' | '))
      if (rows.length >= 3000) break
    }
    return `--- Feuille « ${names[i] || `Feuille ${i + 1}`} » ---\n${rows.join('\n')}`
  })
  return { label: `classeur Excel (${sheets.length} feuilles)`, text: out.join('\n\n') }
}

function readOpenDocument(files, ext) {
  const xml = files['content.xml'] ? strFromU8(files['content.xml']) : ''
  const text = stripTags(
    xml
      .replace(/<text:tab\/>/g, '\t')
      .replace(/<text:line-break\/>/g, '\n')
      .replace(/<\/text:(p|h)>/g, '\n')
      .replace(/<\/table:table-cell>/g, ' | ')
      .replace(/<\/table:table-row>/g, '\n')
      .replace(/<\/draw:page>/g, '\n---\n'),
  )
  const label = { odt: 'document LibreOffice', ods: 'classeur LibreOffice', odp: 'présentation LibreOffice' }[ext] || 'document OpenDocument'
  return { label, text: tidy(text.replace(/( \| )+\n/g, '\n')) }
}

function readEpub(files) {
  const pages = Object.keys(files).filter((n) => /\.(x?html?)$/i.test(n)).sort()
  const text = pages
    .map((n) => stripTags(strFromU8(files[n]).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<\/(p|div|h\d|li|br)>/gi, '\n')))
    .join('\n\n')
  return { label: 'livre EPUB', text: tidy(text) }
}

function readZip(buf, maxChars) {
  const entries = []
  const files = unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      if (entries.length < 500) entries.push({ name: f.name, size: f.originalSize })
      return f.originalSize <= 2_000_000 && ZIP_TEXT_EXT.has(extOf(f.name)) && !f.name.endsWith('/')
    },
  })
  const lines = entries.map((e) => `- ${e.name} (${e.size} octets)`).slice(0, 200)
  const parts = [`Contenu de l'archive (${entries.length} éléments) :`, ...lines]
  let used = parts.join('\n').length
  for (const [name, data] of Object.entries(files)) {
    const text = decodeText(data)
    if (text === null || !text.trim()) continue
    const room = maxChars - used
    if (room < 500) {
      parts.push('[… autres fichiers non affichés : limite de taille atteinte]')
      break
    }
    const body = text.length > room ? `${text.slice(0, room)}\n[… coupé]` : text
    parts.push(`\n===== ${name} =====\n${body}`)
    used += body.length + name.length + 14
  }
  return { label: `archive ZIP (${entries.length} éléments)`, text: parts.join('\n') }
}

/** Ancien format Office binaire (.doc .xls .ppt) : on récupère les suites de caractères lisibles. */
function readLegacyOffice(buf) {
  const latin = Buffer.from(buf).toString('latin1')
  const ascii = latin.match(/[\x20-\x7e\u00c0-\u00ff]{6,}/g) || []
  const utf16 = Buffer.from(buf).toString('utf16le').match(/[\x20-\x7e\u00c0-\u00ff\u2018-\u201f\u2026\u20ac]{6,}/g) || []
  const pick = utf16.join('').length > ascii.join('').length ? utf16 : ascii
  return { label: 'ancien document Office (texte récupéré au mieux)', text: tidy([...new Set(pick)].join('\n')) }
}

async function readPdf(buf) {
  const { getDocumentProxy, extractText } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(buf))
  const { totalPages, text } = await extractText(pdf, { mergePages: false })
  const pages = Array.isArray(text) ? text : [String(text || '')]
  const body = pages.map((t, i) => (pages.length > 1 && t.trim() ? `--- Page ${i + 1} ---\n${t.trim()}` : t.trim())).filter(Boolean).join('\n\n')
  return { label: `PDF, ${totalPages} page${totalPages > 1 ? 's' : ''}`, text: tidy(body) }
}

/**
 * Lit un fichier.
 * -> { kind: 'text'|'pdf'|'office'|'zip'|'image'|'media'|'binary', label, text, truncated, total, error? }
 */
export async function readFile({ buffer, mimetype = '', fileName = '', maxChars = DEFAULT_MAX_CHARS } = {}) {
  const buf = Buffer.from(buffer || [])
  const mime = String(mimetype || '').split(';')[0].trim().toLowerCase()
  const ext = extOf(fileName)
  const finish = (kind, r) => ({ kind, label: r.label, ...clip(r.text, maxChars) })
  const head = buf.subarray(0, 8).toString('latin1')

  if (mime.startsWith('image/') || IMAGE_EXT.has(ext)) return { kind: 'image', label: 'image', text: '', truncated: false, total: 0 }

  try {
    if (head.startsWith('%PDF') || mime === 'application/pdf' || ext === 'pdf') {
      const r = await readPdf(buf)
      if (!r.text) return { kind: 'pdf', label: r.label, text: '', truncated: false, total: 0, error: 'PDF sans texte extractible (probablement un scan : envoie plutôt des photos des pages)' }
      return finish('pdf', r)
    }
    if (head.startsWith('PK')) {
      const files = unzip(buf)
      const names = Object.keys(files)
      if (ext === 'docx' || names.includes('word/document.xml')) return finish('office', readDocx(files))
      if (ext === 'pptx' || names.some((n) => n.startsWith('ppt/slides/'))) return finish('office', readPptx(files))
      if (ext === 'xlsx' || ext === 'xlsm' || names.includes('xl/workbook.xml')) return finish('office', readXlsx(files))
      if (['odt', 'ods', 'odp'].includes(ext) || (files['content.xml'] && files.mimetype)) return finish('office', readOpenDocument(files, ext))
      if (ext === 'epub') return finish('office', readEpub(files))
      return finish('zip', readZip(buf, maxChars))
    }
    if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return finish('office', readLegacyOffice(buf))
  } catch (err) {
    return { kind: 'binary', label: ext ? ext.toUpperCase() : 'fichier', text: '', truncated: false, total: 0, error: `lecture impossible (${err?.message || err})` }
  }

  if (mime.startsWith('audio/') || AUDIO_EXT.has(ext)) return { kind: 'media', label: 'fichier audio', text: '', truncated: false, total: 0, error: "contenu audio non analysé (l'IA ne peut pas écouter)" }
  if (mime.startsWith('video/') || VIDEO_EXT.has(ext)) return { kind: 'media', label: 'fichier vidéo', text: '', truncated: false, total: 0, error: "contenu vidéo non analysé (l'IA ne peut pas regarder les vidéos)" }

  const text = decodeText(buf)
  if (text !== null) {
    const isRtf = ext === 'rtf' || text.startsWith('{\\rtf')
    return finish('text', { label: isRtf ? 'RTF' : ext ? `texte .${ext}` : 'texte', text: isRtf ? rtfToText(text) : text })
  }
  return { kind: 'binary', label: ext ? ext.toUpperCase() : mime || 'binaire', text: '', truncated: false, total: 0, error: 'fichier binaire non lisible' }
}

const formatSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} Mo` : n >= 1024 ? `${Math.round(n / 1024)} Ko` : `${n} octets`)

/** Texte mémorisé pour l'IA : en-tête + contenu + légende. */
export function formatForAI({ fileName = 'fichier', size = 0, result, caption = '' }) {
  const head = `[fichier « ${fileName} » — ${result.label}${size ? `, ${formatSize(size)}` : ''}]`
  const cap = caption ? `\n${caption}` : ''
  if (result.error && !result.text) return `${head} ${result.error}${cap}`
  if (!result.text) return `${head} (fichier vide)${cap}`
  return `${head}\n${result.text}\n[fin du fichier]${cap}`
}
