/**
 * Voix disponibles pour l'IA au téléphone (Piper, 100 % hors ligne).
 * Chaque voix = un modèle français + un petit effet appliqué au son (ffmpeg).
 * Le modèle par défaut est téléchargé tout seul au premier appel.
 */
export const DEFAULT_VOICE = 'femme'

// revision des voix Piper françaises d'origine (avant le ré-entraînement de novembre 2026,
// incompatible avec le binaire Piper autonome)
const REV = '9f967d15e9ccdf43078586d1476ee70f314401bd'
// Sur Hugging Face, la révision se place juste après /resolve/ : /resolve/<révision>/fr/fr_FR/...
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve'

export const PIPER_MODELS = {
  siwis: {
    file: 'siwis/medium/fr_FR-siwis-medium',
    revision: REV, // voix féminine naturelle (43 Mo environ)
    sampleRate: 22050,
  },
  tom: {
    file: 'tom/medium/fr_FR-tom-medium',
    revision: '', // voix masculine (modèle en 44,1 kHz, pas 22,05 kHz)
    sampleRate: 44100,
  },
  upmc: {
    file: 'upmc/medium/fr_FR-upmc-medium',
    revision: REV, // 2 voix : jessica (0) et pierre (1)
    sampleRate: 22050,
  },
  mls: {
    file: 'mls/medium/fr_FR-mls-medium',
    revision: '', // 125 locuteurs français (voix « robot / alien » via effets)
    sampleRate: 22050,
  },
}

export function modelUrl(key, ext = '.onnx') {
  const m = PIPER_MODELS[key]
  if (!m) throw new Error(`Modèle de voix inconnu : ${key}`)
  const rev = m.revision || 'main' // pas de révision épinglée -> dernière version (main)
  return `${HF}/${rev}/fr/fr_FR/${m.file}${ext}`
}

/**
 * effets : chaîne de filtres ffmpeg (audio mono 16 kHz) appliquée après la synthèse.
 * « alien », « robot », « chipmunk », « grave » sont les effets disponibles.
 */
export const VOICE_PRESETS = {
  femme: { label: 'Femme', emoji: '👩', model: 'siwis', speaker: 0, effects: '' },
  homme: { label: 'Homme', emoji: '👨', model: 'tom', speaker: 0, effects: '' },
  'femme-2': { label: 'Femme 2 (douce)', emoji: '👩‍🦰', model: 'upmc', speaker: 0, effects: '' },
  'homme-2': { label: 'Homme 2 (grave)', emoji: '🧔', model: 'upmc', speaker: 1, effects: 'asetrate=22050*0.9,aresample=22050,atempo=1.111' },
  alien: { label: 'Alien', emoji: '👽', model: 'siwis', speaker: 0, effects: 'vibrato=f=9:d=0.9,asetrate=22050*1.28,aresample=22050,atempo=0.78,aecho=0.8:0.7:35:0.35,highpass=f=250,lowpass=f=4200' },
  robot: { label: 'Robot', emoji: '🤖', model: 'tom', speaker: 0, effects: 'afftfilt=real=hypot(re,im)*sin(0.55*atan2(im,re)):imag=hypot(re,im)*cos(0.55*atan2(im,re)),asetrate=22050*0.94,aresample=22050,atempo=1.064' },
  chipmunk: { label: 'Écureuil (voix aiguë)', emoji: '🐿️', model: 'siwis', speaker: 0, effects: 'asetrate=22050*1.36,aresample=22050,atempo=0.735,highpass=f=250' },
  demon: { label: 'Démon (grave)', emoji: '😈', model: 'upmc', speaker: 1, effects: 'asetrate=22050*0.72,aresample=22050,atempo=1.389,vibrato=f=4:d=0.35,aecho=0.8:0.6:60:0.3,lowpass=f=3200' },
}

// Alias pratiques (français / anglais) -> clé de préréglage
const ALIASES = {
  woman: 'femme', female: 'femme', fille: 'femme', f: 'femme',
  man: 'homme', male: 'homme', mec: 'homme', m: 'homme', garcon: 'homme', 'garçon': 'homme',
  femme2: 'femme-2', jessica: 'femme-2',
  homme2: 'homme-2', pierre: 'homme-2', grave: 'homme-2',
  extraterrestre: 'alien', et: 'alien',
  bot: 'robot', androide: 'robot', 'androïde': 'robot',
  aigu: 'chipmunk', ecureuil: 'chipmunk', 'écureuil': 'chipmunk', squirrel: 'chipmunk',
  monster: 'demon', monstre: 'demon', mechant: 'demon', 'méchant': 'demon',
}

export function normalizeVoice(input) {
  const raw = String(input ?? '').trim().toLowerCase().replace(/^la voix\s+/, '').replace(/^voix\s+/, '')
  if (!raw) return null
  if (VOICE_PRESETS[raw]) return raw
  const alias = ALIASES[raw] || ALIASES[raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')]
  return alias && VOICE_PRESETS[alias] ? alias : null
}

export function voicePreset(key) {
  return VOICE_PRESETS[normalizeVoice(key) || DEFAULT_VOICE] || VOICE_PRESETS[DEFAULT_VOICE]
}

export function voiceKey(key) {
  return normalizeVoice(key) || DEFAULT_VOICE
}

/** Liste lisible des voix : [{ key, label, emoji }] */
export function voiceList() {
  return Object.entries(VOICE_PRESETS).map(([key, v]) => ({ key, ...v }))
}
