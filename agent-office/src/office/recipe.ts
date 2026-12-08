import type { V3 } from './graph.ts'

/* Procedural items carry a recipe: parts made of primitive shapes whose sizes and positions are
   expressions over the item's parameters. Evaluating them gives the item's exact extent and where
   its named pieces are (a keyboard says which side a desk is used from, screens where to draw). */

export type Expr = number | string | { op: string; args?: Expr[] }
type Shape = { id?: string; primitive?: string; slot?: string; size?: Expr[]; position?: Expr[]; rotation?: Expr[] }
type Part = { id?: string; label?: string; count?: Expr; shapes?: Shape[] }
export type Recipe = {
  name?: string
  description?: string
  parts?: Part[]
  parameters?: { id: string; default?: number }[]
  /** Its materials: an id, a colour and a name ("Compute LED"). */
  slots?: { id: string; color?: string; label?: string }[]
  classification?: { tags?: string[]; category?: string; functionTags?: string[] }
}

export function evalExpr(e: Expr | undefined, vars: Record<string, number>): number {
  if (typeof e === 'number') return Number.isFinite(e) ? e : 0
  if (typeof e === 'string') return vars[e] ?? 0
  if (!e || typeof e !== 'object') return 0
  const a = (e.args ?? []).map((x) => evalExpr(x, vars))
  switch (e.op) {
    case 'add': return a.reduce((s, x) => s + x, 0)
    case 'sub': return a.length === 1 ? -a[0]! : a.slice(1).reduce((s, x) => s - x, a[0] ?? 0)
    case 'mul': return a.reduce((s, x) => s * x, 1)
    case 'div': return a.length > 1 && a[1] !== 0 ? a[0]! / a[1]! : 0
    case 'min': return a.length ? Math.min(...a) : 0
    case 'max': return a.length ? Math.max(...a) : 0
    case 'neg': return -(a[0] ?? 0)
    default: return 0
  }
}

/** One evaluated shape in the item's own space, as its axis-aligned box (rotation folded in), with
    its own size and XYZ rotation for what needs the true shape (a toed-in monitor's face). */
export type ShapeBox = {
  part: string; label: string; id: string; center: V3; half: V3; size: V3; rotation: V3
  /** Its material slot, and that slot's colour and name, when the recipe has them. */
  slot?: string; color?: string; slotLabel?: string
}
export type Box = { min: V3; max: V3 }

const vec = (v: Expr[] | undefined, vars: Record<string, number>): V3 =>
  [evalExpr(v?.[0], vars), evalExpr(v?.[1], vars), evalExpr(v?.[2], vars)]

/** Half extents of a box turned by an XYZ Euler rotation, as an axis-aligned box. */
function turnedHalf([hx, hy, hz]: V3, [rx, ry, rz]: V3): V3 {
  if (!rx && !ry && !rz) return [hx, hy, hz]
  const [a, b, c] = [Math.cos(rx), Math.cos(ry), Math.cos(rz)]
  const [d, e, f] = [Math.sin(rx), Math.sin(ry), Math.sin(rz)]
  // three.js 'XYZ': R = Rx · Ry · Rz
  const m = [
    [b * c, -b * f, e],
    [a * f + d * e * c, a * c - d * e * f, -d * b],
    [d * f - a * e * c, d * c + a * e * f, a * b],
  ]
  return m.map((row) => Math.abs(row[0]!) * hx + Math.abs(row[1]!) * hy + Math.abs(row[2]!) * hz) as V3
}

export function recipeShapes(recipe: Recipe, params: Record<string, number> = {}): ShapeBox[] {
  const vars: Record<string, number> = {}
  for (const p of recipe.parameters ?? []) if (typeof p.default === 'number') vars[p.id] = p.default
  Object.assign(vars, params)
  const out: ShapeBox[] = []
  for (const part of recipe.parts ?? []) {
    const count = Math.max(1, Math.min(64, Math.round(evalExpr(part.count ?? 1, vars))))
    for (let index = 0; index < count; index++) {
      const at = { ...vars, index }
      for (const s of part.shapes ?? []) {
        const size = vec(s.size, at).map(Math.abs) as V3
        const rotation = vec(s.rotation, at)
        const slot = s.slot ? recipe.slots?.find((x) => x.id === s.slot) : undefined
        out.push({
          part: part.id ?? '', label: part.label ?? '', id: s.id ?? '',
          center: vec(s.position, at),
          half: turnedHalf([size[0] / 2, size[1] / 2, size[2] / 2], rotation),
          size, rotation,
          ...(s.slot ? { slot: s.slot } : {}), ...(slot?.color ? { color: slot.color } : {}), ...(slot?.label ? { slotLabel: slot.label } : {}),
        })
      }
    }
  }
  return out
}

export function boxOf(shapes: ShapeBox[]): Box | null {
  if (!shapes.length) return null
  const min: V3 = [Infinity, Infinity, Infinity]
  const max: V3 = [-Infinity, -Infinity, -Infinity]
  for (const s of shapes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, s.center[i]! - s.half[i]!)
      max[i] = Math.max(max[i]!, s.center[i]! + s.half[i]!)
    }
  }
  return { min, max }
}

/** The shapes whose id or part label matches, e.g. /keyboard|kbd/ or /screen/. */
export const shapesNamed = (shapes: ShapeBox[], re: RegExp) => shapes.filter((s) => re.test(s.id) || re.test(s.label))
