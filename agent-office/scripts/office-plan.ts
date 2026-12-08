/* Draws what `readOffice` found as an SVG plan, to check it by eye: rooms by role, walls and
   doors, the walk grid, furniture footprints, spots with the way they face, the walk from the
   entrance to every work and lounge spot, and the issues.

   node scripts/office-plan.ts [scene.json] [out.svg] [levelIndex]
   scene.json is a scene read (`{ graph: { nodes } }`) or a bare `{ nodes }`. */

import { readFileSync, writeFileSync } from 'node:fs'
import type { GraphNodes, V2 } from '../src/office/graph.ts'
import { centerOf, findPath, FREE, ITEM, WALL } from '../src/office/nav.ts'
import { readOffice, type RoomRole, type SpotKind } from '../src/office/office.ts'

const [input = 'tests/fixtures/agent-hq.json', out = 'office-plan.svg', levelArg = '0'] = process.argv.slice(2)
const raw = JSON.parse(readFileSync(input, 'utf8'))
const nodes: GraphNodes = raw.graph?.nodes ?? raw.nodes ?? raw
const office = readOffice(nodes)
const level = office.levels.filter((l) => l.grid)[Number(levelArg)]
if (!level?.grid) throw new Error('No level with a floor')
const g = level.grid

const S = 40 // px per metre
const pad = 1.5
const [ox, oz] = g.origin
const W = (g.cols * g.cell + pad * 2) * S
const H = (g.rows * g.cell + pad * 2) * S + 150
const X = (x: number) => ((x - ox + pad) * S).toFixed(1)
const Z = (z: number) => ((z - oz + pad) * S).toFixed(1)
const pts = (ps: V2[]) => ps.map(([x, z]) => `${X(x)},${Z(z)}`).join(' ')
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')

const ROLE: Record<RoomRole, string> = {
  lead: '#f5d0fe', work: '#bfdbfe', research: '#c7d2fe', infra: '#e2e8f0', meeting: '#fde68a',
  lounge: '#fed7aa', play: '#bbf7d0', hub: '#e0f2fe', restroom: '#f1f5f9', other: '#f8fafc',
}
const SPOT: Record<SpotKind, string> = {
  work: '#2563eb', meeting: '#ca8a04', lounge: '#ea580c', coffee: '#92400e', play: '#16a34a', infra: '#475569', entrance: '#db2777',
}

