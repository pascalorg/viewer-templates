import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { firstFloor, floorsOf } from '../../src/office/floors.ts'
import type { GraphNodes } from '../../src/office/graph.ts'

/* The floor picker's floors, read from the AI Agent HQ project before and after its roof terrace. */

const nodesOf = (file: string): GraphNodes => JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), 'utf8')).graph.nodes

test('the terrace project offers its roof, the terrace and the ground floor, and opens on the terrace', () => {
  const floors = floorsOf(nodesOf('agent-hq-terrace.json'))
  assert.deepEqual(floors.map((f) => f.name), ['Roof', 'Roof Terrace', 'Ground floor'])
  // the roof view cuts nothing: every level shows, roofs on
  assert.equal(floors[0]!.id, null)
  assert.equal(firstFloor(floors)?.name, 'Roof Terrace')
})

test('a single floor under a roof offers the roof view and the floor, and opens on the floor', () => {
  const floors = floorsOf(nodesOf('agent-hq.json'))
  assert.deepEqual(floors.map((f) => [f.id === null, f.name]), [[true, 'Roof'], [false, 'Ground floor']])
  assert.equal(firstFloor(floors)?.name, 'Ground floor')
})

test('a building without a roof offers only its floors, and an empty level is none', () => {
  const nodes = nodesOf('agent-hq.json')
  const roofless = Object.fromEntries(Object.entries(nodes).filter(([, n]) => n?.type !== 'roof' && n?.type !== 'roof-segment'))
  // one floor left: the picker doesn't show
  assert.deepEqual(floorsOf(roofless).map((f) => f.name), ['Ground floor'])
})
