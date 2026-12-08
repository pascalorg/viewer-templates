import type { V2 } from './graph.ts'
import { inside } from './graph.ts'

/* Where an agent can walk on one level: a grid over the floor, blocked by walls (except where a
   door opens), by furniture, and by everything off the floor. A* finds a route on it and a
   line-of-sight pass straightens it, so agents walk in straight lines and turn at corners. */

export type Obstacle = { center: V2; half: V2; yaw: number }
export type WallSpan = { start: V2; end: V2; thickness: number; openings: { at: number; width: number }[] }
/** A door's leaf where it stands open, from its hinge to its far edge. */
export type Leaf = { hinge: V2; tip: V2 }
export type GridInput = { floors: V2[][]; holes?: V2[][]; walls: WallSpan[]; obstacles: Obstacle[]; leaves?: Leaf[] }

/** How near an open leaf's line an agent's middle may come (m): a body's half width, not the
    walls' full padding, so a doorway beside a leaf stays wide enough to walk. */
const LEAF_REACH = 0.17

export const FREE = 0
export const WALL = 1
export const ITEM = 2
export const OFF = 3

export type Grid = {
  origin: V2
  cell: number
  cols: number
  rows: number
  /** One of FREE, WALL, ITEM, OFF per cell, row-major from `origin`. */
  cells: Uint8Array
}

export type GridOptions = {
  /** Cell size in metres. */
  cell?: number
  /** An agent's radius: walls and furniture are padded by it. */
  radius?: number
}

function segmentDistance([x, z]: V2, [sx, sz]: V2, [ex, ez]: V2) {
  const dx = ex - sx
  const dz = ez - sz
  const len2 = dx * dx + dz * dz || 1
  const t = Math.max(0, Math.min(1, ((x - sx) * dx + (z - sz) * dz) / len2))
  return { d: Math.hypot(sx + dx * t - x, sz + dz * t - z), along: t * Math.sqrt(len2) }
}

export function buildGrid(input: GridInput, options: GridOptions = {}): Grid {
  const cell = options.cell ?? 0.25
  const radius = options.radius ?? 0.25
  const pts = input.floors.flat()
  const minX = Math.min(...pts.map((p) => p[0])) - cell
  const minZ = Math.min(...pts.map((p) => p[1])) - cell
  const maxX = Math.max(...pts.map((p) => p[0])) + cell
  const maxZ = Math.max(...pts.map((p) => p[1])) + cell
  const cols = Math.ceil((maxX - minX) / cell)
  const rows = Math.ceil((maxZ - minZ) / cell)
  const cells = new Uint8Array(cols * rows)
  const grid: Grid = { origin: [minX, minZ], cell, cols, rows, cells }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const p = centerOf(grid, c, r)
      const onFloor = input.floors.some((f) => inside(p, f)) && !(input.holes ?? []).some((h) => inside(p, h))
      if (!onFloor) cells[r * cols + c] = OFF
    }
  }

  // walls, padded by the agent's radius, open where a door is (less a margin so agents pass its middle)
  for (const w of input.walls) {
    const reach = w.thickness / 2 + radius
    forCellsNear(grid, [w.start, w.end], reach, (i, p) => {
      if (cells[i] === OFF) return
      const { d, along } = segmentDistance(p, w.start, w.end)
      if (d > reach) return
      const open = w.openings.some((o) => Math.abs(along - o.at) <= o.width / 2 - Math.min(0.15, o.width / 4))
      if (!open) cells[i] = WALL
    })
  }

  // open door leaves, as thin as they are: agents keep to either side of one rather than walk
  // through it, and still pass its doorway (the leaf stands at the jamb, off the doorway's middle)
  for (const l of input.leaves ?? []) {
    const reach = LEAF_REACH
    forCellsNear(grid, [l.hinge, l.tip], reach, (i, p) => {
      if (cells[i] !== FREE) return
      if (segmentDistance(p, l.hinge, l.tip).d <= reach) cells[i] = ITEM
    })
  }

  for (const o of input.obstacles) {
    const c = Math.cos(o.yaw)
    const s = Math.sin(o.yaw)
    const hx = o.half[0] + radius
    const hz = o.half[1] + radius
    const corners: V2[] = [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]].map(([x, z]) => [o.center[0] + c * x! + s * z!, o.center[1] - s * x! + c * z!])
    forCellsNear(grid, corners, 0, (i, [x, z]) => {
      if (cells[i] !== FREE) return
      const dx = x - o.center[0]
      const dz = z - o.center[1]
      // into the obstacle's own axes (the inverse of the turn above)
      const lx = c * dx - s * dz
      const lz = s * dx + c * dz
      if (Math.abs(lx) <= hx && Math.abs(lz) <= hz) cells[i] = ITEM
    })
  }
  return grid
}

