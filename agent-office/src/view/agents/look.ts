import type { WorkerStatus } from '../../agents/events'

/* How agents look: a shirt per vendor, skin and hair per worker (stable from its id), a ring per
   status. Swap these for your own team's colours. */

export const VENDOR: Record<string, string> = {
  anthropic: '#d97757',
  openai: '#10a37f',
  google: '#4285f4',
  xai: '#64748b',
  meta: '#0866ff',
  mistral: '#fa520f',
}
export const vendorColor = (vendor?: string) => VENDOR[vendor?.toLowerCase() ?? ''] ?? '#8b5cf6'

const SKIN = ['#f6d2b8', '#e9b48f', '#c98e69', '#a36a47', '#7a4b31', '#f1c7a6']
/** A cheek tint per skin tone, warm and never chalky. */
const BLUSH = ['#eba098', '#de907d', '#c47561', '#a65a49', '#8a483a', '#e89b8d']
const HAIR = ['#2b2118', '#4a3121', '#7b4b2a', '#c58c4b', '#e8c27a', '#9aa0a6', '#ff8fb1', '#1f2937', '#b45309']
const PANTS = ['#1f2a44', '#334155', '#3f3f46', '#1e3a5f', '#4b5563']

function hash(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

export function personOf(id: string) {
  const h = hash(id)
  const skin = h % SKIN.length
  return {
    skin: SKIN[skin]!,
    blush: BLUSH[skin]!,
    hair: HAIR[(h >>> 4) % HAIR.length]!,
    pants: PANTS[(h >>> 8) % PANTS.length]!,
    /** 0: short with a sweep, 1: bun, 2: bob, 3: ponytail, 4: curls. */
    style: (h >>> 12) % 5,
    /** A little taller or shorter, so a group never looks cloned (0.94 to 1.06). */
    height: 0.94 + ((h >>> 16) % 13) * 0.01,
    /** About one in four wears glasses. */
    glasses: ((h >>> 20) & 3) === 0,
  }
}

/** What a vendor's agents wear besides the shirt's colour, so a team reads from any side: Claude's
    a cream knit collar and cuffs, OpenAI's headphones, Gemini's light sleeves, blue cuffs and four
    coloured dots at the back of the collar. */
export type Outfit = { shirt: string; sleeve: string; shoe: string; kind: 'knit' | 'tech' | 'raglan' | 'plain' }
export function outfitOf(vendor?: string): Outfit {
  const key = vendor?.toLowerCase() ?? ''
  const shirt = vendorColor(key)
  if (key === 'anthropic') return { shirt, sleeve: shirt, shoe: '#6b4c3b', kind: 'knit' }
  if (key === 'openai') return { shirt, sleeve: shirt, shoe: '#1e242c', kind: 'tech' }
  if (key === 'google') return { shirt, sleeve: '#f1f5f9', shoe: '#e2e8f0', kind: 'raglan' }
  return { shirt, sleeve: shirt, shoe: '#2b2f36', kind: 'plain' }
}

/** Status colours, as the panel's groups have them (`GROUP` in ./ui). */
export const STATUS: Record<WorkerStatus, { color: string; label: string }> = {
  working: { color: '#2563eb', label: 'Working' },
  waiting_human: { color: '#f0a015', label: 'Needs you' },
  blocked: { color: '#c62f26', label: 'Stuck' },
  idle: { color: '#7b8494', label: 'Idle' },
  offline: { color: '#7b8494', label: 'Left' },
}

/** "4m", "1h 5m", "12s". */
export function elapsed(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
