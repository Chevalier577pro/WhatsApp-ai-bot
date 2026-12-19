/**
 * Téléchargement (une seule fois) des outils vocaux dans bin/voice/ :
 *  - Piper : synthèse vocale française hors ligne (binaire + voix .onnx)
 *  - whisper.cpp : reconnaissance vocale hors ligne (binaire + modèle ggml)
 * Tout est gratuit et illimité : aucune API payante n'est nécessaire pour parler.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { unzipSync } from 'fflate'
import { BIN_DIR, downloadTo } from '../media/tools.js'
import { PIPER_MODELS, modelUrl } from './voices.js'

export const VOICE_BIN_DIR = path.join(BIN_DIR, 'voice')
export const VOICE_MODELS_DIR = path.join(VOICE_BIN_DIR, 'models')

const PIPER_RELEASE = 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2'
const WHISPER_RELEASE = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907'
const WHISPER_MODELS_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main'

export const WHISPER_MODELS = {
  tiny: { file: 'ggml-tiny-q5_1.bin', minBytes: 20_000_000, label: 'tiny (très rapide, moins précis)' },
  base: { file: 'ggml-base-q5_1.bin', minBytes: 45_000_000, label: 'base (rapide, bon compromis)' },
  small: { file: 'ggml-small-q5_1.bin', minBytes: 140_000_000, label: 'small (plus précis, plus lent)' },
}

export function normalizeWhisperSize(size) {
  const s = String(size || '').trim().toLowerCase()
  if (s === 'tiny' || s === 'base' || s === 'small') return s
  if (s === 'medium' || s === 'large') return 'small'
  return 'base'
}

export function piperBinary() {
  const exe = process.platform === 'win32' ? 'piper.exe' : 'piper'
  return path.join(VOICE_BIN_DIR, 'piper', exe)
}

export function whisperBinary() {
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
  return path.join(VOICE_BIN_DIR, 'whisper', exe)
}

export function whisperModelPath(size) {
  const key = normalizeWhisperSize(size)
  return path.join(VOICE_MODELS_DIR, WHISPER_MODELS[key].file)
}

export function voiceModelPath(key) {
  return path.join(VOICE_MODELS_DIR, `fr_${key}.onnx`)
}

const exists = (p) => {
  try {
    return fs.existsSync(p) && fs.statSync(p).size > 0
  } catch {
    return false
  }
}

// Un seul téléchargement à la fois par outil : deux appels simultanés (warmup + premier appel) partagent le même.
const inflight = new Map()
function shared(key, fn) {
  if (inflight.has(key)) return inflight.get(key)
  const p = Promise.resolve()
    .then(fn)
    .finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

/** Extrait une archive .tar.gz (fichiers, dossiers et liens symboliques ; chemins sécurisés). */
export function extractTarGz(gzBuffer, destDir) {
  const tar = zlib.gunzipSync(gzBuffer)
  const root = path.resolve(destDir)
  const links = [] // les liens sont créés après l'extraction (leur cible peut arriver plus loin dans l'archive)
  let off = 0
  while (off + 512 <= tar.length) {
    const rawName = tar.toString('utf8', off, off + 100).replace(/\0.*$/, '')
    if (!rawName) break
    const size = parseInt(tar.toString('ascii', off + 124, off + 136).replace(/\0.*$/, '').trim() || '0', 8) || 0
    const type = tar.toString('ascii', off + 156, off + 157)
    const linkRaw = tar.toString('utf8', off + 157, off + 257).replace(/\0.*$/, '')
    const prefix = tar.toString('utf8', off + 345, off + 500).replace(/\0.*$/, '')
    const full = (prefix ? `${prefix}/` : '') + rawName
    const safe = full.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.' && p !== '..').join('/')
    if (safe) {
      const out = path.join(root, safe)
      if (type === '0' || type === '\0' || type === '7') {
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, tar.subarray(off + 512, off + 512 + size), { mode: 0o755 })
      } else if (type === '5') {
        fs.mkdirSync(out, { recursive: true })
      } else if (type === '2' || type === '1') {
        // Les archives Linux de Piper et whisper.cpp contiennent des liens symboliques
        // (ex : libespeak-ng.so.1 -> libespeak-ng.so.1.52.0.1) : sans eux, les binaires ne démarrent pas.
        const linkSafe = linkRaw.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.' && p !== '..').join('/')
        const target = type === '2' ? path.resolve(path.dirname(out), linkRaw) : path.join(root, linkSafe)
        if (linkSafe && (target === root || target.startsWith(root + path.sep))) links.push({ out, target, type, linkRaw })
      }
    }
    off += 512 + Math.ceil(size / 512) * 512
  }
  // Les liens peuvent pointer vers un autre lien (créé plus tard) : plusieurs passes si les liens symboliques échouent.
  let pending = links
  for (let pass = 0; pass < 5 && pending.length; pass++) {
    const next = []
    for (const item of pending) {
      const { out, target, type, linkRaw } = item
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.rmSync(out, { force: true })
      if (type === '1') {
        try {
          fs.linkSync(target, out)
          continue
        } catch {
          next.push(item)
          continue
        }
      }
      try {
        // Lien relatif recréé tel quel : le dossier reste déplaçable
        fs.symlinkSync(linkRaw, out)
        continue
      } catch {}
      // Windows sans privilège de lien symbolique : on copie le fichier cible à la place
      try {
        fs.copyFileSync(target, out)
      } catch {
        next.push(item)
      }
    }
    if (next.length === pending.length) break
    pending = next
  }
}

