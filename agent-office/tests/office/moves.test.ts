import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { Choreographer, type Walker } from '../../src/agents/choreo.ts'
import type { GraphNode, GraphNodes, V2 } from '../../src/office/graph.ts'
import { clearLine, type Grid, walkable } from '../../src/office/nav.ts'
import { type Office, readOffice, type Spot } from '../../src/office/office.ts'
import { routeAcross } from '../../src/office/stairs.ts'
import { isNight } from '../../src/agents/night.ts'

/* How agents move between floors and around each other, and doors in a fast replay. The two-floor
   office is AI Agent HQ with a copy of its floor above it, and a straight Pascal stair between. */

const hq: GraphNodes = JSON.parse(readFileSync(new URL('../fixtures/agent-hq.json', import.meta.url), 'utf8')).graph.nodes
const office = readOffice(hq)
const ground = office.levels.find((l) => l.grid)!
const grid = ground.grid!

/** Straight, open runs of `length` metres on a grid, and their directions. */
function* openRuns(g: Grid, length: number, clearance = 0.5): Generator<{ from: V2; dir: V2 }> {
  for (let r = 0; r < g.rows; r += 2) {
    for (let c = 0; c < g.cols; c += 2) {
      const from: V2 = [g.origin[0] + (c + 0.5) * g.cell, g.origin[1] + (r + 0.5) * g.cell]
      for (const dir of [[1, 0], [0, 1], [-1, 0], [0, -1]] as V2[]) {
        const side: V2 = [-dir[1], dir[0]]
        const at = (k: number, s: number): V2 => [from[0] + dir[0] * k + side[0] * s, from[1] + dir[1] * k + side[1] * s]
        if ([-clearance, 0, clearance].every((s) => clearLine(g, at(0, s), at(length, s)))) yield { from, dir }
      }
    }
  }
}
function openRun(g: Grid, length: number) {
  for (const run of openRuns(g, length)) return run
  throw new Error('no open run')
}

/** AI Agent HQ with its floor copied above it, and a stair up from an open run of the ground floor. */
function twoFloors(): { nodes: GraphNodes; office: Office; up: string; stairId: string } {
  const nodes: GraphNodes = structuredClone(hq)
  const groundId = ground.id
  const up = 'level_upstairs'
  const copy = (id: string, parentId: string): string => {
    const n = hq[id]!
    const newId = `${id}_up`
    nodes[newId] = { ...structuredClone(n), id: newId, parentId, children: (n.children ?? []).map((c) => copy(c, newId)) } as GraphNode
    // a door or window keeps its wall
    if (n.wallId) (nodes[newId] as GraphNode).wallId = `${n.wallId}_up`
    return newId
  }
  const level = hq[groundId]!
  nodes[up] = { ...structuredClone(level), id: up, name: 'Upstairs', level: 1, children: (level.children ?? []).map((c) => copy(c, up)) } as GraphNode
  // the roof goes up a floor
  for (const n of Object.values(nodes)) if (n?.type === 'level' && n.id !== up && n.id !== groundId) n.level = 2
  const building = nodes[level.parentId!]!
  building.children = [...(building.children ?? []), up]
  const groundLevel = level
  // a straight flight of 3.5 m up 2.5 m, along an open run of the ground floor, landing where
  // the floor above is open
  const stairId = 'stair_test'
  groundLevel.children = [...(groundLevel.children ?? []), stairId]
  for (const run of openRuns(grid, 5.5)) {
    place(nodes, run, groundId, up, stairId)
    const built = readOffice(nodes)
    const grids = new Map(built.levels.map((l) => [l.id, l.grid]))
    const entrance = built.spots.find((s) => s.kind === 'entrance')!
    const desks = built.spots.filter((s) => s.levelId === up && s.kind === 'work')
    if (desks.every((d) => routeAcross(grids, built.stairs, entrance.levelId, entrance.position, up, d.position))) return { nodes, office: built, up, stairId }
  }
  throw new Error('nowhere to put the stair')
}

function place(nodes: GraphNodes, run: { from: V2; dir: V2 }, groundId: string, up: string, stairId: string) {
  const start: V2 = [run.from[0] + run.dir[0], run.from[1] + run.dir[1]]
  nodes[stairId] = {
    id: stairId, type: 'stair', parentId: groundId, visible: true, position: [start[0], 0, start[1]],
    rotation: Math.atan2(run.dir[0], run.dir[1]), stairType: 'straight', fromLevelId: groundId, toLevelId: up, width: 1,
    children: ['sseg_test'],
  } as unknown as GraphNode
  nodes.sseg_test = { id: 'sseg_test', type: 'stair-segment', parentId: stairId, visible: true, segmentType: 'stair', width: 1, length: 3.5, height: 2.5, stepCount: 14, attachmentSide: 'front' } as unknown as GraphNode
}

