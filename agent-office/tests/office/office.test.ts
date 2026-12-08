import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import type { GraphNode, GraphNodes, V2 } from '../../src/office/graph.ts'
import { findPath } from '../../src/office/nav.ts'
import { readOffice } from '../../src/office/office.ts'
import { boxOf, evalExpr, recipeShapes } from '../../src/office/recipe.ts'

const fixture = JSON.parse(readFileSync(new URL('../fixtures/agent-hq.json', import.meta.url), 'utf8'))
const hq: GraphNodes = fixture.graph.nodes
const office = readOffice(hq)
const byName = (name: string) => office.furniture.find((f) => f.name === name)!
const count = <T>(xs: T[], key: (x: T) => string) => xs.reduce<Record<string, number>>((m, x) => ((m[key(x)] = (m[key(x)] ?? 0) + 1), m), {})

describe('recipes', () => {
  test('expressions', () => {
    const vars = { width: 1.6, height: 2 }
    assert.equal(evalExpr({ op: 'add', args: [{ op: 'mul', args: ['width', -0.5] }, 0.07] }, vars), -0.73)
    assert.equal(evalExpr({ op: 'sub', args: ['height', 0.28] }, vars), 1.72)
    assert.equal(evalExpr('missing', vars), 0)
  })
  test('a shape turned a quarter about y swaps its x and z extent', () => {
    const [s] = recipeShapes({ parts: [{ shapes: [{ size: [2, 1, 0.5], position: [0, 0, 0], rotation: [0, Math.PI / 2, 0] }] }] })
    assert.ok(Math.abs(s!.half[0] - 0.25) < 1e-9 && Math.abs(s!.half[2] - 1) < 1e-9)
    // its own size and turn are kept, for what needs the true shape (a toed-in monitor's face)
    assert.deepEqual(s!.size, [2, 1, 0.5])
    assert.deepEqual(s!.rotation, [0, Math.PI / 2, 0])
  })
  test("a display's screen is its named panel, not the credenza that shares its label", () => {
    const display = office.furniture.find((f) => f.name === 'War Room Presentation Screen')!
    assert.deepEqual(display.screenShapes.map((s) => s.id), ['screen_face'])
  })
  test("a desk's monitors are turned in toward the seat, and say so", () => {
    const desk = office.furniture.find((f) => f.screenShapes.some((s) => s.id === 'mon_l_screen'))!
    const left = desk.screenShapes.find((s) => s.id === 'mon_l_screen')!
    assert.ok(Math.abs(left.rotation[1]) > 0.05, 'the left monitor is turned about y')
    assert.ok(left.size[2] < 0.05 && left.size[0] > 0.4, 'a thin, wide panel')
  })
  test('a workstation spans its width parameter', () => {
    const desk = Object.values(hq).find((n) => n?.name === 'Engineering Station 1')!
    const box = boxOf(recipeShapes(desk.recipe as never, desk.parameters))!
    assert.ok(Math.abs(box.max[0] - box.min[0] - 1.6) < 0.01)
  })
})

