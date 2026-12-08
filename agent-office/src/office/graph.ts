/* The parts of a Pascal scene graph the office reads, and where things are on a level's plan.
   Graph only: no three.js, so it runs the same in the viewer, in a test and on a saved scene file.
   Plan coordinates are a level's own (x, z) in metres; the building's transform turns them into
   world coordinates, which only the renderer needs. */

export type V2 = [number, number]
export type V3 = [number, number, number]

export type GraphNode = {
  id: string
  type: string
  name?: string
  parentId?: string | null
  children?: string[]
  visible?: boolean
  position?: V3
  rotation?: V3
  scale?: V3
  polygon?: V2[] | { points?: V2[] }
  holes?: V2[][]
  /** Walls. */
  start?: V2
  end?: V2
  thickness?: number
  height?: number
  frontSide?: string
  backSide?: string
  /** Doors and windows: their wall, their opening's width. */
  wallId?: string
  width?: number
  doorType?: string
  /** Doors: 'opening' for a doorway with no leaf. */
  openingKind?: string
  /** Swinging doors: the hinges' side and the way the leaf swings (Pascal's door), and the frame. */
  hingesSide?: string
  swingDirection?: string
  frameThickness?: number
  /** Levels. */
  level?: number
  /** Catalog items. */
  asset?: { name?: string; category?: string; tags?: string[]; dimensions?: V3 }
  /** Procedural items: the recipe and the values of its parameters. */
  recipe?: unknown
  parameters?: Record<string, number>
}
export type GraphNodes = Record<string, GraphNode | undefined>

export const polygonOf = (n: GraphNode): V2[] => (Array.isArray(n.polygon) ? n.polygon : (n.polygon?.points ?? []))

export function inside([x, z]: V2, poly: V2[]): boolean {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]!
    const [xj, zj] = poly[j]!
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit
  }
  return hit
}

/** The level a node stands on, through its parents. */
export function levelOf(nodes: GraphNodes, id: string): string | null {
  for (let at = nodes[id]; at; at = at.parentId ? nodes[at.parentId] : undefined) if (at.type === 'level') return at.id
  return null
}

/** A wall's line on the plan: its start, unit direction and length. */
export function wallLine(wall: GraphNode) {
  const [sx, sz] = wall.start ?? [0, 0]
  const [ex, ez] = wall.end ?? [0, 0]
  const length = Math.hypot(ex - sx, ez - sz) || 1
  return { sx, sz, dx: (ex - sx) / length, dz: (ez - sz) / length, length }
}

/** Where a node is on its level's plan, and its turn about y (three.js: local +z goes to
    (sin yaw, cos yaw)). A wall's children sit along it (x is the distance from its start); an item
    on an item moves and turns with it. Same rule as home-assistant's `graphPlacement`. */
export type Placement = { position: V3; yaw: number }
export function placementOf(nodes: GraphNodes, id: string): Placement {
  const node = nodes[id]
  if (!node) return { position: [0, 0, 0], yaw: 0 }
  const [x, y, z] = node.position ?? [0, 0, 0]
  const own = node.rotation?.[1] ?? 0
  const parent = node.parentId ? nodes[node.parentId] : undefined
  if (parent?.type === 'wall') {
    const w = wallLine(parent)
    return { position: [w.sx + w.dx * x - w.dz * z, y, w.sz + w.dz * x + w.dx * z], yaw: Math.atan2(-w.dz, w.dx) + own }
  }
  if (parent?.type === 'item' || parent?.type === 'procedural-item') {
    const base = placementOf(nodes, parent.id)
    const [px, pz] = toPlan(base, [x, z])
    return { position: [px, base.position[1] + y, pz], yaw: base.yaw + own }
  }
  return { position: [x, y, z], yaw: own }
}

/** A point in a placed thing's own (x, z) on the plan. */
export function toPlan(place: Placement, [x, z]: V2): V2 {
  const c = Math.cos(place.yaw)
  const s = Math.sin(place.yaw)
  return [place.position[0] + c * x + s * z, place.position[2] - s * x + c * z]
}

/** A plan point in a placed thing's own (x, z). */
export function toLocal(place: Placement, [x, z]: V2): V2 {
  const dx = x - place.position[0]
  const dz = z - place.position[2]
  const c = Math.cos(place.yaw)
  const s = Math.sin(place.yaw)
  return [c * dx - s * dz, s * dx + c * dz]
}

/** The yaw that turns a model's front (+z) toward a plan direction. */
export const yawFacing = (dx: number, dz: number) => Math.atan2(dx, dz)

/** The transform from a level's plan to world space: the building's position and turn. */
export function buildingTransform(nodes: GraphNodes, levelId: string): Placement {
  const level = nodes[levelId]
  const building = level?.parentId ? nodes[level.parentId] : undefined
  return { position: building?.position ?? [0, 0, 0], yaw: building?.rotation?.[1] ?? 0 }
}
