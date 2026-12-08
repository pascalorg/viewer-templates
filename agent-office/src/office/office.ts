import { classifyItem, type FurnitureKind, normalize, WALK_OVER } from './classify.ts'
import {
  type GraphNode, type GraphNodes, inside, levelOf, type Placement, placementOf, polygonOf, toLocal, toPlan, type V2, wallLine, yawFacing,
} from './graph.ts'
import { buildGrid, findPath, type Grid, type Leaf, type Obstacle, type WallSpan } from './nav.ts'
import { boxOf, type Box, type Recipe, recipeShapes, type ShapeBox, shapesNamed } from './recipe.ts'
import { readStairs, type Stair, stairObstacles } from './stairs.ts'

/* An office read from a Pascal scene graph: its rooms with a suggested role, its furniture, the
   spots where an agent can work, meet, rest or play, a walk grid per level, and what looks wrong.
   Everything here is a suggestion a manager can override in viewer settings. */

/** A screen's piece of a model, by its id (its label when no id says). */
/** How far around the building its ground is walked, when a stair starts outdoors (m). */
const YARD_M = 3
/** The ground around these points, a rectangle YARD_M wider on every side. */
function yardAround(pts: V2[]): V2[] {
  const xs = pts.map((p) => p[0])
  const zs = pts.map((p) => p[1])
  const [x0, x1, z0, z1] = [Math.min(...xs) - YARD_M, Math.max(...xs) + YARD_M, Math.min(...zs) - YARD_M, Math.max(...zs) + YARD_M]
  return [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]
}
/** Structures walked under (a pergola, a gazebo): only their corner posts block the way. */
const CANOPY = /\b(pergolas?|gazebos?|canop(y|ies)|awnings?|arbou?rs?|pavilions?)\b/
/** A canopy's corner post, half its side (m). */
const POST_M = 0.12
const SCREEN = /screen|scr_|display|panel/i
/** A light's material slot, by its id or name: an LED, a glow, a lamp. */
const LIGHT = /\b(led|leds|glow|neon|lamp|light|lights)\b|led_/i

/** What a room is for. Suggested from its name, then from what is in it. */
export type RoomRole = 'lead' | 'work' | 'research' | 'infra' | 'meeting' | 'lounge' | 'play' | 'hub' | 'restroom' | 'other'

/** What an agent does at a spot. */
export type SpotKind = 'work' | 'meeting' | 'lounge' | 'coffee' | 'play' | 'infra' | 'entrance'

export type Room = { id: string; name: string; levelId: string; polygon: V2[]; role: RoomRole; roleFrom: 'name' | 'contents' | 'settings' | 'none'; area: number }

export type Furnishing = {
  id: string
  name: string
  kind: FurnitureKind
  kindFrom: 'tags' | 'name' | 'settings' | 'none'
  /** Turned off in settings: no seats or spots, still in the way. */
  off?: boolean
  levelId: string
  roomId: string | null
  place: Placement
  /** Its extent in its own space (x, y, z), when known. */
  box: Box | null
  /** Which side of it a person uses, in its own z: +1 or −1, when its pieces tell (a keyboard). */
  useSide: 1 | -1 | null
  /** Where its screens are, on the plan (desk monitors, a display's panel). */
  screens: V2[]
  /** The same screens in its own space, with their size: what the viewer lights up. */
  screenShapes: ShapeBox[]
  /** Every shape of a procedural item, in its own space (empty for catalog items). */
  shapes: ShapeBox[]
  /** Its lights (LED strips, status lights, glowing accents), not its screens: what glows at night. */
  lights: ShapeBox[]
}

export type Spot = {
  id: string
  kind: SpotKind
  levelId: string
  roomId: string | null
  /** Where the agent ends up, on the plan, and which way it faces. */
  position: V2
  yaw: number
  /** Seated (a chair, a sofa) or standing. */
  pose: 'sit' | 'stand'
  /** The furniture it belongs to: the seat, and what it faces (a desk, a table). */
  itemId: string | null
  facesItemId: string | null
}

export type Issue =
  | { kind: 'seat-behind-desk'; chairId: string; deskId: string; message: string }
  | { kind: 'unreachable-spot'; spotId: string; message: string }
  | { kind: 'no-entrance'; levelId: string; message: string }

export type Level = { id: string; name: string; index: number; grid: Grid | null }