describe('AI Agent HQ', () => {
  test('every room gets its role from its name', () => {
    const roles = Object.fromEntries(office.rooms.map((r) => [r.name, r.role]))
    assert.deepEqual(roles, {
      'Restroom South': 'restroom', 'Restroom North': 'restroom', 'Restroom Vanity Lobby': 'restroom',
      'Break Lounge & Cafe': 'lounge', 'War Room Conference': 'meeting', 'Ops & Server Room': 'infra',
      'Central AI Hub': 'hub', 'Sports & Fitness Studio': 'play', 'Research Lab': 'research',
      'Engineering Office': 'work', 'Executive Office': 'lead',
    })
  })

  test('furniture is read from recipe tags', () => {
    assert.equal(office.furniture.length, 72)
    assert.ok(office.furniture.every((f) => f.kindFrom === 'tags'))
    assert.deepEqual(count(office.furniture, (f) => f.kind), {
      plant: 14, toilet: 2, storage: 4, sink: 1, coffee: 1, armchair: 4, 'coffee-table': 2, sofa: 1, rug: 3,
      display: 4, chair: 16, 'conference-table': 1, desk: 9, server: 3, fitness: 4, treadmill: 2, 'game-table': 1,
    })
  })

  test('spots: a seat at every desk and table, rest, coffee, racks, play and the front door', () => {
    assert.deepEqual(count(office.spots, (s) => s.kind), { meeting: 6, work: 10, coffee: 2, lounge: 6, infra: 3, play: 8, entrance: 1 })
    const work = office.spots.filter((s) => s.kind === 'work')
    assert.ok(work.every((s) => s.pose === 'sit' && s.facesItemId))
    assert.equal(count(work, (s) => office.rooms.find((r) => r.id === s.roomId)!.name)['Central AI Hub'], 4)
    const entrance = office.spots.find((s) => s.kind === 'entrance')!
    assert.equal(office.rooms.find((r) => r.id === entrance.roomId)?.name, 'Central AI Hub')
  })

  test('a seated agent faces its table', () => {
    for (const s of office.spots.filter((s) => s.pose === 'sit' && s.facesItemId)) {
      const t = office.furniture.find((f) => f.id === s.facesItemId)!
      const to: V2 = [t.place.position[0] - s.position[0], t.place.position[2] - s.position[1]]
      const dot = Math.sin(s.yaw) * to[0] + Math.cos(s.yaw) * to[1]
      assert.ok(dot > 0, `${s.id} looks away from ${t.name}`)
    }
  })

  test('the eight desks whose chair sits behind the monitors are flagged', () => {
    const flagged = office.issues.filter((i) => i.kind === 'seat-behind-desk').map((i) => byName(office.furniture.find((f) => f.id === (i as { deskId: string }).deskId)!.name).name).sort()
    assert.deepEqual(flagged, [
      'Engineering Station 1', 'Engineering Station 2', 'Executive Command Desk', 'Hub Hot-Desk East', 'Hub Hot-Desk West',
      'Ops Command Station', 'Research Station 1', 'Research Station 2',
    ])
    assert.equal(office.issues.length, 8)
  })

  test('turning those desks 180° clears every issue', () => {
    const turned: GraphNodes = structuredClone(hq)
    for (const i of office.issues) {
      if (i.kind !== 'seat-behind-desk') continue
      // turn the desk about itself: its keyboard and screens now face the chair
      const desk = turned[i.deskId]!
      desk.rotation = [0, (desk.rotation?.[1] ?? 0) + Math.PI, 0]
    }
    assert.deepEqual(readOffice(turned).issues, [])
  })

  test('every spot is reachable from the front door, and no walk crosses a wall outside a door', () => {
    const level = office.levels.find((l) => l.grid)!
    const entrance = office.spots.find((s) => s.kind === 'entrance')!
    const walls = Object.values(hq).filter((n): n is GraphNode => n?.type === 'wall')
    const doors = Object.values(hq).filter((n): n is GraphNode => n?.type === 'door')
    for (const s of office.spots) {
      if (s === entrance) continue
      const path = findPath(level.grid!, entrance.position, s.position)
      assert.ok(path, `no walk to ${s.id}`)
      for (let k = 1; k < path.points.length; k++) {
        const a = path.points[k - 1]!
        const b = path.points[k]!
        for (const w of walls) {
          const hit = crossing(a, b, w.start!, w.end!)
          if (hit === null) continue
          const through = doors.some((d) => d.wallId === w.id && Math.abs(hit - d.position![0]) <= d.width! / 2)
          assert.ok(through, `the walk to ${s.id} crosses ${w.name} at ${hit.toFixed(2)} m, away from its doors`)
        }
      }
    }
  })

  test('reads in well under a frame budget', () => {
    const t = performance.now()
    readOffice(hq)
    assert.ok(performance.now() - t < 200)
  })
})

