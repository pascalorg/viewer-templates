import type { V2 } from '../office/graph.ts'
import { clearLine, type Grid, nearestFree, walkable } from '../office/nav.ts'
import type { Door, Office, RoomRole, Spot, SpotKind } from '../office/office.ts'
import { type Leg, routeAcross, type Way } from '../office/stairs.ts'
import type { OfficeState, WorkerView } from './state.ts'

/* Where each worker goes and how it gets there. A worker at work takes a desk in a room that suits
   its role and keeps it (its own desk) for as long as it is here; one with nothing to do for a while
   goes to rest; one that leaves walks out the front door. Doors open as walkers come to them and
   close behind them: a door stays open while anyone is about to pass or has just passed, so two
   walkers close together, or meeting from either side, never have it shut on them. A walk to
   another floor takes the stairs. Walkers keep out of each other's way: one behind another slows to
   its pace, two meeting keep to their right, and anyone too close steps aside. Nothing here
   draws: the viewer reads each walker's position, facing and pose, and the open doors, every frame. */

export type Pose = 'walk' | 'sit' | 'stand'

export type Walker = {
  id: string
  levelId: string
  position: V2
  yaw: number
  pose: Pose
  /** The route still ahead on this floor, first point next (with its height while on a stair). */
  path: Way[]
  /** The walk on the floors after this one, when it takes stairs. */
  legs: Leg[]
  /** Height above its floor: on a stair, the step it is on. */
  lift: number
  /** Where it is headed, and the spot it ends on. */
  spot: Spot | null
  /** 0 to 1: fades in on arrival, out on leaving. */
  presence: number
  leaving: boolean
  /** Distance walked, for the step animation. */
  stride: number
  /** Door id → the stride at which this walker passes it: doors on its route, close ahead or just behind. */
  passing: Map<string, number>
  /** Seconds left holding the front door, after coming in through it. */
  entering: number
}

/** Which rooms and spots suit a role at work, best first. Roles not listed use `default`. */
export type SeatRules = Record<string, { rooms: RoomRole[]; kinds: SpotKind[] }[]>

export const DEFAULT_RULES: SeatRules = {
  orchestrator: [{ rooms: ['lead'], kinds: ['work'] }, { rooms: ['hub', 'work'], kinds: ['work'] }],
  builder: [{ rooms: ['work'], kinds: ['work'] }, { rooms: ['hub'], kinds: ['work'] }],
  helper: [{ rooms: ['hub'], kinds: ['work'] }, { rooms: ['work', 'meeting'], kinds: ['work', 'meeting'] }],
  research: [{ rooms: ['research'], kinds: ['work'] }, { rooms: ['work'], kinds: ['work'] }],
  // reviews happen in the meeting room: a review room of its own when the office has none
  reviewer: [{ rooms: ['meeting'], kinds: ['meeting'] }, { rooms: ['research'], kinds: ['work'] }],
  qa: [{ rooms: ['hub'], kinds: ['work'] }, { rooms: ['work'], kinds: ['work'] }],
  infra: [{ rooms: ['infra'], kinds: ['work', 'infra'] }],
  default: [{ rooms: ['hub', 'work'], kinds: ['work'] }],
}

/** Any free seat or spot to work from, when the role's rooms are full: anywhere but the lead's office. */
const OVERFLOW: SpotKind[] = ['work', 'meeting', 'lounge']
const NO_OVERFLOW_ROOMS: RoomRole[] = ['lead', 'restroom']
/** Where to rest: never someone's office or a restroom. */
const REST_KINDS: SpotKind[] = ['lounge', 'coffee', 'play']
const NO_REST_ROOMS: RoomRole[] = ['lead', 'restroom']