const walker = (id: string, levelId: string, from: V2, path: V2[]): Walker => ({
  id, levelId, position: from, yaw: 0, pose: 'walk', path, legs: [], lift: 0, spot: null,
  presence: 1, leaving: false, stride: 0, passing: new Map(), entering: 0,
})

describe('stairs', () => {
  const two = twoFloors()
  const upstairs = two.office.levels.find((l) => l.id === two.up)!

  test('the stair is read with Pascal’s walking line, from the ground floor up 2.5 m, and fenced off on both floors', () => {
    assert.equal(two.office.stairs.length, 1)
    const st = two.office.stairs[0]!
    assert.equal(st.from, ground.id)
    assert.equal(st.to, two.up)
    assert.ok(Math.abs(st.rise - 2.5) < 1e-6)
    const [fx, fy, fz] = st.line[0]!
    const [tx, ty, tz] = st.line.at(-1)!
    assert.equal(fy, 0)
    assert.ok(Math.abs(Math.hypot(tx - fx, tz - fz) - 3.5) < 1e-6, 'a 3.5 m run')
    assert.ok(ty > fy)
    const mid: V2 = [(fx + tx) / 2, (fz + tz) / 2]
    assert.ok(!walkable(two.office.levels.find((l) => l.id === ground.id)!.grid!, mid), 'under the stair on the ground floor')
    assert.ok(!walkable(upstairs.grid!, mid), 'the hole above it upstairs')
    // and the upstairs floor, reached by the stair, needs no door of its own
    assert.ok(!two.office.issues.some((i) => i.kind === 'no-entrance' && i.levelId === two.up))
  })

  test('a walk to a desk upstairs climbs the stair, and one back down descends it', () => {
    const grids = new Map(two.office.levels.map((l) => [l.id, l.grid]))
    const entrance = two.office.spots.find((s) => s.kind === 'entrance')!
    const desk = two.office.spots.find((s) => s.levelId === two.up && s.kind === 'work')!
    const legs = routeAcross(grids, two.office.stairs, entrance.levelId, entrance.position, two.up, desk.position)!
    assert.equal(legs.length, 2)
    assert.equal(legs[0]!.levelId, ground.id)
    assert.equal(legs[1]!.levelId, two.up)
    const lifts = legs[0]!.path.map((p) => p[2] ?? 0)
    assert.ok(lifts.every((h, i) => i === 0 || h >= lifts[i - 1]! - 1e-9), 'only up')
    assert.ok(Math.abs(lifts.at(-1)! - 2.5) < 1e-6, 'ends at the top')
    assert.ok(legs[1]!.path.every((p) => (p[2] ?? 0) === 0), 'flat upstairs')
    const back = routeAcross(grids, two.office.stairs, two.up, desk.position, entrance.levelId, entrance.position)!
    assert.deepEqual(back.map((l) => l.levelId), [two.up, ground.id])
    assert.ok(Math.abs((back[0]!.path.at(-1)![2] ?? 0) + 2.5) < 1e-6, 'down to the floor below')
  })

  test('a worker given a desk upstairs walks there: on the floor, then up the steps, then on the floor above', () => {
    const c = new Choreographer(two.office)
    const entrance = two.office.spots.find((s) => s.kind === 'entrance')!
    const desk = two.office.spots.find((s) => s.levelId === two.up && s.kind === 'work')!
    const w = walker('climber', entrance.levelId, [...entrance.position], [])
    c.walkers.set(w.id, w)
    ;(c as unknown as { goTo(w: Walker, s: Spot): void }).goTo(w, desk)
    let top = 0
    let k = 0
    for (; k < 2000 && (w.path.length || w.legs.length); k++) {
      c.step(0.05)
      top = Math.max(top, w.lift)
      const g = two.office.levels.find((l) => l.id === w.levelId)!.grid!
      // off the grid only on the stair itself, or on the last steps into a seat
      const onStair = w.lift > 0.01
      if (w.pose === 'walk' && !onStair) assert.ok(walkable(g, w.position) || near(w.position, desk.position, 1.2) || near(w.position, two.office.stairs[0]!, 0.8), `${w.levelId} at ${w.position}`)
    }
    assert.ok(k < 2000, 'arrives')
    assert.equal(w.levelId, two.up)
    assert.equal(w.lift, 0)
    assert.deepEqual(w.position, desk.position)
    // (at the top it is on the floor above, at height 0 there)
    assert.ok(top > 2.3 && top <= 2.5, `climbed to ${top}`)
  })

  test('settling puts a walker on the stairs straight at its desk upstairs', () => {
    const c = new Choreographer(two.office)
    const entrance = two.office.spots.find((s) => s.kind === 'entrance')!
    const desk = two.office.spots.find((s) => s.levelId === two.up && s.kind === 'work')!
    const w = walker('climber', entrance.levelId, [...entrance.position], [])
    c.walkers.set(w.id, w)
    ;(c as unknown as { goTo(w: Walker, s: Spot): void }).goTo(w, desk)
    w.spot = desk
    for (let k = 0; k < 80; k++) c.step(0.05)
    c.settle()
    assert.equal(w.levelId, two.up)
    assert.deepEqual(w.position, desk.position)
    assert.equal(w.lift, 0)
  })
})