describe('a small office of catalog items', () => {
  const nodes: GraphNodes = {
    lvl: { id: 'lvl', type: 'level', level: 0 },
    z: { id: 'z', type: 'zone', name: 'Studio', parentId: 'lvl', polygon: [[0, 0], [6, 0], [6, 4], [0, 4]] },
    w1: { id: 'w1', type: 'wall', parentId: 'lvl', start: [0, 0], end: [6, 0], thickness: 0.15 },
    w2: { id: 'w2', type: 'wall', parentId: 'lvl', start: [6, 0], end: [6, 4], thickness: 0.15 },
    w3: { id: 'w3', type: 'wall', parentId: 'lvl', start: [6, 4], end: [0, 4], thickness: 0.15 },
    w4: { id: 'w4', type: 'wall', parentId: 'lvl', start: [0, 4], end: [0, 0], thickness: 0.15 },
    desk: { id: 'desk', type: 'item', parentId: 'lvl', position: [1.5, 0, 1], rotation: [0, 0, 0], asset: { name: 'Writing desk', dimensions: [1.4, 0.75, 0.7] } },
    couch: { id: 'couch', type: 'item', parentId: 'lvl', position: [4.5, 0, 3.4], rotation: [0, Math.PI, 0], asset: { name: 'Three seater couch', dimensions: [2.2, 0.8, 0.9] } },
  }
  const small = readOffice(nodes)

  test('names classify catalog items, and a desk with no chair is worked at standing', () => {
    assert.deepEqual(small.furniture.map((f) => [f.kind, f.kindFrom]), [['desk', 'name'], ['sofa', 'name']])
    const work = small.spots.find((s) => s.kind === 'work')!
    assert.equal(work.pose, 'stand')
    assert.ok(work.position[1] > 1.35, 'stands on the front (+z) side of the desk')
    assert.equal(small.spots.filter((s) => s.kind === 'lounge').length, 2)
    assert.equal(small.rooms[0]!.role, 'work')
  })

  test('an office with no outside door says so', () => {
    assert.deepEqual(small.issues.map((i) => i.kind), ['no-entrance'])
  })
})