/** Seconds with nothing to do before a worker gets up to rest. */
export const REST_AFTER_S = 15
const WALK_SPEED = 1.25
const TURN_RATE = 8
/** A door opens when a walker is this far from it on its route (m): it is open before they reach it. */
export const DOOR_AHEAD = 1.7
/** And is still wanted until they are this far past it (m). */
export const DOOR_PAST = 0.9
/** Seconds a door stays open once nobody wants it: one walker just behind another finds it open. */
export const DOOR_HOLD_S = 0.6
/** How long the front door stays open for someone coming in. */
const ENTER_S = 1.6
/** Walkers closer than this push apart (m), at most this fast (m/s). */
const PERSONAL_M = 0.55
const SEPARATE_SPEED = 0.9
/** Two walkers meeting within this distance (m) keep to their right, this fast (m/s). */
const MEET_M = 1.8
const KEEP_RIGHT_SPEED = 0.55
/** One behind another walking the same way slows from this distance, and stops at the gap (m). */
const FOLLOW_M = 0.95
const GAP_M = 0.5
/** A walker this close to the end of its walk no longer steps aside (m). */
const ARRIVING_M = 1

function hash(s: string) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

export class Choreographer {
  readonly walkers = new Map<string, Walker>()
  /** Doors open now, for the viewer to swing. */
  readonly openDoors = new Set<string>()
  /** Door id → seconds it stays open with nobody wanting it. */
  private doorHold = new Map<string, number>()
  private doorsBy = new Map<string, Door[]>()
  private office: Office
  private rules: SeatRules
  /** Spot id → the worker holding it. */
  private held = new Map<string, string>()
  /** Worker id → its own desk, kept while it is here. */
  private desk = new Map<string, string>()
  private roomRole = new Map<string, RoomRole>()
  private entrance: Spot | null

  /** Room id → the worker roles that sit there first (a manager's choice, from settings). */
  private roomRoles: Record<string, string[]>

  constructor(office: Office, rules: SeatRules = DEFAULT_RULES, roomRoles: Record<string, string[]> = {}) {
    this.office = office
    this.rules = rules
    this.roomRoles = roomRoles
    for (const r of office.rooms) this.roomRole.set(r.id, r.role)
    this.entrance = office.spots.find((s) => s.kind === 'entrance') ?? null
    for (const d of office.doors) this.doorsBy.set(d.levelId, [...(this.doorsBy.get(d.levelId) ?? []), d])
  }

  /** Decides where everyone should be, from the office's state at `now` (ms). */
  update(state: OfficeState, now: number) {
    for (const [id, w] of state.workers) {
      let walker = this.walkers.get(id)
      if (!walker) {
        if (w.status === 'offline') continue
        walker = this.spawn(w, state)
        this.walkers.set(id, walker)
      }
      const want = this.targetFor(w, walker, now)
      if (want === 'leave') this.leave(walker)
      else if (want && want.id !== walker.spot?.id) this.goTo(walker, want)
    }
    // workers that are gone from the state walk out too
    for (const [id, walker] of this.walkers) if (!state.workers.has(id)) this.leave(walker)
  }

  /** Moves everyone along their routes by `dt` seconds of real time. `pace` speeds the walking (a
      replay played fast) but not the doors, which open ahead of walkers by time, not distance. */
  step(dt: number, pace = 1) {
    const walk = dt * pace
    const speed = this.paces()
    for (const [id, w] of this.walkers) {
      if (!w.path.length && w.legs.length) this.nextLeg(w)
      if (w.path.length) {
        let left = WALK_SPEED * walk * (speed.get(id) ?? 1)
        while (left > 0 && w.path.length) {
          const [tx, tz, ty = 0] = w.path[0]!
          const dx = tx - w.position[0]
          const dz = tz - w.position[1]
          const d = Math.hypot(dx, dz)
          if (d <= left) {
            w.position = [tx, tz]
            w.lift = ty
            w.path.shift()
            left -= d
            w.stride += d
            // at the top (or foot) of a stair: on to the next floor
            if (!w.path.length && w.legs.length) this.nextLeg(w)
          } else {
            w.position = [w.position[0] + (dx / d) * left, w.position[1] + (dz / d) * left]
            w.lift += (ty - w.lift) * (left / d)
            w.stride += left
            w.yaw = turnToward(w.yaw, Math.atan2(dx, dz), TURN_RATE * walk)
            left = 0
          }
        }
        w.pose = w.path.length || w.legs.length ? 'walk' : (w.spot?.pose ?? 'stand')
      } else if (w.spot) {
        w.yaw = turnToward(w.yaw, w.spot.yaw, TURN_RATE * walk)
      }
      const arrived = !w.path.length && !w.legs.length
      w.presence = Math.max(0, Math.min(1, w.presence + (w.leaving && arrived ? -walk : walk) * 1.5))
      if (w.leaving && arrived && w.presence <= 0) {
        this.release(id)
        this.walkers.delete(id)
      }
    }
    this.separate(walk)
    this.stepDoors(dt, pace)
  }

