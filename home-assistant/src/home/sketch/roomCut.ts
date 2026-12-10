import { sceneRegistry } from '@pascal-app/core'
import { BATCHED_LAYER, hideFromScene, showInScene } from '@pascal-app/viewer'
import type { ViewerSource } from '@pascal-app/viewer/ui'
import * as THREE from 'three'
import { type DevelopRoom, insideOutline } from './roomInk'

/**
 * View-dependent wall cutaway for a picked room.
 *
 * Only the picked room's own perimeter walls (including walls shared with a neighbouring room)
 * whose inner face is turned toward the camera stay full-height and opaque, so the room's lights
 * visibly wash over them. Every other wall, fence and column on the storey — all other rooms'
 * walls plus the picked room's own near walls whose outward side faces the camera — is cut down
 * to `CUT_HEIGHT`, regardless of where the camera sits.
 *
 * Precomputed once when a room is picked; per-camera-move evaluation does one 2D dot product per
 * perimeter wall (~4–8 walls) and allocates no materials or Three.js objects.
 */

export type CutSolidNode = {
  id?: string
  type?: string
  parentId?: string | null
  start?: [number, number]
  end?: [number, number]
  path?: [number, number][]
  position?: [number, number, number]
  height?: number
  thickness?: number
}

type Segment2 = [number, number, number, number]

type RoomCutEntry =
  | {
      id: string
      relation: 'room-perimeter'
      outNormal: [number, number]
      refPoint: [number, number]
      isCut: boolean
    }
  | {
      id: string
      relation: 'other'
      isCut: boolean
    }

export type RoomCutPlan = {
  levelId: string | null
  outline: [number, number][]
  floorY: number
  entries: RoomCutEntry[]
  cutIds: Set<string>
}

/** Cosine hysteresis (~2.3°) around grazing angle so perimeter walls do not flicker at edge-on views. */
const PERIMETER_HYSTERESIS = 0.04
/** Minimum wall segment length (m) to treat as having a well-defined normal. */
const MIN_SEGMENT_LENGTH = 0.05

const _pt = new THREE.Vector3()
const _identity = new THREE.Matrix4()

/** Shortest distance from point (x, z) to any edge of `outline`. */
function distanceToOutline(outline: readonly [number, number][], x: number, z: number): number {
  let best = Infinity
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [ax, az] = outline[j]!
    const [bx, bz] = outline[i]!
    const dx = bx - ax
    const dz = bz - az
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / Math.max(dx * dx + dz * dz, 1e-9)))
    const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t))
    if (d < best) best = d
  }
  return best
}

/** Transforms a level-local [x, z] pair into world [x, z]. */
function toWorldXZ(matrix: THREE.Matrix4, x: number, z: number): [number, number] {
  _pt.set(x, 0, z).applyMatrix4(matrix)
  return [_pt.x, _pt.z]
}

/** World-space 2D segments of a wall node. */
function segmentsOf(node: CutSolidNode, matrix: THREE.Matrix4): Segment2[] {
  if (Array.isArray(node.path) && node.path.length >= 2) {
    const out: Segment2[] = []
    for (let i = 0; i + 1 < node.path.length; i++) {
      const p0 = node.path[i]!
      const p1 = node.path[i + 1]!
      const [ax, az] = toWorldXZ(matrix, p0[0], p0[1])
      const [bx, bz] = toWorldXZ(matrix, p1[0], p1[1])
      if (Math.hypot(bx - ax, bz - az) >= MIN_SEGMENT_LENGTH) out.push([ax, az, bx, bz])
    }
    return out
  }
  if (Array.isArray(node.start) && Array.isArray(node.end)) {
    const [ax, az] = toWorldXZ(matrix, node.start[0], node.start[1])
    const [bx, bz] = toWorldXZ(matrix, node.end[0], node.end[1])
    if (Math.hypot(bx - ax, bz - az) >= MIN_SEGMENT_LENGTH) return [[ax, az, bx, bz]]
  }
  return []
}

/**
 * Builds the precomputed wall-cutaway plan for `room` on its storey.
 * Classifies each wall bordering `room` (including walls shared with a neighbouring room) with its
 * outward normal and room-bordering midpoint; every other wall, fence or column on the storey is
 * marked `'other'` so it is always cut.
 */