export const centerOf = (g: Grid, c: number, r: number): V2 => [g.origin[0] + (c + 0.5) * g.cell, g.origin[1] + (r + 0.5) * g.cell]
const cellAt = (g: Grid, [x, z]: V2) => [Math.floor((x - g.origin[0]) / g.cell), Math.floor((z - g.origin[1]) / g.cell)] as const
const within = (g: Grid, c: number, r: number) => c >= 0 && r >= 0 && c < g.cols && r < g.rows

function forCellsNear(g: Grid, pts: V2[], pad: number, fn: (i: number, p: V2) => void) {
  const [c0, r0] = cellAt(g, [Math.min(...pts.map((p) => p[0])) - pad, Math.min(...pts.map((p) => p[1])) - pad])
  const [c1, r1] = cellAt(g, [Math.max(...pts.map((p) => p[0])) + pad, Math.max(...pts.map((p) => p[1])) + pad])
  for (let r = Math.max(0, r0); r <= Math.min(g.rows - 1, r1); r++)
    for (let c = Math.max(0, c0); c <= Math.min(g.cols - 1, c1); c++) fn(r * g.cols + c, centerOf(g, c, r))
}

export function walkable(g: Grid, p: V2): boolean {
  const [c, r] = cellAt(g, p)
  return within(g, c, r) && g.cells[r * g.cols + c] === FREE
}

/** The free cell nearest a point, within `reach` metres, by rings around it. */
export function nearestFree(g: Grid, p: V2, reach = 1.5): V2 | null {
  const [c, r] = cellAt(g, p)
  const rings = Math.ceil(reach / g.cell)
  let best: V2 | null = null
  let bestD = Infinity
  for (let k = 0; k <= rings && !best; k++) {
    for (let dr = -k; dr <= k; dr++) {
      for (let dc = -k; dc <= k; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== k) continue
        const cc = c + dc
        const rr = r + dr
        if (!within(g, cc, rr) || g.cells[rr * g.cols + cc] !== FREE) continue
        const q = centerOf(g, cc, rr)
        const d = Math.hypot(q[0] - p[0], q[1] - p[1])
        if (d < bestD) [best, bestD] = [q, d]
      }
    }
  }
  return best
}

/** Whether a straight walk from a to b stays on free cells: every cell the line touches, however
    little (Amanatides and Woo's grid traversal, so a corner clipped by a few centimetres counts). */
export function clearLine(g: Grid, a: V2, b: V2): boolean {
  const fx = (a[0] - g.origin[0]) / g.cell
  const fz = (a[1] - g.origin[1]) / g.cell
  const tx = (b[0] - g.origin[0]) / g.cell
  const tz = (b[1] - g.origin[1]) / g.cell
  let c = Math.floor(fx)
  let r = Math.floor(fz)
  const endC = Math.floor(tx)
  const endR = Math.floor(tz)
  const dx = tx - fx
  const dz = tz - fz
  const stepC = Math.sign(dx)
  const stepR = Math.sign(dz)
  const deltaC = stepC ? Math.abs(1 / dx) : Infinity
  const deltaR = stepR ? Math.abs(1 / dz) : Infinity
  let maxC = stepC > 0 ? (c + 1 - fx) * deltaC : stepC < 0 ? (fx - c) * deltaC : Infinity
  let maxR = stepR > 0 ? (r + 1 - fz) * deltaR : stepR < 0 ? (fz - r) * deltaR : Infinity
  const free = (cc: number, rr: number) => within(g, cc, rr) && g.cells[rr * g.cols + cc] === FREE
  for (let guard = 0; guard < g.cols + g.rows + 4; guard++) {
    if (!free(c, r)) return false
    if (c === endC && r === endR) return true
    if (Math.abs(maxC - maxR) < 1e-12) {
      // through a corner exactly: both neighbours must be free, as for a diagonal step
      if (!free(c + stepC, r) || !free(c, r + stepR)) return false
      c += stepC
      r += stepR
      maxC += deltaC
      maxR += deltaR
    } else if (maxC < maxR) {
      c += stepC
      maxC += deltaC
    } else {
      r += stepR
      maxR += deltaR
    }
  }
  return true
}

export type Path = { points: V2[]; length: number }

/** A walk from `from` to `to`. Both may sit off the free cells (a seat inside a sofa's
    footprint): the walk joins the grid at the nearest free cell and leaves it for the last step. */
export function findPath(g: Grid, from: V2, to: V2): Path | null {
  const start = walkable(g, from) ? from : nearestFree(g, from)
  const goal = walkable(g, to) ? to : nearestFree(g, to)
  if (!start || !goal) return null
  const path = search(g, from, to, start, goal)
  if (path || goal === to) return path
  // a spot inside its item (a lounger in a row of them): the nearest free cell may be a closed-in
  // gap; walk to the nearest one that can be reached instead
  const near = nearestReachable(g, start, to)
  return near ? search(g, from, to, start, near) : null
}