  private nextLeg(w: Walker) {
    const leg = w.legs.shift()!
    w.levelId = leg.levelId
    w.path = leg.path
    w.lift = 0
    w.passing.clear()
  }

  /** How fast each walker may go (0 to 1): slower behind someone walking the same way, so a line
      through a door queues instead of walking into one another. */
  private paces(): Map<string, number> {
    const out = new Map<string, number>()
    const moving = [...this.walkers.values()].filter((w) => w.path.length && w.presence > 0.2)
    for (const a of moving) {
      const ha = heading(a)
      if (!ha) continue
      let f = 1
      for (const b of moving) {
        if (a === b || b.levelId !== a.levelId || Math.abs(a.lift - b.lift) > 1) continue
        const dx = b.position[0] - a.position[0]
        const dz = b.position[1] - a.position[1]
        const d = Math.hypot(dx, dz)
        if (d > FOLLOW_M || d < 1e-6 || (dx * ha[0] + dz * ha[1]) / d < 0.8) continue
        const hb = heading(b)
        if (!hb || hb[0] * ha[0] + hb[1] * ha[1] < 0.3) continue
        f = Math.min(f, Math.max(0, (d - GAP_M) / (FOLLOW_M - GAP_M)))
      }
      out.set(a.id, f)
    }
    return out
  }

  /** Keeps walkers out of each other: two meeting head on keep to their right, and anyone closer
      than arm's length steps aside. Only walkers on the floor move, and never off the walk grid;
      someone seated or standing at their spot holds still and is walked around. */
  private separate(dt: number) {
    if (dt <= 0) return
    const here = [...this.walkers.values()].filter((w) => w.presence > 0.2)
    for (const a of here) {
      const ha = a.path.length ? heading(a) : null
      if (!ha) continue
      for (const b of here) {
        if (a === b || b.levelId !== a.levelId || Math.abs(a.lift - b.lift) > 1) continue
        const dx = b.position[0] - a.position[0]
        const dz = b.position[1] - a.position[1]
        const along = dx * ha[0] + dz * ha[1]
        // how far b is to a's right (positive) or left
        const right = dx * ha[1] - dz * ha[0]
        if (along <= 0 || along > MEET_M || Math.abs(right) > PERSONAL_M) continue
        const hb = b.path.length ? heading(b) : null
        // someone coming the other way: both keep right. Someone standing in the way: go around
        // them on the side with more room (to the right when they are dead ahead).
        let side: number
        if (hb) {
          if (ha[0] * hb[0] + ha[1] * hb[1] > -0.5) continue
          side = 1
        } else {
          if (b.pose === 'sit' || along > MEET_M * 0.7) continue
          side = right > 0.02 ? -1 : 1
        }
        this.nudge(a, side * ha[1] * KEEP_RIGHT_SPEED * dt, -side * ha[0] * KEEP_RIGHT_SPEED * dt)
      }
    }
    for (let i = 0; i < here.length; i++) {
      for (let j = i + 1; j < here.length; j++) {
        const a = here[i]!
        const b = here[j]!
        if (a.levelId !== b.levelId || Math.abs(a.lift - b.lift) > 1) continue
        let dx = a.position[0] - b.position[0]
        let dz = a.position[1] - b.position[1]
        const d = Math.hypot(dx, dz)
        if (d >= PERSONAL_M) continue
        if (d < 1e-4) {
          // on the same spot: apart sideways to one's way
          const h = heading(a) ?? [1, 0]
          ;[dx, dz] = [h[1], -h[0]]
        } else {
          dx /= d
          dz /= d
        }
        const push = Math.min(PERSONAL_M - d, SEPARATE_SPEED * dt)
        const wa = a.path.length ? (b.path.length ? 0.5 : 1) : 0
        const wb = b.path.length ? (a.path.length ? 0.5 : 1) : 0
        if (wa) this.nudge(a, dx * push * wa, dz * push * wa)
        if (wb) this.nudge(b, -dx * push * wb, -dz * push * wb)
      }
    }
  }