describe('the rooftop terrace (AI Agent HQ, revision 4)', () => {
  const nodes: GraphNodes = JSON.parse(readFileSync(new URL('../fixtures/agent-hq-terrace.json', import.meta.url), 'utf8')).graph.nodes
  const hq4 = readOffice(nodes)
  const terrace = hq4.levels.find((l) => l.name === 'Roof Terrace')!
  const floor = hq4.levels.find((l) => l.index === 0)!
  const stair = hq4.stairs[0]!
  const lounger = hq4.spots.find((s) => s.levelId === terrace.id && hq4.furniture.find((f) => f.id === s.itemId)?.name === 'Teak Sun Lounger')!

  test('its outdoor stair joins the ground floor to the terrace, 3.62 m up, and the ground round the building is walked', () => {
    assert.equal(hq4.stairs.length, 1)
    assert.deepEqual([stair.from, stair.to], [floor.id, terrace.id])
    assert.ok(Math.abs(stair.rise - 3.62) < 1e-6)
    // its foot is outside the floor plate, and reached from a free cell beside it
    const foot: V2 = [stair.line[0]![0], stair.line[0]![2]]
    assert.ok(foot[1] > 16.08, 'outside the south wall')
    assert.ok(clearLine(floor.grid!, [foot[0] - 0.6, foot[1]], [foot[0] - 1.6, foot[1]]), 'free ground before the foot')
    // the office with no outdoor stair keeps to its floor
    assert.ok(!walkable(grid, [grid.origin[0] + 0.1, grid.origin[1] + 0.1]))
  })

  test('the terrace is furnished to rest: the loungers and the sofa under the pergola, every one reached', () => {
    const kinds = hq4.spots.filter((s) => s.levelId === terrace.id).map((s) => `${s.kind}:${hq4.furniture.find((f) => f.id === s.itemId)?.name}`)
    assert.equal(kinds.filter((k) => k === 'lounge:Teak Sun Lounger').length, 4)
    assert.equal(kinds.filter((k) => k === 'lounge:Outdoor Sectional Sofa').length, 3)
    assert.deepEqual(hq4.issues, [])
  })

  test('a worker walks from its desk out the door, round to the stair, up it and on to a lounger', () => {
    const c = new Choreographer(hq4)
    const desk = hq4.spots.find((s) => s.levelId === floor.id && s.kind === 'work')!
    const w = walker('climber', floor.id, [...desk.position], [])
    c.walkers.set(w.id, w)
    ;(c as unknown as { goTo(w: Walker, s: Spot): void }).goTo(w, lounger)
    // the way to the foot keeps off the walls, only its last step goes onto the stair's footprint
    const flat = [desk.position, ...w.path.filter((p) => p[2] === undefined).map((p): V2 => [p[0], p[1]])]
    assert.deepEqual(flat.slice(1).map((p, i) => clearLine(floor.grid!, flat[i]!, p) || near(p, stair, 0.3) || near(flat[i]!, desk.position, 0.01)), flat.slice(1).map(() => true))
    let top = 0
    let k = 0
    for (; k < 4000 && (w.path.length || w.legs.length); k++) {
      c.step(0.05)
      top = Math.max(top, w.lift)
    }
    assert.ok(k < 4000, 'arrives')
    assert.equal(w.levelId, terrace.id)
    assert.deepEqual(w.position, lounger.position)
    assert.ok(top > 3.4 && top <= 3.62 + 1e-6, `climbed to ${top}`)
  })
})