/** A door agents walk through (not a bare opening, which has no leaf): its middle on the plan,
    its wall's direction there (a unit vector), its width, and its leaves where they stand open
    (none for a sliding or a folding door). */
export type Door = { id: string; levelId: string; center: V2; along: V2; width: number; leaves: Leaf[] }

export type Office = { levels: Level[]; rooms: Room[]; furniture: Furnishing[]; spots: Spot[]; doors: Door[]; stairs: Stair[]; issues: Issue[] }

/** What a manager changed (viewer settings): a room's role; an item's kind, or off; a desk used
    from its other side (its keyboard was modelled on the far side). Unknown ids are ignored. */
export type OfficeOverrides = {
  rooms?: Record<string, { role?: RoomRole }>
  items?: Record<string, { kind?: FurnitureKind | 'off'; flip?: boolean }>
}

const ROOM_WORDS: [RoomRole, RegExp][] = [
  ['restroom', /\b(rest ?rooms?|toilets?|wc|bath(rooms?)?|lavatory|washrooms?|showers?|sanitaires?)\b/],
  ['infra', /\b(servers?|ops|infra(structure)?|it|data|racks?|machines?|compute|network)\b/],
  ['meeting', /\b(conference|meeting|war ?rooms?|board(room)?|huddle|reunion|salle de reunion)\b/],
  ['lounge', /\b(lounge|cafe|cafeteria|break|kitchen(ette)?|pantry|coffee|canteen|detente)\b/],
  ['play', /\b(sports?|gym|fitness|game(s| room)?|play|rec(reation)?|wellness|yoga)\b/],
  ['lead', /\b(exec(utive)?|ceo|cto|director|lead|manager|conductor|boss|principal|direction)\b/],
  ['research', /\b(research|lab(oratory)?|deep|study|library|r ?d|recherche)\b/],
  ['hub', /\b(hub|open ?space|atrium|lobby|entr(y|ance|ee)|reception|hall|commons?|bullpen)\b/],
  ['work', /\b(engineering|dev(elopment)?|builders?|studio|office|bureau|workspace|desks?|pods?)\b/],
]

function roleFromName(name: string): RoomRole | null {
  const t = normalize(name)
  for (const [role, re] of ROOM_WORDS) if (re.test(t)) return role
  return null
}

function roleFromContents(kinds: FurnitureKind[]): RoomRole | null {
  const has = (k: FurnitureKind) => kinds.includes(k)
  if (has('toilet')) return 'restroom'
  if (has('server')) return 'infra'
  if (has('conference-table')) return 'meeting'
  if (has('treadmill') || has('fitness') || has('game-table')) return 'play'
  if (has('desk')) return 'work'
  if (has('sofa') || has('coffee')) return 'lounge'
  return null
}

const areaOf = (poly: V2[]) => Math.abs(poly.reduce((s, [x, z], i) => {
  const [nx, nz] = poly[(i + 1) % poly.length]!
  return s + x * nz - nx * z
}, 0)) / 2

/** How far a chair may be from a table's edge and still belong to it. */
const PAIR_M = 0.8
/** Seats along a sofa: one per this many metres of seat. */
const SOFA_SEAT_M = 0.65
/** Distance from a thing's edge at which a standing agent waits in front of it. */
const STAND_M = 0.4