  /** Moves a walker aside, when it is walking on the floor (not on a stair), stays on the grid, and
      still has a straight walk to its next point (so it never cuts a corner through a wall). */
  private nudge(w: Walker, dx: number, dz: number) {
    const next = w.path[0]
    if (!next || Math.abs(w.lift) > 0.01 || (next[2] ?? 0) !== 0) return
    // on its last steps to its spot (which may be next to someone's): it goes straight there
    if (!w.legs.length && routeLength(w) < ARRIVING_M) return
    const p: V2 = [w.position[0] + dx, w.position[1] + dz]
    const grid = this.gridOf(w.levelId)
    if (grid && (!walkable(grid, w.position) || !walkable(grid, p) || (walkable(grid, [next[0], next[1]]) && !clearLine(grid, p, [next[0], next[1]])))) return
    w.position = p
  }

  private gridOf(levelId: string): Grid | null {
    return this.office.levels.find((l) => l.id === levelId)?.grid ?? null
  }

  /** Which doors are open: any a walker is about to pass or has just passed, and for a moment after. */
  private stepDoors(dt: number, pace: number) {
    const wanted = new Set<string>()
    const front = this.entrance?.itemId ?? null
    // by time, not distance: a door opens as early, and shuts as soon, at any pace
    const reach = DOOR_AHEAD * Math.max(1, pace)
    const past = DOOR_PAST * Math.max(1, pace)
    for (const w of this.walkers.values()) {
      const ahead = w.path.length ? crossings(this.doorsBy.get(w.levelId) ?? [], w.position, w.path, reach) : []
      for (const c of ahead) w.passing.set(c.door, w.stride + c.at)
      for (const [door, at] of w.passing) {
        // past it and clear, or no longer on the route (it turned back, or sat down before it)
        if (w.stride > at + past || (w.stride < at && !ahead.some((c) => c.door === door))) w.passing.delete(door)
        else wanted.add(door)
      }
      // the front door: open for someone just come in, and for someone leaving as they near it
      if (front && this.entrance!.levelId === w.levelId) {
        w.entering = Math.max(0, w.entering - dt)
        if (w.entering > 0 || (w.leaving && !w.legs.length && routeLength(w) < reach - 0.6)) wanted.add(front)
      }
    }
    for (const door of wanted) {
      this.openDoors.add(door)
      this.doorHold.set(door, DOOR_HOLD_S)
    }
    for (const door of this.openDoors) {
      if (wanted.has(door)) continue
      const left = (this.doorHold.get(door) ?? 0) - dt
      if (left > 0) this.doorHold.set(door, left)
      else {
        this.openDoors.delete(door)
        this.doorHold.delete(door)
      }
    }
  }

  /** Puts everyone where they are headed at once: after a seek, nobody walks in from the door. */
  settle() {
    for (const [id, w] of this.walkers) {
      if (w.leaving) {
        this.release(id)
        this.walkers.delete(id)
        continue
      }
      const last = w.legs.at(-1)
      if (last) w.levelId = last.levelId
      const end = (last?.path.length ? last.path : w.path).at(-1)
      if (end) w.position = [end[0], end[1]]
      w.path = []
      w.legs = []
      w.lift = 0
      w.passing.clear()
      w.entering = 0
      w.pose = w.spot?.pose ?? 'stand'
      if (w.spot) w.yaw = w.spot.yaw
      w.presence = 1
    }
    this.openDoors.clear()
    this.doorHold.clear()
  }

  /** Forgets everyone and every seat: a new source or a seek starts from an empty office. */
  reset() {
    this.walkers.clear()
    this.openDoors.clear()
    this.doorHold.clear()
    this.held.clear()
    this.desk.clear()
  }

  /** The spot a worker holds (its desk while it works). */
  spotOf(workerId: string): Spot | null {
    return this.walkers.get(workerId)?.spot ?? null
  }

