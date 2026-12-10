import * as THREE from 'three'
import type { V3 } from '../entities'
import { turnFacing } from '../link/scene'

/* Measures where a TV model's actual display surface sits in world space, so the glowing screen
   plane aligns with the model's bezel instead of guessing from catalog dimensions (which often
   include a deep stand or legs and push the plane forward or too low). */

/** Small forward nudge (m) so the screen plane clears the model's glass without z-fighting. */
const SCREEN_OFFSET_M = 0.005

export type TvScreenHint = {
  /** Plan [x, z] of the room's centre, used only to break front-vs-back ties when geometry cannot. */
  roomCentre?: [number, number]
  /** Plan [dx, dz] pointing away from a host wall for wall-mounted TVs (overrides inverted normals). */
  wallOffset?: [number, number]
  /** Soft tie-breaker facing [dx, dz] when geometry has no oriented normal (never overrides real normals). */
  preferredFacing?: [number, number]
}

export type MeasuredTvScreen = {
  /** World-space centre of the screen plane, already nudged `SCREEN_OFFSET_M` in front of the glass. */
  position: V3
  /** Y rotation aligning MediaEffect's local +x screen normal with the screen's outward world normal. */
  rotationY: number
  /** Exact screen width (m) along the horizontal plane. */
  width: number
  /** Exact screen height (m) vertically. */
  height: number
}

const _v = new THREE.Vector3()
const _a = new THREE.Vector3()
const _b = new THREE.Vector3()
const _c = new THREE.Vector3()
const _e1 = new THREE.Vector3()
const _e2 = new THREE.Vector3()
const _cross = new THREE.Vector3()
const _nMat = new THREE.Matrix3()

/** Collects only the meshes owned by `root`, skipping any nested child Pascal items placed on it. */
function ownMeshes(root: THREE.Object3D): THREE.Mesh[] {
  const out: THREE.Mesh[] = []
  const visit = (node: THREE.Object3D) => {
    if (node !== root && ('itemModelSettled' in node.userData || 'itemHasAnimations' in node.userData)) return
    if (!node.visible) return
    const mesh = node as THREE.Mesh
    if (mesh.isMesh && mesh.geometry?.getAttribute('position')?.count) out.push(mesh)
    for (const child of node.children) visit(child)
  }
  visit(root)
  return out
}

/** Area-weighted average world normal of a mesh's triangles (falls back to vertex normals). */
function averageWorldNormal(mesh: THREE.Mesh): THREE.Vector3 {
  const geom = mesh.geometry
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined
  const out = new THREE.Vector3()
  if (!pos || pos.count < 3) return out
  const index = geom.getIndex()
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3)
  if (triCount > 0) {
    const mw = mesh.matrixWorld
    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2
      _a.fromBufferAttribute(pos, i0).applyMatrix4(mw)
      _b.fromBufferAttribute(pos, i1).applyMatrix4(mw)
      _c.fromBufferAttribute(pos, i2).applyMatrix4(mw)
      _e1.subVectors(_b, _a)
      _e2.subVectors(_c, _a)
      _cross.crossVectors(_e1, _e2)
      out.add(_cross)
    }
    if (out.lengthSq() > 1e-10) return out.normalize()
  }
  const norm = geom.getAttribute('normal') as THREE.BufferAttribute | undefined
  if (norm && norm.count > 0) {
    _nMat.getNormalMatrix(mesh.matrixWorld)
    for (let i = 0; i < norm.count; i++) {
      _v.fromBufferAttribute(norm, i).applyMatrix3(_nMat)
      out.add(_v)
    }
    if (out.lengthSq() > 1e-10) return out.normalize()
  }
  return out
}

/** Projects every vertex of `meshes` onto an orthonormal horizontal frame `(F, U=(0,1,0), R)`. */
function projectExtents(
  meshes: THREE.Mesh[],
  fx: number,
  fz: number,
  rx: number,
  rz: number,
  yMinFilter = -Infinity,
) {
  let minF = Infinity, maxF = -Infinity
  let minR = Infinity, maxR = -Infinity
  let minY = Infinity, maxY = -Infinity
  for (const mesh of meshes) {
    const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
    if (!pos) continue
    const mw = mesh.matrixWorld
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(mw)
      if (_v.y < yMinFilter) continue
      const pf = _v.x * fx + _v.z * fz
      const pr = _v.x * rx + _v.z * rz
      if (pf < minF) minF = pf
      if (pf > maxF) maxF = pf
      if (pr < minR) minR = pr
      if (pr > maxR) maxR = pr
      if (_v.y < minY) minY = _v.y
      if (_v.y > maxY) maxY = _v.y
    }
  }
  return { minF, maxF, minR, maxR, minY, maxY }
}