export function readOffice(nodes: GraphNodes, overrides: OfficeOverrides = {}): Office {
  const all = Object.values(nodes).filter((n): n is GraphNode => !!n && n.visible !== false)
  const levelNodes = all.filter((n) => n.type === 'level').sort((a, b) => (a.level ?? 0) - (b.level ?? 0))

  const rooms: Room[] = all
    .filter((n) => n.type === 'zone')
    .map((z) => {
      const polygon = polygonOf(z)
      return { id: z.id, name: z.name ?? z.id, levelId: levelOf(nodes, z.id) ?? '', polygon, role: 'other' as RoomRole, roleFrom: 'none' as Room['roleFrom'], area: areaOf(polygon) }
    })
  const roomAt = (levelId: string, p: V2) => rooms.find((r) => r.levelId === levelId && inside(p, r.polygon))?.id ?? null

  // ---- furniture
  const furniture: Furnishing[] = []
  for (const n of all) {
    if (n.type !== 'item' && n.type !== 'procedural-item') continue
    const levelId = levelOf(nodes, n.id)
    if (!levelId) continue
    const place = placementOf(nodes, n.id)
    const auto = classifyItem(n)
    const set = overrides.items?.[n.id]
    const off = set?.kind === 'off'
    const kind: FurnitureKind = set?.kind === undefined ? auto.kind : set.kind === 'off' ? 'other' : set.kind
    const from: Furnishing['kindFrom'] = set?.kind ? 'settings' : auto.from
    let box: Box | null = null
    let useSide: Furnishing['useSide'] = null
    let screens: V2[] = []
    let screenShapes: ShapeBox[] = []
    let shapes: ShapeBox[] = []
    if (n.recipe) {
      shapes = recipeShapes(n.recipe as Recipe, n.parameters ?? {})
      box = boxOf(shapes)
      const keys = shapesNamed(shapes, /keyboard|kbd/i)
      if (keys.length) useSide = keys[0]!.center[2] >= 0 ? 1 : -1
      if (useSide && set?.flip) useSide = useSide > 0 ? -1 : 1
      // the screen's own pieces when they are named (a display's credenza shares its label)
      const named = shapes.filter((x) => SCREEN.test(x.id))
      screenShapes = named.length ? named : shapesNamed(shapes, SCREEN)
      screens = screenShapes.map((s) => toPlan(place, [s.center[0], s.center[2]]))
    } else if (n.asset?.dimensions) {
      const [w, h, d] = n.asset.dimensions
      const [kx, ky, kz] = n.scale ?? [1, 1, 1]
      box = { min: [(-w * kx) / 2, 0, (-d * kz) / 2], max: [(w * kx) / 2, h * ky, (d * kz) / 2] }
    }
    furniture.push({
      id: n.id, name: n.name || (n.recipe as Recipe | undefined)?.name || n.asset?.name || n.id, kind, kindFrom: from, levelId,
      roomId: roomAt(levelId, [place.position[0], place.position[2]]), place, box, useSide, screens, screenShapes, shapes,
      lights: shapes.filter((x) => !screenShapes.includes(x) && LIGHT.test(`${x.slot ?? ''} ${x.slotLabel ?? ''}`) && !SCREEN.test(x.slot ?? '')),
      ...(off ? { off } : {}),
    })
  }

  // ---- room roles: the name first, then what is in the room
  for (const room of rooms) {
    const named = roleFromName(room.name)
    if (named) [room.role, room.roleFrom] = [named, 'name']
    else {
      const byContents = roleFromContents(furniture.filter((f) => f.roomId === room.id).map((f) => f.kind))
      if (byContents) [room.role, room.roleFrom] = [byContents, 'contents']
    }
    const set = overrides.rooms?.[room.id]?.role
    if (set) [room.role, room.roleFrom] = [set, 'settings']
  }

  // ---- spots
  const spots: Spot[] = []
  const issues: Issue[] = []
  const add = (s: Omit<Spot, 'id' | 'roomId'>) => spots.push({ ...s, id: `${s.itemId ?? s.levelId}:${s.kind}:${spots.length}`, roomId: roomAt(s.levelId, s.position) })
  const centerOf = (f: Furnishing): V2 => {
    if (!f.box) return [f.place.position[0], f.place.position[2]]
    return toPlan(f.place, [(f.box.min[0] + f.box.max[0]) / 2, (f.box.min[2] + f.box.max[2]) / 2])
  }
  /** A point's distance to a thing's footprint, and the nearest point of it. */
  const toFootprint = (f: Furnishing, p: V2) => {
    const [lx, lz] = toLocal(f.place, p)
    const b = f.box ?? { min: [-0.3, 0, -0.3], max: [0.3, 1, 0.3] }
    const cx = Math.max(b.min[0], Math.min(b.max[0], lx))
    const cz = Math.max(b.min[2], Math.min(b.max[2], lz))
    return { d: Math.hypot(lx - cx, lz - cz), nearest: toPlan(f.place, [cx, cz]) }
  }
  /** A point in front of (+z, or the side it is used from) a thing, `out` metres past its edge. */
  const before = (f: Furnishing, out: number, x = 0, side: 1 | -1 = f.useSide ?? 1): V2 => {
    const edge = side > 0 ? (f.box?.max[2] ?? 0.3) : (f.box?.min[2] ?? -0.3)
    return toPlan(f.place, [x, edge + side * out])
  }
  const facingFrom = (from: V2, to: V2) => yawFacing(to[0] - from[0], to[1] - from[1])

  const tables = furniture.filter((f) => ['desk', 'conference-table', 'table', 'coffee-table', 'game-table'].includes(f.kind))
  const seatedAt = new Set<string>()
  for (const chair of furniture.filter((f) => f.kind === 'chair')) {
    const at: V2 = [chair.place.position[0], chair.place.position[2]]
    let best: { f: Furnishing; d: number; nearest: V2 } | null = null
    for (const t of tables) {
      if (t.levelId !== chair.levelId) continue
      const { d, nearest } = toFootprint(t, at)
      if (d <= PAIR_M && (!best || d < best.d)) best = { f: t, d, nearest }
    }
    if (!best) {
      add({ kind: 'lounge', levelId: chair.levelId, position: at, yaw: chair.place.yaw, pose: 'sit', itemId: chair.id, facesItemId: null })
      continue
    }
    const table = best.f
    seatedAt.add(table.id)
    const kind: SpotKind = table.kind === 'desk' ? 'work' : table.kind === 'conference-table' || table.kind === 'table' ? 'meeting' : table.kind === 'game-table' ? 'play' : 'lounge'
    add({ kind, levelId: chair.levelId, position: at, yaw: facingFrom(at, best.nearest), pose: 'sit', itemId: chair.id, facesItemId: table.id })
    if (table.kind === 'desk' && table.useSide) {
      const [, lz] = toLocal(table.place, at)
      if (Math.sign(lz) !== table.useSide) {
        issues.push({
          kind: 'seat-behind-desk', chairId: chair.id, deskId: table.id,
          message: `"${chair.name}" sits behind "${table.name}": the desk's keyboard and screens face the other way.`,
        })
      }
    }
  }

  for (const f of furniture) {
    const lvl = f.levelId
    switch (f.kind) {
      case 'desk':
        // a desk nobody can sit at is still a workstation: stand at the side it is used from
        if (!seatedAt.has(f.id)) {
          const p = before(f, STAND_M)
          add({ kind: 'work', levelId: lvl, position: p, yaw: facingFrom(p, centerOf(f)), pose: 'stand', itemId: f.id, facesItemId: f.id })
        }
        break
      case 'sofa': {
        const b = f.box
        const width = b ? b.max[0] - b.min[0] : 2
        const n = Math.max(1, Math.floor((width - 0.3) / SOFA_SEAT_M))
        const z = b ? (b.min[2] + b.max[2]) / 2 + 0.08 : 0
        for (let i = 0; i < n; i++) {
          const x = (i - (n - 1) / 2) * SOFA_SEAT_M
          add({ kind: 'lounge', levelId: lvl, position: toPlan(f.place, [x, z]), yaw: f.place.yaw, pose: 'sit', itemId: f.id, facesItemId: null })
        }
        break
      }
      case 'armchair':
        add({ kind: 'lounge', levelId: lvl, position: centerOf(f), yaw: f.place.yaw, pose: 'sit', itemId: f.id, facesItemId: null })
        break
      case 'coffee':
        for (const x of [-0.35, 0.35]) {
          const p = before(f, STAND_M, x)
          add({ kind: 'coffee', levelId: lvl, position: p, yaw: facingFrom(p, toPlan(f.place, [x, 0])), pose: 'stand', itemId: f.id, facesItemId: f.id })
        }
        break
      case 'server': {
        const p = before(f, STAND_M)
        add({ kind: 'infra', levelId: lvl, position: p, yaw: facingFrom(p, centerOf(f)), pose: 'stand', itemId: f.id, facesItemId: f.id })
        break
      }
      case 'game-table': {
        // play from both short ends
        const b = f.box ?? { min: [-1, 0, -0.5], max: [1, 1, 0.5] }
        const alongX = b.max[0] - b.min[0] >= b.max[2] - b.min[2]
        for (const side of [-1, 1]) {
          const local: V2 = alongX ? [side > 0 ? b.max[0] + STAND_M : b.min[0] - STAND_M, (b.min[2] + b.max[2]) / 2] : [(b.min[0] + b.max[0]) / 2, side > 0 ? b.max[2] + STAND_M : b.min[2] - STAND_M]
          const p = toPlan(f.place, local)
          add({ kind: 'play', levelId: lvl, position: p, yaw: facingFrom(p, centerOf(f)), pose: 'stand', itemId: f.id, facesItemId: f.id })
        }
        break
      }
      case 'treadmill':
        add({ kind: 'play', levelId: lvl, position: centerOf(f), yaw: f.place.yaw, pose: 'stand', itemId: f.id, facesItemId: null })
        break
      case 'fitness': {
        const p = before(f, STAND_M)
        add({ kind: 'play', levelId: lvl, position: p, yaw: facingFrom(p, centerOf(f)), pose: 'stand', itemId: f.id, facesItemId: f.id })
        break
      }
      default:
        break
    }
  }

  // ---- doors, entrances and the walk grids
  const walls = all.filter((n) => n.type === 'wall')
  const doors = all.filter((n) => n.type === 'door')
  const doorways: Door[] = []
  const stairs = readStairs(nodes, all, levelNodes)
  const levels: Level[] = levelNodes.map((l, index) => ({ id: l.id, name: l.name ?? `Level ${index}`, index: l.level ?? index, grid: null }))
  for (const level of levels) {
    const lvlWalls = walls.filter((w) => levelOf(nodes, w.id) === level.id)
    const lvlRooms = rooms.filter((r) => r.levelId === level.id)
    const slabs = all.filter((n) => n.type === 'slab' && levelOf(nodes, n.id) === level.id)
    const floors = slabs.length ? slabs.map(polygonOf) : lvlRooms.map((r) => r.polygon)
    if (!floors.length || !floors.some((f) => f.length >= 3)) continue
    // a stair that starts outdoors (along the facade, up to a terrace): the ground around the
    // building is walked too, out of a door and round to its foot
    const lowest = level.index === Math.min(...levels.map((l) => l.index))
    const outdoors = stairs.filter((st) => st.from === level.id).map((st): V2 => [st.line[0]![0], st.line[0]![2]])
      .filter((foot) => !floors.some((f) => f.length >= 3 && inside(foot, f)))
    if (lowest && outdoors.length) floors.push(yardAround([...floors.flat(), ...outdoors]))

    const spans: WallSpan[] = lvlWalls.map((w) => ({
      start: w.start ?? [0, 0], end: w.end ?? [0, 0], thickness: w.thickness ?? 0.15,
      openings: doors.filter((d) => (d.wallId ?? d.parentId) === w.id).map((d) => ({ at: d.position?.[0] ?? 0, width: d.width ?? 0.9 })),
    }))
    const obstacles: Obstacle[] = furniture
      .filter((f) => f.levelId === level.id && f.box && !WALK_OVER.has(f.kind) && f.box.max[1] - f.box.min[1] > 0.08)
      .flatMap((f): Obstacle[] => {
        const half: V2 = [(f.box!.max[0] - f.box!.min[0]) / 2, (f.box!.max[2] - f.box!.min[2]) / 2]
        if (!CANOPY.test(normalize(f.name))) return [{ center: centerOf(f), half, yaw: f.place.yaw }]
        // a pergola or a gazebo is walked under: only its corner posts are in the way
        const [cx, cz] = [(f.box!.min[0] + f.box!.max[0]) / 2, (f.box!.min[2] + f.box!.max[2]) / 2]
        return [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([sx, sz]) => ({
          center: toPlan(f.place, [cx + sx! * (half[0] - POST_M), cz + sz! * (half[1] - POST_M)]),
          half: [POST_M, POST_M] as V2,
          yaw: f.place.yaw,
        }))
      })
    for (const st of stairs) if (st.from === level.id || st.to === level.id) obstacles.push(...stairObstacles(st))

    const here: Door[] = []
    for (const w of lvlWalls) {
      const l = wallLine(w)
      for (const d of doors.filter((d) => (d.wallId ?? d.parentId) === w.id && d.openingKind !== 'opening')) {
        const at = d.position?.[0] ?? 0
        const center: V2 = [l.sx + l.dx * at, l.sz + l.dz * at]
        here.push({ id: d.id, levelId: level.id, center, along: [l.dx, l.dz], width: d.width ?? 0.9, leaves: leavesOf(d, center, [l.dx, l.dz]) })
      }
    }
    doorways.push(...here)
    // a door's leaf where it stands open is in the way even while it is shut: a walk planned past a
    // shut door goes round where its leaf will be, so the door opening for someone never swings
    // into anyone (nor into the one going through, coming along the wall from its hinge side)
    level.grid = buildGrid({ floors, holes: slabs.flatMap((s) => s.holes ?? []), walls: spans, obstacles, leaves: here.flatMap((d) => d.leaves) })

    // entrances: doors in a wall with an exterior side, a step inside
    let entrances = 0
    for (const w of lvlWalls) {
      if (w.frontSide !== 'exterior' && w.backSide !== 'exterior') continue
      const l = wallLine(w)
      for (const d of doors.filter((d) => (d.wallId ?? d.parentId) === w.id)) {
        const at = d.position?.[0] ?? 0
        const mid: V2 = [l.sx + l.dx * at, l.sz + l.dz * at]
        const normals: V2[] = [[-l.dz, l.dx], [l.dz, -l.dx]]
        const inward = normals.find(([nx, nz]) => roomAt(level.id, [mid[0] + nx * 0.6, mid[1] + nz * 0.6]))
        if (!inward) continue
        const p: V2 = [mid[0] + inward[0] * 0.6, mid[1] + inward[1] * 0.6]
        add({ kind: 'entrance', levelId: level.id, position: p, yaw: yawFacing(inward[0], inward[1]), pose: 'stand', itemId: d.id, facesItemId: null })
        entrances++
      }
    }
    // a floor reached by stairs needs no door of its own
    if (!entrances && !stairs.some((st) => st.from === level.id || st.to === level.id) && spots.some((s) => s.levelId === level.id)) {
      issues.push({ kind: 'no-entrance', levelId: level.id, message: `${level.name} has no door to the outside: agents will appear in place.` })
    }

    // every spot should be walkable to from the first entrance (or the first spot)
    const lvlSpots = spots.filter((s) => s.levelId === level.id)
    const origin = lvlSpots.find((s) => s.kind === 'entrance') ?? lvlSpots[0]
    if (origin) {
      for (const s of lvlSpots) {
        if (s === origin) continue
        if (!findPath(level.grid, origin.position, s.position)) {
          issues.push({ kind: 'unreachable-spot', spotId: s.id, message: `No walk reaches the ${s.kind} spot at "${nameOf(furniture, s.itemId)}".` })
        }
      }
    }
  }

  return { levels, rooms, furniture, spots, doors: doorways, stairs, issues }
}