  private spawn(w: WorkerView, state: OfficeState): Walker {
    // a helper appears beside its parent; everyone else comes in at the front door
    const parent = w.parentId ? this.walkers.get(w.parentId) : undefined
    const level = parent?.levelId ?? this.entrance?.levelId ?? this.office.levels.find((l) => l.grid)?.id ?? ''
    const grid = this.office.levels.find((l) => l.id === level)?.grid
    let at: V2 = parent ? [parent.position[0] + 0.6, parent.position[1] + 0.6] : (this.entrance?.position ?? [0, 0])
    if (grid) at = nearestFree(grid, at, 2) ?? at
    void state
    return {
      id: w.id, levelId: level, position: at, yaw: this.entrance?.yaw ?? 0, pose: 'stand', path: [], legs: [], lift: 0, spot: null, presence: 0, leaving: false, stride: 0,
      passing: new Map(), entering: parent || !this.entrance?.itemId ? 0 : ENTER_S,
    }
  }

  private targetFor(w: WorkerView, walker: Walker, now: number): Spot | 'leave' | null {
    if (w.status === 'offline' || w.endedAt !== null) return 'leave'
    if (w.status === 'working' || w.status === 'blocked' || w.status === 'waiting_human') return this.deskFor(w)
    // idle: stay a while (the next task may come at once), then go and rest
    if ((now - w.since) / 1000 < REST_AFTER_S) return walker.spot ?? this.deskFor(w)
    if (walker.spot && REST_KINDS.includes(walker.spot.kind)) return walker.spot
    return this.restFor(w, now) ?? walker.spot
  }

  private free(spot: Spot, workerId: string) {
    const h = this.held.get(spot.id)
    return !h || h === workerId
  }

  private deskFor(w: WorkerView): Spot | null {
    const own = this.desk.get(w.id)
    const spot = own ? this.office.spots.find((s) => s.id === own) : undefined
    if (spot) return spot
    const role = w.profile.role && this.rules[w.profile.role] ? w.profile.role : 'default'
    const anywhere = (['work', 'research', 'hub', 'meeting', 'lounge', 'infra', 'play', 'other'] as RoomRole[]).filter((r) => !NO_OVERFLOW_ROOMS.includes(r))
    type Tier = { rooms: RoomRole[]; kinds: SpotKind[]; roomIds?: string[] }
    const tiers: Tier[] = [...this.rules[role]!, { rooms: anywhere, kinds: OVERFLOW }]
    // rooms the manager gave this role come first
    const actual = w.profile.role ?? 'default'
    const chosen = Object.entries(this.roomRoles).filter(([, roles]) => roles.includes(actual)).map(([id]) => id)
    if (chosen.length) tiers.unshift({ rooms: [], kinds: ['work', 'meeting', 'infra', 'lounge'], roomIds: chosen })
    // the same worker prefers the same desk among equals, so seats don't shuffle between runs
    const order = (xs: Spot[]) => [...xs].sort((a, b) => (hash(w.id + a.id) % 997) - (hash(w.id + b.id) % 997))
    for (const tier of tiers) {
      const found = order(this.office.spots.filter((s) =>
        tier.kinds.includes(s.kind) && this.free(s, w.id) &&
        (tier.roomIds ? tier.roomIds.includes(s.roomId ?? '') : !tier.rooms.length || tier.rooms.includes(this.roomRole.get(s.roomId ?? '') ?? 'other'))))[0]
      if (found) {
        this.desk.set(w.id, found.id)
        return found
      }
    }
    return null
  }

  private restFor(w: WorkerView, now: number): Spot | null {
    const options = this.office.spots.filter((s) =>
      REST_KINDS.includes(s.kind) && this.free(s, w.id) && !NO_REST_ROOMS.includes(this.roomRole.get(s.roomId ?? '') ?? 'other'))
    if (!options.length) return null
    // a different pick each idle spell, the same one for the same spell
    return options[hash(`${w.id}:${Math.floor(w.since / 1000)}:${Math.floor(now / 600_000)}`) % options.length]!
  }

  private goTo(walker: Walker, spot: Spot) {
    // leave the old spot (but keep one's own desk), take the new one
    if (walker.spot && this.held.get(walker.spot.id) === walker.id && this.desk.get(walker.id) !== walker.spot.id) this.held.delete(walker.spot.id)
    this.held.set(spot.id, walker.id)
    walker.spot = spot
    walker.leaving = false
    if (this.walkTo(walker, spot.levelId, spot.position)) return
    if (spot.levelId === walker.levelId && this.gridOf(spot.levelId)) {
      walker.path = [spot.position]
      walker.legs = []
      return
    }
    // no walk there (no stairs to that floor): fade across
    walker.levelId = spot.levelId
    walker.position = [...spot.position]
    walker.path = []
    walker.legs = []
    walker.lift = 0
    walker.presence = 0
  }