/** Extrait une archive .zip (via fflate, déjà utilisé par le bot). */
export function extractZip(zipBuffer, destDir) {
  const files = unzipSync(new Uint8Array(zipBuffer))
  for (const [name, data] of Object.entries(files)) {
    if (name.endsWith('/')) continue
    const safe = name.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.' && p !== '..').join('/')
    if (!safe) continue
    const out = path.join(destDir, safe)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, data, { mode: 0o755 })
  }
}

/** Installe Piper dans bin/voice/piper (une seule fois). */
export function ensurePiper(opts = {}) {
  return shared(`piper:${piperBinary()}`, () => installPiper(opts))
}

async function installPiper({ log } = {}) {
  const bin = piperBinary()
  // Sur Linux, le binaire a besoin de ses bibliothèques partagées à côté de lui (extraites avec les liens symboliques)
  const usable = () => exists(bin) && (process.platform !== 'linux' || exists(path.join(path.dirname(bin), 'libespeak-ng.so.1')))
  if (usable()) return bin
  const assets = {
    win32: 'piper_windows_amd64.zip',
    linux: process.arch === 'arm64' ? 'piper_linux_aarch64.tar.gz' : 'piper_linux_x86_64.tar.gz',
    darwin: process.arch === 'arm64' ? 'piper_macos_aarch64.tar.gz' : 'piper_macos_x64.tar.gz',
  }
  const asset = assets[process.platform]
  if (!asset) throw new Error(`Piper n'est pas disponible sur cette plateforme (${process.platform}).`)
  await fsp.mkdir(VOICE_BIN_DIR, { recursive: true })
  const url = `${PIPER_RELEASE}/${asset}`
  log?.info?.('⬇️ Téléchargement de la voix (Piper)…')
  const tmp = path.join(VOICE_BIN_DIR, `.piper-${process.pid}.${asset.endsWith('.zip') ? 'zip' : 'tgz'}`)
  try {
    await downloadTo(url, tmp, { timeoutMs: 300_000, minBytes: 5_000_000 })
    const buf = await fsp.readFile(tmp)
    if (asset.endsWith('.zip')) extractZip(buf, VOICE_BIN_DIR)
    else extractTarGz(buf, VOICE_BIN_DIR)
    // Certaines archives extraient dans un sous-dossier nommé autrement : on retrouve le binaire
    if (!exists(bin)) {
      const found = findFile(VOICE_BIN_DIR, path.basename(bin), 4)
      if (found) {
        await fsp.mkdir(path.dirname(bin), { recursive: true })
        await fsp.rename(path.dirname(found), path.dirname(bin)).catch(() => {})
      }
    }
    await fsp.chmod(bin, 0o755).catch(() => {})
    if (!exists(bin)) throw new Error('binaire Piper introuvable après extraction')
    return bin
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

/** Installe whisper.cpp (whisper-cli) dans bin/voice/whisper (une seule fois). */
export function ensureWhisper(opts = {}) {
  return shared(`whisper:${whisperBinary()}`, () => installWhisper(opts))
}

async function installWhisper({ log } = {}) {
  const bin = whisperBinary()
  // Sur Linux, whisper-cli a besoin de libwhisper.so.1 et des autres bibliothèques à côté de lui
  const usable = () => exists(bin) && (process.platform !== 'linux' || exists(path.join(path.dirname(bin), 'libwhisper.so.1')))
  if (usable()) return bin
  let asset
  if (process.platform === 'win32') asset = 'whisper-bin-x64.zip'
  else if (process.platform === 'linux') asset = process.arch === 'arm64' ? 'whisper-bin-ubuntu-arm64.tar.gz' : 'whisper-bin-ubuntu-x64.tar.gz'
  else throw new Error("La reconnaissance vocale hors ligne n'est pas disponible sur macOS : utilise VOICE_STT=api.")
  const tmpDir = path.join(VOICE_BIN_DIR, `.whisper-${process.pid}`)
  const archive = path.join(VOICE_BIN_DIR, `.whisper-dl-${process.pid}.${asset.endsWith('.zip') ? 'zip' : 'tgz'}`)
  log?.info?.('⬇️ Téléchargement de la reconnaissance vocale (whisper.cpp)…')
  await fsp.mkdir(tmpDir, { recursive: true })
  try {
    await downloadTo(`${WHISPER_RELEASE}/${asset}`, archive, { timeoutMs: 300_000, minBytes: 3_000_000 })
    const buf = await fsp.readFile(archive)
    if (asset.endsWith('.zip')) extractZip(buf, tmpDir)
    else extractTarGz(buf, tmpDir)
    const found = findFile(tmpDir, path.basename(bin), 5)
    if (!found) throw new Error('binaire whisper-cli introuvable après extraction')
    // On déplace tout le dossier du binaire (les .dll / .so et leurs liens symboliques sont à côté)
    const destDir = path.dirname(bin)
    const srcDir = path.dirname(found)
    await fsp.rm(destDir, { recursive: true, force: true }).catch(() => {})
    await fsp.mkdir(path.dirname(destDir), { recursive: true })
    try {
      await fsp.rename(srcDir, destDir)
    } catch {
      // Si le renommage échoue (autre volume…), copie récursive en conservant les liens symboliques
      await fsp.cp(srcDir, destDir, { recursive: true, verbatimSymlinks: true })
    }
    await fsp.chmod(bin, 0o755).catch(() => {})
    if (!exists(bin)) throw new Error('whisper-cli ne démarre pas')
    return bin
  } finally {
    await fsp.rm(archive, { force: true }).catch(() => {})
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

function findFile(dir, name, depth) {
  if (depth < 0) return null
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const e of entries) {
    if (e.isFile() && e.name === name) return path.join(dir, e.name)
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const hit = findFile(path.join(dir, e.name), name, depth - 1)
    if (hit) return hit
  }
  return null
}

/** Télécharge le modèle Whisper demandé (tiny / base / small) s'il n'est pas déjà là. */
export function ensureWhisperModel(size = 'base', opts = {}) {
  const key = normalizeWhisperSize(size)
  return shared(`whisper-model:${key}`, () => installWhisperModel(key, opts))
}

async function installWhisperModel(key, { log } = {}) {
  const spec = WHISPER_MODELS[key]
  const dest = whisperModelPath(key)
  if (exists(dest) && fs.statSync(dest).size >= spec.minBytes) return dest
  await fsp.mkdir(VOICE_MODELS_DIR, { recursive: true })
  log?.info?.(`⬇️ Téléchargement du modèle de reconnaissance vocale « ${key} » (une seule fois)…`)
  await downloadTo(`${WHISPER_MODELS_URL}/${spec.file}`, dest, { timeoutMs: 900_000, minBytes: spec.minBytes })
  return dest
}

/** Télécharge la voix Piper `key` (ex : siwis, tom…) s'il n'est pas déjà là. */
export function ensureVoiceModel(key, opts = {}) {
  if (!PIPER_MODELS[key]) return Promise.reject(new Error(`Voix inconnue : ${key}`))
  return shared(`voice-model:${key}`, () => installVoiceModel(key, opts))
}

async function installVoiceModel(key, { log } = {}) {
  const dest = voiceModelPath(key)
  const config = `${dest}.json`
  if (exists(dest) && exists(config)) return dest
  await fsp.mkdir(VOICE_MODELS_DIR, { recursive: true })
  log?.info?.(`⬇️ Téléchargement de la voix française « ${key} » (une seule fois)…`)
  await downloadTo(modelUrl(key, '.onnx'), dest, { timeoutMs: 600_000, minBytes: 20_000_000 })
  await downloadTo(modelUrl(key, '.onnx.json'), config, { timeoutMs: 120_000, minBytes: 500 })
  return dest
}

/** Vérifie ce qui est déjà installé (pour .aicall statut / diagnostic). */
export function voiceToolStatus() {
  return {
    piper: exists(piperBinary()),
    whisper: exists(whisperBinary()),
    models: Object.keys(PIPER_MODELS).filter((k) => exists(voiceModelPath(k))),
    whisperModels: Object.keys(WHISPER_MODELS).filter((k) => exists(whisperModelPath(k))),
  }
}
