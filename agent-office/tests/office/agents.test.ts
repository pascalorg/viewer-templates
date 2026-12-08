import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { Choreographer, DOOR_AHEAD, type Walker } from '../../src/agents/choreo.ts'
import { parseTrace } from '../../src/agents/events.ts'
import { Simulator } from '../../src/agents/simulator.ts'
import { apply, emptyState } from '../../src/agents/state.ts'
import type { GraphNodes, V2 } from '../../src/office/graph.ts'
import { walkable } from '../../src/office/nav.ts'
import { readOffice } from '../../src/office/office.ts'

const hq: GraphNodes = JSON.parse(readFileSync(new URL('../fixtures/agent-hq.json', import.meta.url), 'utf8')).graph.nodes
const office = readOffice(hq)
const MIN = 60_000

describe('simulator', () => {
  test('the same seed plays the same day', () => {
    const a = new Simulator({ seed: 3 }).advance(20 * MIN)
    const b = new Simulator({ seed: 3 }).advance(20 * MIN)
    assert.deepEqual(a, b)
    assert.notDeepEqual(a, new Simulator({ seed: 4 }).advance(20 * MIN))
  })

  test('events come in order, numbered, and survive an NDJSON round trip', () => {
    const sim = new Simulator({ seed: 1 })
    const events = [...sim.advance(5 * MIN), ...sim.advance(10 * MIN)]
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i]!.ts >= events[i - 1]!.ts)
      assert.equal(events[i]!.seq, events[i - 1]!.seq + 1)
    }
    assert.deepEqual(parseTrace(events.map((e) => JSON.stringify(e)).join('\n')), events)
  })

  test('an hour: everyone arrives, work is delegated, counted and mostly finished', () => {
    const s = emptyState()
    for (const e of new Simulator({ seed: 7 }).advance(60 * MIN)) apply(s, e)
    const team = [...s.workers.values()].filter((w) => !w.parentId)
    assert.equal(team.length, 10)
    const { started, done, failed, cancelled } = s.stats.all
    assert.ok(started > 60, `only ${started} tasks`)
    assert.equal(started - done - failed - cancelled, s.tasks.size, 'open tasks are the ones started and not ended')
    assert.ok(done / (done + failed) > 0.85)
    assert.ok((s.stats.byRole.builder?.started ?? 0) > 10)
  })
})

describe('choreography on AI Agent HQ', () => {
  test('no seat is ever held by two workers, and every walker stays on the floor', () => {
    const sim = new Simulator({ seed: 11 })
    const s = emptyState()
    const c = new Choreographer(office)
    const grid = office.levels.find((l) => l.grid)!.grid!
    let seated = 0
    for (let t = 0; t < 40 * MIN; t += 250) {
      for (const e of sim.advance(t)) apply(s, e)
      c.update(s, t)
      c.step(0.25)
      const holders = new Map<string, string>()
      for (const w of c.walkers.values()) {
        if (!w.spot || w.leaving) continue
        const other = holders.get(w.spot.id)
        assert.ok(!other, `${w.id} and ${other} both hold ${w.spot.id}`)
        holders.set(w.spot.id, w.id)
        if (w.pose === 'sit') seated++
        // walking happens on free cells; only the step off one seat and onto the next leave them
        if (w.pose === 'walk') assert.ok(walkable(grid, w.position) || nearSpot(w.position), `${w.id} walks through a wall at ${w.position}`)
      }
    }
    assert.ok(seated > 0)
  })

  test('builders sit in Engineering first, the conductor in the Executive office', () => {
    const sim = new Simulator({ seed: 5 })
    const s = emptyState()
    const c = new Choreographer(office)
    const roomOf = (id: string) => office.rooms.find((r) => r.id === c.spotOf(id)?.roomId)?.name
    const seen = new Map<string, Set<string>>()
    for (let t = 0; t < 30 * MIN; t += 500) {
      for (const e of sim.advance(t)) apply(s, e)
      c.update(s, t)
      c.step(0.5)
      for (const [id, w] of s.workers) {
        if (w.status !== 'working') continue
        const room = roomOf(id)
        if (room) seen.set(id, (seen.get(id) ?? new Set()).add(room))
      }
    }
    assert.deepEqual([...(seen.get('conductor') ?? [])], ['Executive Office'])
    const builders = ['builder-1', 'builder-2', 'builder-3', 'builder-4'].flatMap((id) => [...(seen.get(id) ?? [])])
    assert.ok(builders.includes('Engineering Office'))
    assert.ok(builders.every((r) => r === 'Engineering Office' || r === 'Central AI Hub'), builders.join(', '))
    assert.deepEqual([...(seen.get('deep') ?? [])], ['Research Lab'])
    assert.deepEqual([...(seen.get('ops') ?? [])], ['Ops & Server Room'])
  })
})