  /** Sets a walker's route to a point, up and down stairs if it must. Someone on a stair finishes
      it first. False when no walk gets there. */
  private walkTo(walker: Walker, levelId: string, to: V2): boolean {
    const grids = new Map(this.office.levels.map((l) => [l.id, l.grid]))
    if (Math.abs(walker.lift) > 0.01 && walker.path.length) {
      const end = walker.path.at(-1)!
      const next = walker.legs[0]?.levelId ?? walker.levelId
      const legs = routeAcross(grids, this.office.stairs, next, [end[0], end[1]], levelId, to)
      if (!legs) return false
      // the rest of this stair, then the new walk from its end
      walker.legs = legs
      return true
    }
    const legs = routeAcross(grids, this.office.stairs, walker.levelId, walker.position, levelId, to)
    if (!legs) return false
    walker.path = legs[0]!.path
    walker.legs = legs.slice(1)
    return true
  }

  private leave(walker: Walker) {
    if (walker.leaving) return
    this.release(walker.id)
    walker.leaving = true
    walker.spot = null
    // out by the front door, down the stairs if it must; with no walk there it fades where it is
    if (this.entrance && this.walkTo(walker, this.entrance.levelId, this.entrance.position)) return
    walker.path = []
    walker.legs = []
  }

  private release(workerId: string) {
    for (const [spot, holder] of this.held) if (holder === workerId) this.held.delete(spot)
    this.desk.delete(workerId)
  }
}

/** Where a route from `from` through `path` crosses a door, within `reach` metres of walking: each
    door once, the distance to it along the route. */
export function crossings(doors: Door[], from: V2, path: readonly Way[], reach: number): { door: string; at: number }[] {
  const found: { door: string; at: number }[] = []
  let a: V2 = from
  let walked = 0
  for (const [bx, bz] of path) {
    const b: V2 = [bx, bz]
    const len = Math.hypot(b[0] - a[0], b[1] - a[1])
    for (const d of doors) {
      if (found.some((f) => f.door === d.id)) continue
      // the door's line, a little wider than the door so a route along its jamb still counts
      const half = d.width / 2 + 0.1
      const p: V2 = [d.center[0] - d.along[0] * half, d.center[1] - d.along[1] * half]
      const q: V2 = [d.center[0] + d.along[0] * half, d.center[1] + d.along[1] * half]
      const t = intersect(a, b, p, q)
      if (t !== null && walked + t * len <= reach) found.push({ door: d.id, at: walked + t * len })
    }
    walked += len
    if (walked > reach) break
    a = b
  }
  return found
}

/** Where segment a→b meets segment p→q, as a fraction of a→b, or null. */
function intersect(a: V2, b: V2, p: V2, q: V2): number | null {
  const rx = b[0] - a[0]
  const rz = b[1] - a[1]
  const sx = q[0] - p[0]
  const sz = q[1] - p[1]
  const den = rx * sz - rz * sx
  if (Math.abs(den) < 1e-9) return null
  const t = ((p[0] - a[0]) * sz - (p[1] - a[1]) * sx) / den
  const u = ((p[0] - a[0]) * rz - (p[1] - a[1]) * rx) / den
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null
}

function routeLength(w: Walker) {
  let [ax, az] = w.position
  let length = 0
  for (const [bx, bz] of w.path) {
    length += Math.hypot(bx - ax, bz - az)
    ;[ax, az] = [bx, bz]
  }
  return length
}

/** Which way a walker is going: toward its next point, as a unit vector. */
function heading(w: Walker): V2 | null {
  const next = w.path[0]
  if (!next) return null
  const dx = next[0] - w.position[0]
  const dz = next[1] - w.position[1]
  const d = Math.hypot(dx, dz)
  return d > 1e-6 ? [dx / d, dz / d] : null
}

function turnToward(from: number, to: number, max: number) {
  let d = to - from
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return from + Math.max(-max, Math.min(max, d))
}
