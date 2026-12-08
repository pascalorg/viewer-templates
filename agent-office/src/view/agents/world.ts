import * as THREE from 'three'
import { buildingTransform, type GraphNodes, type V2 } from '../../office/graph'

/* From a level's plan (where the office reader and the walkers live) to the world the viewer draws:
   the building's position and turn, and the height of the floor's top. */

/** The top of the floor slab the agents stand on, above the level's base (m), when a level's slabs
    don't say (a slab's `elevation` is its top). */
export const FLOOR_Y = 0.05

export type World = {
  point: (levelId: string, p: V2, y?: number, out?: THREE.Vector3) => THREE.Vector3
  yaw: (levelId: string, yaw: number) => number
}

export function worldOf(nodes: GraphNodes): World {
  const cache = new Map<string, { x: number; y: number; z: number; c: number; s: number; yaw: number }>()
  const t = (levelId: string) => {
    let hit = cache.get(levelId)
    if (!hit) {
      const b = buildingTransform(nodes, levelId)
      // levels stack by their own heights below this one
      const level = nodes[levelId]
      const below = Object.values(nodes).filter((n) => n?.type === 'level' && n.parentId === level?.parentId && (n.level ?? 0) < (level?.level ?? 0))
      const base = below.reduce((h, n) => h + (n?.height ?? 0), 0)
      // the floor: the level's highest slab (a terrace's deck stands on the roof below it)
      const slabs = Object.values(nodes).filter((n) => n?.type === 'slab' && n.parentId === levelId && n.visible !== false)
      const floor = slabs.length ? Math.max(...slabs.map((n) => (n as { elevation?: number }).elevation ?? FLOOR_Y)) : FLOOR_Y
      hit = { x: b.position[0], y: b.position[1] + base + floor, z: b.position[2], c: Math.cos(b.yaw), s: Math.sin(b.yaw), yaw: b.yaw }
      cache.set(levelId, hit)
    }
    return hit
  }
  return {
    point: (levelId, [x, z], y = 0, out = new THREE.Vector3()) => {
      const k = t(levelId)
      return out.set(k.x + k.c * x + k.s * z, k.y + y, k.z - k.s * x + k.c * z)
    },
    yaw: (levelId, yaw) => yaw + t(levelId).yaw,
  }
}