export function buildRoomCutPlan(source: ViewerSource, room: DevelopRoom, floorY: number): RoomCutPlan {
  const nodes = source.nodes as unknown as Record<string, CutSolidNode | undefined>
  const level = room.levelId ? source.objectFor(room.levelId) : undefined
  level?.updateWorldMatrix(true, false)
  const matrix = level?.matrixWorld ?? _identity
  const entries: RoomCutEntry[] = []

  for (const [id, node] of Object.entries(nodes)) {
    if (!node?.type) continue
    if (node.type !== 'wall' && node.type !== 'fence' && node.type !== 'column') continue
    if (room.levelId != null && node.parentId !== room.levelId) continue

    // Only walls bordering the picked room (exterior or shared with a neighbour) can stay full-height.
    if (node.type === 'wall') {
      const segments = segmentsOf(node, matrix)
      if (segments.length === 1) {
        const [ax, az, bx, bz] = segments[0]!
        const len = Math.hypot(bx - ax, bz - az)
        const nx = -(bz - az) / len
        const nz = (bx - ax) / len
        const probe = Math.max((node.thickness ?? 0.2) * 0.6, 0.22) + 0.14
        const reach = probe + 0.15
        const samples = Math.max(4, Math.ceil(len / 0.45))
        let plusCount = 0
        let plusX = 0
        let plusZ = 0
        let minusCount = 0
        let minusX = 0
        let minusZ = 0
        for (let i = 0; i < samples; i++) {
          const t = (i + 0.5) / samples
          const px = ax + (bx - ax) * t
          const pz = az + (bz - az) * t
          if (distanceToOutline(room.outline, px, pz) > reach) continue
          const inPlus = insideOutline(room.outline, px + nx * probe, pz + nz * probe)
          const inMinus = insideOutline(room.outline, px - nx * probe, pz - nz * probe)
          if (inPlus && !inMinus) {
            plusCount++
            plusX += px
            plusZ += pz
          } else if (inMinus && !inPlus) {
            minusCount++
            minusX += px
            minusZ += pz
          }
        }
        if (plusCount > 0 || minusCount > 0) {
          const plusInside = plusCount >= minusCount
          const count = plusInside ? plusCount : minusCount
          entries.push({
            id,
            relation: 'room-perimeter',
            // Outward normal points AWAY from the picked room's interior.
            outNormal: plusInside ? [-nx, -nz] : [nx, nz],
            refPoint: plusInside ? [plusX / count, plusZ / count] : [minusX / count, minusZ / count],
            isCut: false,
          })
          continue
        }
      }
    }

    entries.push({ id, relation: 'other', isCut: false })
  }

  return {
    levelId: room.levelId,
    outline: room.outline,
    floorY,
    entries,
    cutIds: new Set<string>(),
  }
}

/**
 * Re-evaluates which walls/fences/columns on the storey should be cut for `cameraPos`.
 * Every wall not belonging to the picked room is always cut; each perimeter wall of the picked
 * room is cut only when the camera is on its outward side (so far/inner-facing walls stay solid).
 * Returns whether the cut set changed so callers skip touching materials and the lid when unchanged.
 */
export function evaluateRoomCut(plan: RoomCutPlan, cameraPos: THREE.Vector3): boolean {
  const cx = cameraPos.x
  const cz = cameraPos.z
  const cameraInsideRoom = insideOutline(plan.outline, cx, cz)

  let changed = false
  for (const entry of plan.entries) {
    let nextCut: boolean
    if (entry.relation === 'other') {
      // Every wall, fence or column outside the picked room is always cut, whatever the camera view.
      nextCut = true
    } else if (cameraInsideRoom) {
      // Inside the picked room, all of its own perimeter walls present their inner face.
      nextCut = false
    } else {
      const vx = cx - entry.refPoint[0]
      const vz = cz - entry.refPoint[1]
      const dist = Math.hypot(vx, vz)
      if (dist > 1e-4) {
        const cos = (entry.outNormal[0] * vx + entry.outNormal[1] * vz) / dist
        nextCut = entry.isCut ? cos > -PERIMETER_HYSTERESIS : cos > PERIMETER_HYSTERESIS
      } else {
        nextCut = false
      }
    }

    if (nextCut !== entry.isCut) {
      entry.isCut = nextCut
      changed = true
    }
    if (nextCut) plan.cutIds.add(entry.id)
    else plan.cutIds.delete(entry.id)
  }

  return changed
}

/**
 * Temporarily hides Pascal's merged `'wall-batch'` meshes on the picked storey and reveals the
 * individual source wall meshes (`'wall-batched'` hold in `scene-visibility.ts`) so each wall can
 * stay full-height or be cut independently as the camera orbits. Restoring re-enables any still-live
 * batch mesh and puts its source walls back under `'wall-batched'` with zero geometry rebuilds.
 */
export function createWallUnbatcher(wallBatchName: string) {
  const hiddenBatches = new Set<THREE.Object3D>()
  const revealedWalls = new Set<THREE.Object3D>()

  return {
    unbatch(scene: THREE.Object3D, levelId: string | null, wallIds: readonly string[]): boolean {
      let changed = false
      const root = (levelId ? sceneRegistry.nodes.get(levelId as never) : undefined) ?? scene
      root.traverse((obj) => {
        if (obj.name === wallBatchName && obj.visible) {
          obj.visible = false
          hiddenBatches.add(obj)
          changed = true
        }
      })
      for (const id of wallIds) {
        const mesh = sceneRegistry.nodes.get(id as never)
        if (!mesh || !mesh.layers.isEnabled(BATCHED_LAYER)) continue
        showInScene(mesh, 'wall-batched')
        revealedWalls.add(mesh)
        changed = true
      }
      return changed
    },
    restore() {
      const liveBatchParents = new Set<THREE.Object3D>()
      for (const batch of hiddenBatches) {
        if (!batch.parent) continue
        batch.visible = true
        liveBatchParents.add(batch.parent)
      }
      for (const wall of revealedWalls) {
        if (!wall.parent) continue
        // Only re-hide a source wall if its level's merged wall-batch mesh is still alive in the scene.
        let hasLiveBatch = false
        for (let at: THREE.Object3D | null = wall.parent; at; at = at.parent) {
          if (liveBatchParents.has(at)) {
            hasLiveBatch = true
            break
          }
        }
        if (hasLiveBatch) hideFromScene(wall, 'wall-batched')
      }
      hiddenBatches.clear()
      revealedWalls.clear()
    },
  }
}