/** Where segment a–b crosses a wall's line, as a distance along the wall from its start; null if it doesn't. */
describe('door leaves', () => {
  /* AI Agent HQ's doors open as Pascal opens them (checked against the viewer's own open leaves:
     within 3 cm, half a leaf's thickness): single and double, on either side of their wall,
     swinging in and out. */
  const terrace: GraphNodes = JSON.parse(readFileSync(new URL('../fixtures/agent-hq-terrace.json', import.meta.url), 'utf8')).graph.nodes
  const both = [['revision 1', hq, office], ['revision 4', terrace, readOffice(terrace)]] as const

  test('a single door has one leaf as long as its opening, a double door two half leaves, at the jambs', () => {
    for (const [, nodes, o] of both) {
      for (const d of o.doors) {
        const node = nodes[d.id]!
        const inner = node.width! - 2 * (node.frameThickness ?? 0.05)
        const two = node.doorType === 'double' || node.doorType === 'french'
        assert.equal(d.leaves.length, two ? 2 : 1, d.id)
        for (const l of d.leaves) {
          // the hinge on the wall at a jamb, the leaf square to the wall
          const off: V2 = [l.hinge[0] - d.center[0], l.hinge[1] - d.center[1]]
          assert.ok(Math.abs(Math.abs(off[0] * d.along[0] + off[1] * d.along[1]) - inner / 2) < 1e-6)
          const leaf: V2 = [l.tip[0] - l.hinge[0], l.tip[1] - l.hinge[1]]
          assert.ok(Math.abs(leaf[0] * d.along[0] + leaf[1] * d.along[1]) < 1e-6)
          assert.ok(Math.abs(Math.hypot(...leaf) - (two ? inner / 2 : inner)) < 1e-6)
        }
      }
    }
  })

  test('the inward and outward doors of the terrace swing to opposite sides of the facade', () => {
    const o = readOffice(terrace)
    const side = (id: string) => {
      const d = o.doors.find((x) => x.id === id)!
      const l = d.leaves[0]!
      // the leaf's side of the wall: + to the wall's left
      return Math.sign(d.along[0] * (l.tip[1] - l.hinge[1]) - d.along[1] * (l.tip[0] - l.hinge[0]))
    }
    // the stair door opens outward and sits on its wall's back side, so it turns twice; the front
    // door, double, on its wall's back side too, opens inward
    assert.equal(terrace['door_bx35t23l83x1jtrj']!.swingDirection, 'outward')
    assert.equal(side('door_bx35t23l83x1jtrj'), 1)
    assert.equal(side('door_k5mch8l5p4rb8mlt'), -1)
  })

  test('no walk to any spot goes through an open leaf, and every doorway is still walked through', () => {
    for (const [name, , o] of both) {
      for (const level of o.levels.filter((l) => l.grid)) {
        const leaves = o.doors.filter((d) => d.levelId === level.id).flatMap((d) => d.leaves)
        const spots = o.spots.filter((s) => s.levelId === level.id)
        const from = spots.find((s) => s.kind === 'entrance') ?? spots[0]!
        for (const s of spots) {
          const path = findPath(level.grid!, from.position, s.position)
          assert.ok(path, `${name}: no walk to ${s.id}`)
          for (let k = 1; k < path.points.length; k++) {
            for (const l of leaves) assert.equal(crossing(path.points[k - 1]!, path.points[k]!, l.hinge, l.tip), null, `${name}: the walk to ${s.id} goes through a leaf`)
          }
        }
        // through each door, square across it, a metre either side
        for (const d of o.doors.filter((x) => x.levelId === level.id)) {
          const n: V2 = [-d.along[1], d.along[0]]
          const a: V2 = [d.center[0] + n[0], d.center[1] + n[1]]
          const b: V2 = [d.center[0] - n[0], d.center[1] - n[1]]
          if (![a, b].every((p) => level.grid!.cells[cellIndex(level.grid!, p)] !== 3)) continue
          assert.ok(findPath(level.grid!, a, b), `${name}: no way through ${d.id}`)
        }
      }
    }
  })

  test('a walk along a wall past a door goes round where its leaf stands open', () => {
    // along the wall on the side the leaf opens to, from behind its hinge to past its far jamb
    let checked = 0
    for (const d of office.doors) {
      const grid = office.levels.find((l) => l.id === d.levelId)!.grid!
      for (const l of d.leaves) {
        const out: V2 = [(l.tip[0] - l.hinge[0]) / Math.hypot(l.tip[0] - l.hinge[0], l.tip[1] - l.hinge[1]), (l.tip[1] - l.hinge[1]) / Math.hypot(l.tip[0] - l.hinge[0], l.tip[1] - l.hinge[1])]
        const toLatch: V2 = [d.center[0] - l.hinge[0], d.center[1] - l.hinge[1]]
        const k = Math.hypot(...toLatch)
        const u: V2 = [toLatch[0] / k, toLatch[1] / k]
        const a: V2 = [l.hinge[0] - u[0] * 1.2 + out[0] * 0.45, l.hinge[1] - u[1] * 1.2 + out[1] * 0.45]
        const b: V2 = [l.hinge[0] + u[0] * (2 * k + 1.2) + out[0] * 0.45, l.hinge[1] + u[1] * (2 * k + 1.2) + out[1] * 0.45]
        const path = findPath(grid, a, b)
        if (!path) continue
        checked++
        for (let i = 1; i < path.points.length; i++) assert.equal(crossing(path.points[i - 1]!, path.points[i]!, l.hinge, l.tip), null, `the walk past ${d.id} goes through its leaf`)
      }
    }
    assert.ok(checked >= 4, `${checked} walks checked`)
  })
})

function cellIndex(g: { origin: V2; cell: number; cols: number }, [x, z]: V2) {
  return Math.floor((z - g.origin[1]) / g.cell) * g.cols + Math.floor((x - g.origin[0]) / g.cell)
}

function crossing(a: V2, b: V2, s: V2, e: V2): number | null {
  const r: V2 = [b[0] - a[0], b[1] - a[1]]
  const q: V2 = [e[0] - s[0], e[1] - s[1]]
  const den = r[0] * q[1] - r[1] * q[0]
  if (Math.abs(den) < 1e-12) return null
  const t = ((s[0] - a[0]) * q[1] - (s[1] - a[1]) * q[0]) / den
  const u = ((s[0] - a[0]) * r[1] - (s[1] - a[1]) * r[0]) / den
  if (t <= 0 || t >= 1 || u < 0 || u > 1) return null
  return u * Math.hypot(q[0], q[1])
}
