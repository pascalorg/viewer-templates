import { resolveStairWalkingPaths, type StairNode, type StairSegmentNode } from '@pascal-app/core'
import { type GraphNode, type GraphNodes, levelOf, type V2, type V3 } from './graph.ts'
import { findPath, type Grid, type Obstacle } from './nav.ts'

/* Stairs between floors, and walks that take them. A stair's walking line is Pascal's own (the
   ideal ascent line its stair tool draws), turned onto the lower floor's plan: agents climb the
   real steps. Its footprint is out of bounds on both floors (on the lower one it is the stair, on
   the upper one the hole above it), so the only way onto it is from its foot or its top. */

/** A stair: the floors it joins, its width, its rise, and its walking line from the foot up, as
    plan (x, z) with the height above the lower floor in the middle: [x, height, z]. */
export type Stair = { id: string; from: string; to: string; width: number; rise: number; line: V3[] }

/** A point of a walk: plan (x, z), and the height above its leg's floor while on a stair. */
export type Way = [number, number, number?]
/** A walk on one floor: the floor, and the points to walk through. A walk across floors is a leg
    per floor; a leg that ends on a stair ends at its top (or foot) and the next leg starts there. */
export type Leg = { levelId: string; path: Way[] }

export function readStairs(nodes: GraphNodes, all: GraphNode[], levels: GraphNode[]): Stair[] {
  const stairs: Stair[] = []
  for (const n of all) {
    if (n.type !== 'stair') continue
    const raw = n as unknown as StairNode
    const from = raw.fromLevelId ?? levelOf(nodes, n.id)
    if (!from) continue
    const fromLevel = nodes[from]
    // the floor above, in the same building, when the stair doesn't say
    const above = levels.filter((l) => l.parentId === fromLevel?.parentId && (l.level ?? 0) > (fromLevel?.level ?? 0))
      .sort((a, b) => (a.level ?? 0) - (b.level ?? 0))[0]
    const to = raw.toLevelId ?? above?.id
    if (!to || to === from || !nodes[to]) continue
    const segments = (n.children ?? []).map((id) => nodes[id]).filter((s): s is GraphNode => s?.type === 'stair-segment' && s.visible !== false) as unknown as StairSegmentNode[]
    const rise = raw.totalRise ?? (segments.length ? segments.reduce((h, s) => h + (s.height ?? 0), 0) : fromLevel?.height ?? 2.5)
    const paths = resolveStairWalkingPaths(raw, segments, rise)
    // a stair broken by a hidden segment can't be walked
    if (paths.length !== 1 || paths[0]!.length < 2) continue
    const [px, py, pz] = raw.position ?? [0, 0, 0]
    const c = Math.cos(raw.rotation ?? 0)
    const s = Math.sin(raw.rotation ?? 0)
    // Pascal's own turn for stairs (rotateXZ)
    const line = paths[0]!.map(([x, y, z]): V3 => [px + x * c + z * s, py + y, pz - x * s + z * c])
    const width = Math.max(raw.width ?? 1, ...segments.map((s) => s.width ?? 0))
    stairs.push({ id: n.id, from, to, width, rise: line.at(-1)![1], line })
  }
  return stairs
}

/** A stair's footprint as boxes along its walking line, for the walk grids of both its floors. */
export function stairObstacles(stair: Stair): Obstacle[] {
  const out: Obstacle[] = []
  for (let i = 1; i < stair.line.length; i++) {
    const [ax, , az] = stair.line[i - 1]!
    const [bx, , bz] = stair.line[i]!
    const len = Math.hypot(bx - ax, bz - az)
    if (len < 1e-6) continue
    out.push({ center: [(ax + bx) / 2, (az + bz) / 2], half: [stair.width / 2, len / 2], yaw: Math.atan2(bx - ax, bz - az) })
  }
  return out
}

/** A walk from one floor to another (or on one floor), up and down the stairs it needs: the
    fewest stairs, and of those, the nearest. Null when no walk joins them. */
export function routeAcross(grids: Map<string, Grid | null>, stairs: Stair[], fromLevel: string, from: V2, toLevel: string, to: V2): Leg[] | null {
  // the floors in order, by breadth-first search over the stairs
  const hops = hopsBetween(stairs, fromLevel, toLevel)
  if (!hops) return null
  const legs: Leg[] = []
  let level = fromLevel
  let at = from
  for (const options of hops) {
    const grid = grids.get(level)
    if (!grid) return null
    let best: { stair: Stair; up: boolean; points: V2[]; length: number } | null = null
    for (const { stair, up } of options) {
      const foot = up ? stair.line[0]! : stair.line.at(-1)!
      const r = findPath(grid, at, [foot[0], foot[2]])
      if (r && (!best || r.length < best.length)) best = { stair, up, points: r.points, length: r.length }
    }
    if (!best) return null
    const { stair, up } = best
    const line = up ? stair.line : [...stair.line].reverse()
    // heights on the way down are below the upper floor, where the leg starts
    const ways: Way[] = [...best.points.slice(1), ...line.slice(1).map(([x, y, z]): Way => [x, z, up ? y : y - stair.rise])]
    legs.push({ levelId: level, path: ways })
    level = up ? stair.to : stair.from
    const end = line.at(-1)!
    at = [end[0], end[2]]
  }
  const grid = grids.get(level)
  if (!grid) return null
  const r = findPath(grid, at, to)
  if (!r) return null
  legs.push({ levelId: level, path: r.points.slice(1) })
  return legs
}

/** For each floor change, the stairs that make it (and which way), or null if there is none. */
function hopsBetween(stairs: Stair[], fromLevel: string, toLevel: string): { stair: Stair; up: boolean }[][] | null {
  if (fromLevel === toLevel) return []
  const prev = new Map<string, string>([[fromLevel, '']])
  const queue = [fromLevel]
  while (queue.length) {
    const level = queue.shift()!
    if (level === toLevel) break
    for (const s of stairs) {
      for (const next of s.from === level ? [s.to] : s.to === level ? [s.from] : []) {
        if (prev.has(next)) continue
        prev.set(next, level)
        queue.push(next)
      }
    }
  }
  if (!prev.has(toLevel)) return null
  const order: string[] = []
  for (let l = toLevel; l; l = prev.get(l)!) order.unshift(l)
  const hops: { stair: Stair; up: boolean }[][] = []
  for (let i = 1; i < order.length; i++) {
    const a = order[i - 1]!
    const b = order[i]!
    hops.push(stairs.filter((s) => (s.from === a && s.to === b) || (s.from === b && s.to === a)).map((stair) => ({ stair, up: stair.from === a })))
  }
  return hops
}