/** Extracts two unit horizontal basis vectors aligned with `root`'s world yaw. */
function horizontalAxes(root: THREE.Object3D): { ax: [number, number]; az: [number, number] } {
  const e = root.matrixWorld.elements
  let xx = e[0]!, xz = e[2]!
  let zx = e[8]!, zz = e[10]!
  const xLen = Math.hypot(xx, xz)
  const zLen = Math.hypot(zx, zz)
  if (xLen > 1e-4) {
    xx /= xLen; xz /= xLen
    // Keep the second axis orthogonal in XZ even if the model has slight pitch/roll.
    return { ax: [xx, xz], az: [-xz, xx] }
  }
  if (zLen > 1e-4) {
    zx /= zLen; zz /= zLen
    return { ax: [zz, -zx], az: [zx, zz] }
  }
  return { ax: [1, 0], az: [0, 1] }
}

function screenMaterialScore(mesh: THREE.Mesh): number {
  let score = 0
  const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).filter(Boolean)
  const names = [mesh.name, ...mats.map((m) => m.name ?? '')].join(' ')
  if (/screen|display|lcd|oled|panel|tv_glass/i.test(names)) score += 50
  for (const m of mats) {
    const std = m as THREE.MeshStandardMaterial
    const color = std.color
    const rough = typeof std.roughness === 'number' ? std.roughness : 1
    if (color) {
      const lum = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b
      // TV screens are dark and smoother than matte plastic bezels.
      if (lum < 0.15 && rough <= 0.4) score += 30
      else if (lum < 0.25 && rough <= 0.55) score += 12
    }
  }
  return score
}

/** Chooses between `+(fx, fz)` and `-(fx, fz)` using wall offset or room centre when available. */
function pickFrontSign(
  fx: number,
  fz: number,
  cx: number,
  cz: number,
  hint?: TvScreenHint,
): 1 | -1 {
  if (hint?.wallOffset) {
    const [wx, wz] = hint.wallOffset
    if (Math.hypot(wx, wz) > 0.005) return fx * wx + fz * wz >= 0 ? 1 : -1
  }
  if (hint?.roomCentre) {
    const dx = hint.roomCentre[0] - cx
    const dz = hint.roomCentre[1] - cz
    if (Math.hypot(dx, dz) > 0.05) return fx * dx + fz * dz >= 0 ? 1 : -1
  }
  if (hint?.preferredFacing) {
    const [px, pz] = hint.preferredFacing
    if (Math.hypot(px, pz) > 0.005) return fx * px + fz * pz >= 0 ? 1 : -1
  }
  return 1
}

/**
 * Measures the display plane of a loaded TV `Object3D` in world space.
 *
 * Strategy A: look for a dedicated flat vertical screen sub-mesh (e.g. a glossy screen quad or
 * `slot_screen` mesh), using its exact size, centre and triangle normal.
 * Strategy B: for single-mesh TVs, isolate the thin upper panel above any stand/legs in the TV's
 * own yaw-aligned frame and place the screen flush on its front face with a thin bezel inset.
 */