/** The free cell nearest `p` (within `reach` metres) that a walk from `start` reaches. */
function nearestReachable(g: Grid, start: V2, p: V2, reach = 1.5): V2 | null {
  const [sc, sr] = cellAt(g, start)
  const seen = new Uint8Array(g.cols * g.rows)
  const queue = [sr * g.cols + sc]
  seen[queue[0]!] = 1
  let best: V2 | null = null
  let bestD = reach
  for (let k = 0; k < queue.length; k++) {
    const i = queue[k]!
    const c = i % g.cols
    const r = (i - c) / g.cols
    const q = centerOf(g, c, r)
    const d = Math.hypot(q[0] - p[0], q[1] - p[1])
    if (d < bestD) [best, bestD] = [q, d]
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const cc = c + dc
        const rr = r + dr
        if ((!dr && !dc) || !within(g, cc, rr)) continue
        const j = rr * g.cols + cc
        if (seen[j] || g.cells[j] !== FREE) continue
        if (dr && dc && (g.cells[r * g.cols + cc] !== FREE || g.cells[rr * g.cols + c] !== FREE)) continue
        seen[j] = 1
        queue.push(j)
      }
    }
  }
  return best
}

function search(g: Grid, from: V2, to: V2, start: V2, goal: V2): Path | null {
  const [sc, sr] = cellAt(g, start)
  const [gc, gr] = cellAt(g, goal)
  const n = g.cols * g.rows
  const cost = new Float64Array(n).fill(Infinity)
  const came = new Int32Array(n).fill(-1)
  const closed = new Uint8Array(n)
  const heap = new MinHeap()
  const startI = sr * g.cols + sc
  const goalI = gr * g.cols + gc
  const h = (c: number, r: number) => {
    const dx = Math.abs(c - gc)
    const dz = Math.abs(r - gr)
    return Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)
  }
  cost[startI] = 0
  heap.push(startI, h(sc, sr))
  while (heap.size) {
    const i = heap.pop()
    if (i === goalI) break
    if (closed[i]) continue
    closed[i] = 1
    const c = i % g.cols
    const r = (i - c) / g.cols
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue
        const cc = c + dc
        const rr = r + dr
        if (!within(g, cc, rr)) continue
        const j = rr * g.cols + cc
        if (g.cells[j] !== FREE || closed[j]) continue
        // no cutting corners: a diagonal needs both sides free
        if (dr && dc && (g.cells[r * g.cols + cc] !== FREE || g.cells[rr * g.cols + c] !== FREE)) continue
        const next = cost[i]! + (dr && dc ? Math.SQRT2 : 1)
        if (next < cost[j]!) {
          cost[j] = next
          came[j] = i
          heap.push(j, next + h(cc, rr))
        }
      }
    }
  }
  if (startI !== goalI && came[goalI] === -1) return null

  const cellsOnPath: V2[] = []
  for (let i = goalI; i !== -1; i = i === startI ? -1 : came[i]!) {
    const c = i % g.cols
    cellsOnPath.push(centerOf(g, c, (i - c) / g.cols))
  }
  cellsOnPath.reverse()
  cellsOnPath[0] = start
  cellsOnPath[cellsOnPath.length - 1] = goal

  // straighten: from each kept point, jump to the farthest point still in straight sight
  const points: V2[] = [cellsOnPath[0]!]
  for (let k = 0; k < cellsOnPath.length - 1; ) {
    let far = k + 1
    for (let m = cellsOnPath.length - 1; m > k + 1; m--) {
      if (clearLine(g, cellsOnPath[k]!, cellsOnPath[m]!)) {
        far = m
        break
      }
    }
    points.push(cellsOnPath[far]!)
    k = far
  }
  if (start !== from) points.unshift(from)
  if (goal !== to) points.push(to)
  let length = 0
  for (let k = 1; k < points.length; k++) length += Math.hypot(points[k]![0] - points[k - 1]![0], points[k]![1] - points[k - 1]![1])
  return { points, length }
}

class MinHeap {
  private ids: number[] = []
  private keys: number[] = []
  get size() {
    return this.ids.length
  }
  push(id: number, key: number) {
    const { ids, keys } = this
    let i = ids.length
    ids.push(id)
    keys.push(key)
    while (i > 0) {
      const p = (i - 1) >> 1
      if (keys[p]! <= key) break
      ids[i] = ids[p]!
      keys[i] = keys[p]!
      i = p
    }
    ids[i] = id
    keys[i] = key
  }
  pop(): number {
    const { ids, keys } = this
    const top = ids[0]!
    const lastId = ids.pop()!
    const lastKey = keys.pop()!
    if (ids.length) {
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        if (l >= ids.length) break
        const r = l + 1
        const m = r < ids.length && keys[r]! < keys[l]! ? r : l
        if (keys[m]! >= lastKey) break
        ids[i] = ids[m]!
        keys[i] = keys[m]!
        i = m
      }
      ids[i] = lastId
      keys[i] = lastKey
    }
    return top
  }
}