const svg: string[] = []
svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="ui-sans-serif, system-ui" font-size="11">`)
svg.push(`<rect width="100%" height="100%" fill="#fff"/>`)

for (const r of office.rooms.filter((r) => r.levelId === level.id)) {
  svg.push(`<polygon points="${pts(r.polygon)}" fill="${ROLE[r.role]}" stroke="none"/>`)
}
// grid: walls and furniture as the walk sees them
for (let r = 0; r < g.rows; r++) {
  for (let c = 0; c < g.cols; c++) {
    const v = g.cells[r * g.cols + c]
    if (v === FREE || (v !== WALL && v !== ITEM)) continue
    const [x, z] = centerOf(g, c, r)
    svg.push(`<rect x="${X(x - g.cell / 2)}" y="${Z(z - g.cell / 2)}" width="${g.cell * S}" height="${g.cell * S}" fill="${v === WALL ? '#94a3b8' : '#d6c3a5'}" opacity="0.45"/>`)
  }
}
for (const n of Object.values(nodes)) {
  if (n?.type !== 'wall' || !n.start || !n.end) continue
  svg.push(`<line x1="${X(n.start[0])}" y1="${Z(n.start[1])}" x2="${X(n.end[0])}" y2="${Z(n.end[1])}" stroke="#0f172a" stroke-width="${(n.thickness ?? 0.15) * S}" stroke-linecap="square"/>`)
}
for (const n of Object.values(nodes)) {
  if (n?.type !== 'door' && n?.type !== 'window') continue
  const w = nodes[n.wallId ?? n.parentId ?? '']
  if (!w?.start || !w.end) continue
  const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]) || 1
  const [dx, dz] = [(w.end[0] - w.start[0]) / len, (w.end[1] - w.start[1]) / len]
  const at = n.position?.[0] ?? 0
  const half = (n.width ?? 0.9) / 2
  const a: V2 = [w.start[0] + dx * (at - half), w.start[1] + dz * (at - half)]
  const b: V2 = [w.start[0] + dx * (at + half), w.start[1] + dz * (at + half)]
  svg.push(`<line x1="${X(a[0])}" y1="${Z(a[1])}" x2="${X(b[0])}" y2="${Z(b[1])}" stroke="${n.type === 'door' ? '#22c55e' : '#7dd3fc'}" stroke-width="${n.type === 'door' ? 5 : 3}"/>`)
}
for (const r of office.rooms.filter((r) => r.levelId === level.id)) {
  const cx = r.polygon.reduce((s, p) => s + p[0], 0) / r.polygon.length
  const cz = r.polygon.reduce((s, p) => s + p[1], 0) / r.polygon.length
  svg.push(`<text x="${X(cx)}" y="${Z(cz)}" text-anchor="middle" font-weight="600" fill="#334155" opacity="0.8">${esc(r.name)}</text>`)
  svg.push(`<text x="${X(cx)}" y="${Number(Z(cz)) + 13}" text-anchor="middle" fill="#64748b">${r.role} · ${r.area.toFixed(0)} m²</text>`)
}
for (const f of office.furniture.filter((f) => f.levelId === level.id && f.box)) {
  const b = f.box!
  const corners: V2[] = [[b.min[0], b.min[2]], [b.max[0], b.min[2]], [b.max[0], b.max[2]], [b.min[0], b.max[2]]]
  const c = Math.cos(f.place.yaw)
  const s = Math.sin(f.place.yaw)
  const plan = corners.map(([x, z]): V2 => [f.place.position[0] + c * x + s * z, f.place.position[2] - s * x + c * z])
  svg.push(`<polygon points="${pts(plan)}" fill="none" stroke="#78350f" stroke-width="1" opacity="0.7"><title>${esc(`${f.name} (${f.kind})`)}</title></polygon>`)
  for (const sc of f.screens) svg.push(`<circle cx="${X(sc[0])}" cy="${Z(sc[1])}" r="2.5" fill="#06b6d4"/>`)
}
// walks from the entrance
const entrance = office.spots.find((s) => s.levelId === level.id && s.kind === 'entrance')
if (entrance) {
  for (const s of office.spots.filter((s) => s.levelId === level.id && (s.kind === 'work' || s.kind === 'lounge'))) {
    const p = findPath(g, entrance.position, s.position)
    if (p) svg.push(`<polyline points="${pts(p.points)}" fill="none" stroke="${SPOT[s.kind]}" stroke-width="1.5" opacity="0.45" stroke-linejoin="round"/>`)
  }
}
for (const s of office.spots.filter((s) => s.levelId === level.id)) {
  const [x, z] = s.position
  const tip: V2 = [x + Math.sin(s.yaw) * 0.4, z + Math.cos(s.yaw) * 0.4]
  svg.push(`<line x1="${X(x)}" y1="${Z(z)}" x2="${X(tip[0])}" y2="${Z(tip[1])}" stroke="${SPOT[s.kind]}" stroke-width="2.5"/>`)
  svg.push(s.pose === 'sit'
    ? `<circle cx="${X(x)}" cy="${Z(z)}" r="6" fill="${SPOT[s.kind]}" stroke="#fff" stroke-width="1.5"><title>${s.kind}</title></circle>`
    : `<rect x="${Number(X(x)) - 5}" y="${Number(Z(z)) - 5}" width="10" height="10" fill="${SPOT[s.kind]}" stroke="#fff" stroke-width="1.5"><title>${s.kind}</title></rect>`)
}
for (const i of office.issues) {
  if (i.kind !== 'seat-behind-desk') continue
  const chair = office.furniture.find((f) => f.id === i.chairId)!
  const [x, z] = [chair.place.position[0], chair.place.position[2]]
  svg.push(`<g stroke="#dc2626" stroke-width="2.5"><line x1="${Number(X(x)) - 9}" y1="${Number(Z(z)) - 9}" x2="${Number(X(x)) + 9}" y2="${Number(Z(z)) + 9}"/><line x1="${Number(X(x)) + 9}" y1="${Number(Z(z)) - 9}" x2="${Number(X(x)) - 9}" y2="${Number(Z(z)) + 9}"/></g>`)
}
// legend
let ly = (g.rows * g.cell + pad * 2) * S + 10
let lx = 20
for (const [k, color] of Object.entries(SPOT)) {
  svg.push(`<circle cx="${lx}" cy="${ly + 6}" r="6" fill="${color}"/><text x="${lx + 10}" y="${ly + 10}">${k} (${office.spots.filter((s) => s.kind === k && s.levelId === level.id).length})</text>`)
  lx += 120
}
ly += 24
svg.push(`<text x="20" y="${ly + 10}" fill="#334155">● seated  ■ standing  tick = facing  cyan dots = screens  green = doors  red ✕ = chair behind its desk  lines = walks from the entrance</text>`)
ly += 20
for (const i of office.issues.slice(0, 4)) {
  svg.push(`<text x="20" y="${ly + 10}" fill="#dc2626">${esc(i.message)}</text>`)
  ly += 16
}
if (office.issues.length > 4) svg.push(`<text x="20" y="${ly + 10}" fill="#dc2626">…and ${office.issues.length - 4} more</text>`)
svg.push('</svg>')
writeFileSync(out, svg.join('\n'))
console.log(`${out}: ${office.rooms.length} rooms, ${office.furniture.length} items, ${office.spots.length} spots, ${office.issues.length} issues`)
