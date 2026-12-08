import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { Choreographer, DEFAULT_RULES } from '../../src/agents/choreo.ts'
import { Simulator } from '../../src/agents/simulator.ts'
import { apply, emptyState } from '../../src/agents/state.ts'
import type { GraphNodes } from '../../src/office/graph.ts'
import { readOffice } from '../../src/office/office.ts'
import { overridesOf, parseOfficeSettings, seatsOf, setupPrompt, withItem, withRoom } from '../../src/settings.ts'

const nodes = (JSON.parse(readFileSync(new URL('../fixtures/agent-hq.json', import.meta.url), 'utf8')) as { graph: { nodes: GraphNodes } }).graph.nodes

describe('office settings', () => {
  test('bad entries fall back on their own; empty ones are dropped', () => {
    const s = parseOfficeSettings({
      v: 1,
      rooms: { a: { role: 'lounge', seats: ['builder'] }, b: { role: 'castle' }, c: 'nonsense' },
      items: { x: { kind: 'off' }, y: { kind: 'spaceship', flip: true }, z: {} },
      other: { kept: true },
    })
    assert.deepEqual(s.rooms, { a: { role: 'lounge', seats: ['builder'] } })
    assert.deepEqual(s.items, { x: { kind: 'off' }, y: { flip: true } })
    assert.deepEqual(s.other, { kept: true })
    assert.deepEqual(parseOfficeSettings({ v: 2 }), { v: 1 })
    assert.deepEqual(parseOfficeSettings(null), { v: 1 })
  })

  test('patches add and clear fields, and drop what is left empty', () => {
    let s = withItem({ v: 1 }, 'desk', { flip: true })
    assert.deepEqual(s.items, { desk: { flip: true } })
    s = withItem(s, 'desk', { flip: false })
    assert.equal(s.items, undefined)
    s = withRoom(s, 'r', { seats: ['qa'] })
    s = withRoom(s, 'r', { role: 'meeting' })
    assert.deepEqual(s.rooms, { r: { seats: ['qa'], role: 'meeting' } })
    assert.deepEqual(seatsOf(s), { r: ['qa'] })
  })

  test('flipping the flagged desks clears the seat-behind-desk issues', () => {
    const office = readOffice(nodes)
    const flagged = office.issues.filter((i) => i.kind === 'seat-behind-desk')
    assert.equal(flagged.length, 8)
    let s = parseOfficeSettings({ v: 1 })
    for (const i of flagged) if (i.kind === 'seat-behind-desk') s = withItem(s, i.deskId, { flip: true })
    const fixed = readOffice(nodes, overridesOf(s))
    assert.equal(fixed.issues.filter((i) => i.kind === 'seat-behind-desk').length, 0)
  })

  test('an item turned off has no spots but stays in the way; a room can be given another role', () => {
    const office = readOffice(nodes)
    const sofa = office.furniture.find((f) => f.kind === 'sofa')!
    assert.ok(office.spots.some((s) => s.itemId === sofa.id))
    const room = office.rooms.find((r) => r.role === 'lounge')!
    const changed = readOffice(nodes, { items: { [sofa.id]: { kind: 'off' } }, rooms: { [room.id]: { role: 'meeting' } } })
    assert.ok(!changed.spots.some((s) => s.itemId === sofa.id))
    assert.ok(changed.furniture.find((f) => f.id === sofa.id)!.off)
    const r = changed.rooms.find((x) => x.id === room.id)!
    assert.equal(r.role, 'meeting')
    assert.equal(r.roleFrom, 'settings')
  })

  test('workers sit first in the rooms a manager gave their role', () => {
    const office = readOffice(nodes)
    const lounge = office.rooms.find((r) => r.role === 'research')!
    const choreo = new Choreographer(office, DEFAULT_RULES, { [lounge.id]: ['builder'] })
    const state = emptyState()
    for (const e of new Simulator({ seed: 3 }).advance(120_000)) apply(state, e)
    choreo.update(state, state.now)
    const builders = [...state.workers.values()].filter((w) => w.profile.role === 'builder' && w.status === 'working')
    assert.ok(builders.length > 0)
    const there = builders.filter((w) => choreo.spotOf(w.id)?.roomId === lounge.id)
    assert.ok(there.length > 0, 'at least one working builder sits in the chosen room')
  })

  test('the setup prompt lists every room and the issues, with ids', () => {
    const office = readOffice(nodes)
    const prompt = setupPrompt(office, { v: 1 }, 'AI Agent HQ')
    for (const r of office.rooms) assert.ok(prompt.includes(r.id), r.name)
    assert.ok(prompt.includes('sits behind'))
    assert.ok(prompt.includes('"v": 1'))
  })
})