export function measureTvScreen(root: THREE.Object3D, hint?: TvScreenHint): MeasuredTvScreen | null {
  root.updateWorldMatrix(true, true)
  const meshes = ownMeshes(root)
  if (meshes.length === 0) return null

  const { ax, az } = horizontalAxes(root)
  const whole = projectExtents(meshes, ax[0], ax[1], az[0], az[1])
  if (!Number.isFinite(whole.minY)) return null
  const totalH = whole.maxY - whole.minY
  const spanX = whole.maxF - whole.minF
  const spanZ = whole.maxR - whole.minR
  const itemMaxHoriz = Math.max(spanX, spanZ)
  if (itemMaxHoriz < 0.2 || totalH < 0.15) return null

  // Upper 65% of the whole TV gives the thin bezel's centre along any normal, excluding deep stands.
  const upperY = whole.minY + totalH * 0.35

  // --- Strategy A: dedicated flat vertical screen sub-mesh ---
  type Candidate = {
    score: number
    fx: number
    fz: number
    rx: number
    rz: number
    ext: ReturnType<typeof projectExtents>
    hasOrientedNormal: boolean
  }
  let best: Candidate | null = null

  for (const mesh of meshes) {
    const avgN = averageWorldNormal(mesh)
    const hLen = Math.hypot(avgN.x, avgN.z)
    let fx: number, fz: number, rx: number, rz: number
    let hasOrientedNormal = false

    if (hLen > 0.7 && Math.abs(avgN.y) < 0.45) {
      fx = avgN.x / hLen
      fz = avgN.z / hLen
      // R x (0, 1, 0) = F -> R = (fz, 0, -fx)
      rx = fz
      rz = -fx
      hasOrientedNormal = true
    } else {
      // Double-sided or symmetric quad: test both object horizontal axes and take the thin one.
      const extA = projectExtents([mesh], ax[0], ax[1], az[0], az[1])
      if (!Number.isFinite(extA.minY)) continue
      if (extA.maxF - extA.minF <= extA.maxR - extA.minR) {
        fx = ax[0]; fz = ax[1]; rx = az[0]; rz = az[1]
      } else {
        fx = az[0]; fz = az[1]; rx = -ax[0]; rz = -ax[1]
      }
    }

    const ext = projectExtents([mesh], fx, fz, rx, rz)
    if (!Number.isFinite(ext.minY)) continue
    const depth = ext.maxF - ext.minF
    const width = ext.maxR - ext.minR
    const height = ext.maxY - ext.minY
    if (width < 0.22 || height < 0.14) continue
    // Must be a flat screen surface, not the full TV body or stand.
    if (depth > Math.max(0.025, Math.min(width, height) * 0.08)) continue
    const aspect = width / height
    if (aspect < 1.1 || aspect > 3.2) continue
    // Screen should span most of the TV's width (skips tiny logos, badges, camera lenses).
    if (width < itemMaxHoriz * 0.55) continue

    const area = width * height
    let score = screenMaterialScore(mesh) + area * 12
    if (depth < 0.005) score += 25
    if (hasOrientedNormal) score += 10

    if (!best || score > best.score) {
      best = { score, fx, fz, rx, rz, ext, hasOrientedNormal }
    }
  }

  if (best) {
    let { fx, fz, rx, rz } = best
    const { ext } = best
    const bodyMeshes = meshes.length > 1 ? meshes : []
    const midR = (ext.minR + ext.maxR) / 2
    const midY = (ext.minY + ext.maxY) / 2
    const midF = (ext.minF + ext.maxF) / 2
    const cx = fx * midF + rx * midR
    const cz = fz * midF + rz * midR

    // Confirm outward normal direction: if the mesh had no net winding normal, check which side of
    // the TV's upper panel it sits on, falling back to wall offset / room centre.
    if (!best.hasOrientedNormal) {
      let sign: 1 | -1 | 0 = 0
      if (bodyMeshes.length > 0) {
        const panel = projectExtents(bodyMeshes, fx, fz, rx, rz, upperY)
        if (Number.isFinite(panel.minF)) {
          const panelMid = (panel.minF + panel.maxF) / 2
          if (Math.abs(midF - panelMid) > 0.003) sign = midF >= panelMid ? 1 : -1
        }
      }
      if (sign === 0) sign = pickFrontSign(fx, fz, cx, cz, hint)
      if (sign < 0) {
        fx = -fx; fz = -fz
        rx = -rx; rz = -rz
      }
    } else if (hint?.wallOffset) {
      // Guard against inverted normals on a wall-mounted TV: never face into the host wall.
      const [wx, wz] = hint.wallOffset
      if (Math.hypot(wx, wz) > 0.005 && fx * wx + fz * wz < -0.25) {
        fx = -fx; fz = -fz
        rx = -rx; rz = -rz
      }
    }

    const frontF = fx * cx + fz * cz + (ext.maxF - ext.minF) / 2 + SCREEN_OFFSET_M
    const rCoord = rx * cx + rz * cz
    return {
      position: [fx * frontF + rx * rCoord, midY, fz * frontF + rz * rCoord],
      rotationY: turnFacing(fx, fz),
      width: ext.maxR - ext.minR,
      height: ext.maxY - ext.minY,
    }
  }

  // --- Strategy B: general single-mesh / merged-geometry TV ---
  // Measure the upper 65% of vertices so a deep stand or legs don't inflate panel thickness.
  const upper = projectExtents(meshes, ax[0], ax[1], az[0], az[1], upperY)
  if (!Number.isFinite(upper.minY)) return null
  const upperSpanX = upper.maxF - upper.minF
  const upperSpanZ = upper.maxR - upper.minR
  // Thin axis is depth (F), wide axis is width (R).
  let fx: number, fz: number, rx: number, rz: number
  if (upperSpanX <= upperSpanZ) {
    fx = ax[0]; fz = ax[1]; rx = az[0]; rz = az[1]
  } else {
    fx = az[0]; fz = az[1]; rx = -ax[0]; rz = -ax[1]
  }

  // Bucket vertices vertically to separate the full-width display panel from narrower stands/feet.
  const BINS = 24
  const binMinR = new Float64Array(BINS).fill(Infinity)
  const binMaxR = new Float64Array(BINS).fill(-Infinity)
  const binMinF = new Float64Array(BINS).fill(Infinity)
  const binMaxF = new Float64Array(BINS).fill(-Infinity)
  let maxRowW = 0
  for (const mesh of meshes) {
    const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
    if (!pos) continue
    const mw = mesh.matrixWorld
    for (let i = 0; i < pos.count; i++) {
      _v.fromBufferAttribute(pos, i).applyMatrix4(mw)
      const b = Math.min(BINS - 1, Math.max(0, Math.floor(((_v.y - whole.minY) / totalH) * BINS)))
      const pf = _v.x * fx + _v.z * fz
      const pr = _v.x * rx + _v.z * rz
      if (pr < binMinR[b]!) binMinR[b] = pr
      if (pr > binMaxR[b]!) binMaxR[b] = pr
      if (pf < binMinF[b]!) binMinF[b] = pf
      if (pf > binMaxF[b]!) binMaxF[b] = pf
    }
  }
  for (let b = 0; b < BINS; b++) {
    if (Number.isFinite(binMinR[b]!)) maxRowW = Math.max(maxRowW, binMaxR[b]! - binMinR[b]!)
  }
  if (maxRowW < 0.2) return null

  // Walk down from the top to find the contiguous wide panel band (stops where the narrow stand begins).
  let topBin = BINS - 1
  while (topBin > 0 && (!Number.isFinite(binMinR[topBin]!) || binMaxR[topBin]! - binMinR[topBin]! < maxRowW * 0.72)) {
    topBin--
  }
  let botBin = topBin
  while (botBin > 0 && Number.isFinite(binMinR[botBin - 1]!) && binMaxR[botBin - 1]! - binMinR[botBin - 1]! >= maxRowW * 0.72) {
    botBin--
  }

  let panelMinR = Infinity, panelMaxR = -Infinity
  let panelMinF = Infinity, panelMaxF = -Infinity
  for (let b = botBin; b <= topBin; b++) {
    if (!Number.isFinite(binMinR[b]!)) continue
    panelMinR = Math.min(panelMinR, binMinR[b]!)
    panelMaxR = Math.max(panelMaxR, binMaxR[b]!)
    panelMinF = Math.min(panelMinF, binMinF[b]!)
    panelMaxF = Math.max(panelMaxF, binMaxF[b]!)
  }
  const panelMinY = whole.minY + (botBin / BINS) * totalH
  const panelMaxY = whole.minY + ((topBin + 1) / BINS) * totalH
  const panelW = panelMaxR - panelMinR
  const panelH = Math.max(0.15, panelMaxY - panelMinY)
  const midR = (panelMinR + panelMaxR) / 2
  const midF = (panelMinF + panelMaxF) / 2
  const cx = fx * midF + rx * midR
  const cz = fz * midF + rz * midR

  const sign = pickFrontSign(fx, fz, cx, cz, hint)
  if (sign < 0) {
    fx = -fx; fz = -fz
    rx = -rx; rz = -rz
  }

  const frontF = (sign > 0 ? panelMaxF : -panelMinF) + SCREEN_OFFSET_M
  const rCoord = sign > 0 ? midR : -midR
  // Subtle inset so the lit display stays cleanly inside the outer bezel.
  const width = Math.max(0.22, panelW * 0.94)
  const height = Math.max(0.14, Math.min(panelH * 0.91, width * (10 / 16)))

  return {
    position: [fx * frontF + rx * rCoord, (panelMinY + panelMaxY) / 2, fz * frontF + rz * rCoord],
    rotationY: turnFacing(fx, fz),
    width,
    height,
  }
}