describe('doors', () => {
  test('every door of AI Agent HQ is read, on its wall; the bare opening is not a door', () => {
    assert.equal(office.doors.length, 10)
    assert.ok(!office.doors.some((d) => d.id === 'door_g4zza6v3gj43lbub'))
    for (const d of office.doors) assert.ok(Math.abs(Math.hypot(...d.along) - 1) < 1e-9)
  })

  test('a day in the office: nobody walks through a shut door, and doors shut once everyone sits', () => {
    const sim = new Simulator({ seed: 11 })
    const s = emptyState()
    const c = new Choreographer(office)
    const opened = new Set<string>()
    let crossings = 0
    for (let t = 0; t < 40 * MIN; t += 100) {
      for (const e of sim.advance(t)) apply(s, e)
      if (t % 500 === 0) c.update(s, t)
      c.step(0.1)
      for (const id of c.openDoors) opened.add(id)
      for (const w of c.walkers.values()) {
        if (w.pose !== 'walk') continue
        for (const d of office.doors) {
          if (!inDoorway(w.position, d)) continue
          crossings++
          assert.ok(c.openDoors.has(d.id), `${w.id} walks through ${d.id} while it is shut, at ${t} ms`)
        }
      }
    }
    assert.ok(crossings > 20, `only ${crossings} steps through doors`)
    assert.ok(opened.size >= 4, `only ${opened.size} doors ever opened`)
    c.settle()
    for (let k = 0; k < 20; k++) c.step(0.1)
    assert.deepEqual([...c.openDoors], [])
  })

  test('one door, several agents at once: it opens before the first and stays open until the last is through', () => {
    const door = office.doors.find((d) => d.width < 1.2)!
    const normal: V2 = [-door.along[1], door.along[0]]
    const at = (k: number): V2 => [door.center[0] + normal[0] * k, door.center[1] + normal[1] * k]
    const c = new Choreographer(office)
    // two one behind the other, and a third coming the other way, all through the same door
    const walker = (id: string, from: number, to: number): Walker => ({
      id, levelId: door.levelId, position: at(from), yaw: 0, pose: 'walk', path: [at(to)], spot: null,
      presence: 1, leaving: false, stride: 0, passing: new Map(), entering: 0, legs: [], lift: 0,
    })
    c.walkers.set('a', walker('a', -3, 3))
    c.walkers.set('b', walker('b', -4, 3))
    c.walkers.set('c', walker('c', 4.5, -3))
    const open: boolean[] = []
    const side = (id: string) => {
      const p = c.walkers.get(id)!.position
      return (p[0] - door.center[0]) * normal[0] + (p[1] - door.center[1]) * normal[1]
    }
    let first = -1
    let last = -1
    for (let k = 0; k < 120; k++) {
      c.step(0.05)
      open.push(c.openDoors.has(door.id))
      const inside = ['a', 'b', 'c'].some((id) => Math.abs(side(id)) < 0.3)
      if (inside) {
        assert.ok(open[k], `the door is shut on someone at step ${k}`)
        if (first < 0) first = k
        last = k
      }
    }
    // it opened well before the first got there (in time for its swing), and only once
    const from = open.indexOf(true)
    assert.ok((first - from) * 0.05 * 1.25 >= Math.min(DOOR_AHEAD - 0.4, 1), `opened only ${first - from} steps ahead`)
    const to = open.lastIndexOf(true)
    assert.ok(open.slice(from, to + 1).every(Boolean), 'it shut between agents')
    // and shut behind the last of them, within a few seconds
    assert.ok(to > last && to - last < 60, `shut ${to - last} steps after the last`)
    assert.equal(open.at(-1), false)
  })
})

/** Whether a point is in a doorway: within the door's width, and on its wall's line. */
function inDoorway([x, z]: V2, d: (typeof office.doors)[number]) {
  const dx = x - d.center[0]
  const dz = z - d.center[1]
  return Math.abs(dx * d.along[0] + dz * d.along[1]) < d.width / 2 && Math.abs(-dx * d.along[1] + dz * d.along[0]) < 0.25
}

/** Seats sit inside furniture footprints: getting up from one and sitting down at another leave the free cells. */
function nearSpot([x, z]: [number, number]) {
  return office.spots.some((s) => Math.hypot(x - s.position[0], z - s.position[1]) < 1.2)
}