/** Doors that swing: one leaf, or two half leaves (Pascal's `door-system`). */
const ONE_LEAF = new Set(['hinged'])
const TWO_LEAVES = new Set(['double', 'french'])

/**
 * A swinging door's leaves where they stand open (Pascal opens a door to 90°), on the plan. As
 * Pascal builds a door: in the door's own frame the hinges are at the jambs (the left one at −x),
 * and an inward door opens toward its +z, an outward one toward −z. The door's frame is its wall's
 * (x along the wall from its start, +z to the wall's left, (−dz, dx) on the plan), turned half
 * round for a door on the wall's back side.
 */
export function leavesOf(door: GraphNode, center: V2, along: V2): Leaf[] {
  const type = door.doorType ?? 'hinged'
  const two = TWO_LEAVES.has(type)
  if (!two && !ONE_LEAF.has(type)) return []
  const flip = Math.cos(door.rotation?.[1] ?? 0) < 0 ? -1 : 1
  const inner = Math.max(0.1, (door.width ?? 0.9) - 2 * (door.frameThickness ?? 0.05))
  const swing = (door.swingDirection === 'outward' ? -1 : 1) * flip
  const normal: V2 = [-along[1] * swing, along[0] * swing]
  const hinges = two ? [-1, 1] : [door.hingesSide === 'right' ? 1 : -1]
  const length = two ? inner / 2 : inner
  return hinges.map((side) => {
    const x = (side * flip * inner) / 2
    const hinge: V2 = [center[0] + along[0] * x, center[1] + along[1] * x]
    return { hinge, tip: [hinge[0] + normal[0] * length, hinge[1] + normal[1] * length] }
  })
}

const nameOf = (furniture: Furnishing[], id: string | null) => furniture.find((f) => f.id === id)?.name ?? id ?? 'a spot'