describe('agents keep out of each other’s way', () => {
  test('two meeting head on in an open room pass each other without walking through', () => {
    const run = openRun(grid, 6)
    const at = (k: number): V2 => [run.from[0] + run.dir[0] * k, run.from[1] + run.dir[1] * k]
    const c = new Choreographer(office)
    c.walkers.set('a', walker('a', ground.id, at(0), [at(6)]))
    c.walkers.set('b', walker('b', ground.id, at(6), [at(0)]))
    let closest = Infinity
    for (let k = 0; k < 200; k++) {
      c.step(0.05)
      const [a, b] = [c.walkers.get('a')!, c.walkers.get('b')!]
      closest = Math.min(closest, Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1]))
    }
    assert.ok(closest > 0.35, `came within ${closest.toFixed(2)} m`)
    assert.ok(near(c.walkers.get('a')!.position, at(6), 0.05) && near(c.walkers.get('b')!.position, at(0), 0.05), 'both get there')
  })

  test('one close behind another queues instead of walking into them', () => {
    const run = openRun(grid, 6)
    const at = (k: number): V2 => [run.from[0] + run.dir[0] * k, run.from[1] + run.dir[1] * k]
    const c = new Choreographer(office)
    c.walkers.set('lead', walker('lead', ground.id, at(0.4), [at(6)]))
    c.walkers.set('next', walker('next', ground.id, at(0), [at(6)]))
    let closest = Infinity
    for (let k = 0; k < 40; k++) {
      c.step(0.05)
      const [a, b] = [c.walkers.get('lead')!, c.walkers.get('next')!]
      closest = Math.min(closest, Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1]))
    }
    assert.ok(closest > 0.38, `came within ${closest.toFixed(2)} m`)
  })

  test('someone standing at a spot next to another agent’s spot still gets there', () => {
    // two play spots of the gym side by side: the second arrives next to the first
    const c = new Choreographer(office)
    const spots = office.spots.filter((s) => s.kind === 'play')
    const [p, q] = spots.flatMap((s) => spots.filter((t) => t !== s && near(s.position, t.position, 0.6)).map((t): [Spot, Spot] => [s, t]))[0]!
    const still = walker('still', p.levelId, [...p.position], [])
    still.pose = 'stand'
    still.spot = p
    c.walkers.set('still', still)
    const run = openRun(grid, 1)
    const w = walker('comer', q.levelId, run.from, [])
    c.walkers.set('comer', w)
    ;(c as unknown as { goTo(w: Walker, s: Spot): void }).goTo(w, q)
    let k = 0
    for (; k < 1200 && w.path.length; k++) c.step(0.05)
    assert.ok(k < 1200, 'arrives')
    assert.deepEqual(w.position, q.position)
  })
})

describe('night', () => {
  test('auto: night after 30 s with no event, day again with the next; or always one', () => {
    assert.equal(isNight('auto', 100_000, 80_000), false)
    assert.equal(isNight('auto', 111_000, 80_000), true)
    assert.equal(isNight('auto', 111_000, 110_000), false)
    assert.equal(isNight('auto', 50_000, 0), false, 'not before anything has happened')
    assert.equal(isNight('night', 0, 0), true)
    assert.equal(isNight('day', 999_000, 0), false)
  })

  test('the racks\' LED strips and the desks\' status lights are read as lights, never a screen', () => {
    const rack = office.furniture.find((f) => f.name === 'AI Compute Rack 01')!
    assert.deepEqual(rack.lights.map((l) => l.slot), ['led_cyan', 'led_green', 'led_cyan', 'led_cyan', 'led_green'])
    assert.equal(rack.lights[0]!.color, '#06b6d4')
    for (const f of office.furniture) for (const l of f.lights) assert.ok(!f.screenShapes.includes(l) && l.slot !== 'screen')
    assert.ok(office.furniture.filter((f) => f.lights.length).length >= 10)
  })
})

describe('doors in a fast replay', () => {
  test('at six times the pace, a door is open in time for its swing before the walker reaches it', () => {
    const door = office.doors.find((d) => d.width < 1.2)!
    const normal: V2 = [-door.along[1], door.along[0]]
    const at = (k: number): V2 => [door.center[0] + normal[0] * k, door.center[1] + normal[1] * k]
    const c = new Choreographer(office)
    c.walkers.set('fast', walker('fast', door.levelId, at(-12), [at(4)]))
    let openedAt = -1
    let reachedAt = -1
    for (let k = 0; k < 400 && reachedAt < 0; k++) {
      c.step(0.02, 6)
      const t = k * 0.02
      if (openedAt < 0 && c.openDoors.has(door.id)) openedAt = t
      const p = c.walkers.get('fast')!.position
      if ((p[0] - door.center[0]) * normal[0] + (p[1] - door.center[1]) * normal[1] > -0.2) reachedAt = t
    }
    assert.ok(openedAt >= 0 && reachedAt > 0)
    // Pascal swings a door in 0.52 s
    assert.ok(reachedAt - openedAt >= 0.52, `open only ${(reachedAt - openedAt).toFixed(2)} s ahead`)
  })
})

function near(p: V2, q: V2 | { line: [number, number, number][] }, r: number): boolean {
  if (Array.isArray(q)) return Math.hypot(p[0] - q[0], p[1] - q[1]) < r
  return q.line.some(([x, , z]) => Math.hypot(p[0] - x, p[1] - z) < r)
}
