import { getLevelDisplayName } from '@pascal-app/core'
import type { GraphNodes } from './graph'

/* The floors a viewer of the office can be seen on, top first (the view shows one with the floors
   above it cut away: `view/floors.ts`). */

/** A floor the picker offers, top first. `id` null is the roof view: every level, roofs on. */
export type Floor = { id: string | null; name: string; index: number }

const ROOF_KINDS = new Set(['roof', 'roof-segment'])

/**
 * The floors to choose from, top first: each level with something on it other than roofs, and above
 * them the roof view when the building has a roof (named after a level that holds only the roof).
 */
export function floorsOf(nodes: GraphNodes): Floor[] {
  const all = Object.values(nodes)
  const levels = all
    .filter((n): n is NonNullable<typeof n> => n?.type === 'level' && n.visible !== false)
    .sort((a, b) => (b.level ?? 0) - (a.level ?? 0))
  const kidsOf = (id: string) => all.filter((n) => n?.parentId === id)
  const floors: Floor[] = []
  let roofLevel: (typeof levels)[number] | undefined
  for (const level of levels) {
    const kids = kidsOf(level.id)
    if (!kids.length) continue
    if (kids.every((k) => ROOF_KINDS.has(k!.type))) roofLevel ??= level
    else floors.push({ id: level.id, name: getLevelDisplayName({ name: level.name, level: level.level ?? 0 } as never), index: level.level ?? 0 })
  }
  if (all.some((n) => n?.type === 'roof')) {
    floors.unshift({ id: null, name: roofLevel?.name?.trim() || 'Roof', index: Number.POSITIVE_INFINITY })
  }
  return floors
}

/** The floor shown at first: the top floor under the roof, so the rooms and the agents show. */
export const firstFloor = (floors: readonly Floor[]) => floors.find((f) => f.id !== null) ?? null
