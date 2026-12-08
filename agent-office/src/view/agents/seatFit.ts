import * as THREE from 'three'

/* How an agent fits a seat, measured from the seat's own model: rays dropped along the way the
   agent faces give the cushion's height front to back, and rays thrown back from in front at a few
   heights over the cushion give the backrest's front face and its slope. An office chair, a deep
   sofa and a reclining sun lounger then each seat the agent their own way: on the cushion, its back
   against the backrest, leaning back as far as the backrest does. */

/** A seat as measured, in metres from the spot along the way the agent faces (`along`), and over
    the floor (`top`). */
export type SeatFit = {
  /** The cushion's height over the floor at `along` (front to back), NaN where nothing is hit. */
  profile: Float32Array
  /** The backrest's front face: where it is at `height` over the floor, and how far it leans back
      (radians from upright, 0 for an upright chair). Null for a stool or a bench. */
  back: { along: number; height: number; tilt: number } | null
}

/** The span measured, either side of the spot, and the step (m): a sectional's seat can be 0.9 m in
    front of its backrest. */
const REACH = 1.2
const STEP = 0.04
const SAMPLES = Math.round((2 * REACH) / STEP) + 1
/** Rays start this high over the floor, and a hit higher than `CUSHION_MAX` is not a cushion. */
const DROP_FROM = 1.8
const CUSHION_MAX = 0.8
/** The backrest's probes, over the cushion's top (m). */
const BACK_AT = [0.18, 0.32, 0.46] as const
/** The most a backrest can lean back and still be leant against (a lounger's is about 0.9). */
const MAX_TILT = 1.15

export const alongAt = (i: number) => -REACH + i * STEP

const ray = new THREE.Raycaster()
// Pascal draws items on layers of their own: a ray on the default layer alone passes through them
ray.layers.enableAll()
const DOWN = new THREE.Vector3(0, -1, 0)
const from = new THREE.Vector3()
const dir = new THREE.Vector3()

/** The first hit on a drawn surface of the seat (not a helper box nor a hidden part). */
function firstHit(seat: THREE.Object3D, origin: THREE.Vector3, direction: THREE.Vector3, far: number) {
  ray.set(origin, direction)
  ray.far = far
  for (const h of ray.intersectObject(seat, true)) {
    const mesh = h.object as THREE.Mesh
    if (!mesh.isMesh || !shown(mesh)) continue
    const material = mesh.material as THREE.Material | THREE.Material[]
    const m = Array.isArray(material) ? material[h.face?.materialIndex ?? 0] : material
    if (m && (m.visible === false || (m.transparent && m.opacity < 0.1))) continue
    return h
  }
  return null
}

function shown(o: THREE.Object3D | null): boolean {
  for (; o; o = o.parent) if (!o.visible) return false
  return true
}

/**
 * Measures a seat for a spot: `floor` is the spot on the floor (world), `yaw` the way the agent
 * faces there (world: forward is (sin yaw, 0, cos yaw)). Null while the model has nothing to hit
 * (still loading): measure again later.
 */
export function measureSeat(seat: THREE.Object3D, floor: THREE.Vector3, yaw: number): SeatFit | null {
  seat.updateWorldMatrix(true, true)
  const fx = Math.sin(yaw)
  const fz = Math.cos(yaw)
  const profile = new Float32Array(SAMPLES).fill(Number.NaN)
  let hits = 0
  for (let i = 0; i < SAMPLES; i++) {
    const a = alongAt(i)
    from.set(floor.x + fx * a, floor.y + DROP_FROM, floor.z + fz * a)
    const h = firstHit(seat, from, DOWN, DROP_FROM + 0.1)
    if (!h) continue
    profile[i] = h.point.y - floor.y
    hits++
  }
  if (!hits) return null

  // the cushion at the spot, or nearest it (a spot can stand just past the cushion's front edge)
  const top = cushionClosest(profile, 0)
  if (!Number.isFinite(top)) return { profile, back: null }

  // the backrest: thrown back from in front of the seat, at heights over the cushion
  dir.set(-fx, 0, -fz)
  const face: { along: number; height: number }[] = []
  for (const over of BACK_AT) {
    const height = top + over
    from.set(floor.x + fx * REACH, floor.y + height, floor.z + fz * REACH)
    const h = firstHit(seat, from, dir, 2 * REACH)
    if (!h) continue
    const along = REACH - h.distance
    // something in front of the spot (an armrest's end, a table built in) is no backrest
    if (along > 0.05) continue
    face.push({ along, height })
  }
  if (!face.length) return { profile, back: null }
  // the slope between the two highest probes (the lowest can catch the cushion's curve)
  const hi = face[face.length - 1]!
  const lo = face.length > 1 ? face[face.length - 2]! : null
  const tilt = lo ? THREE.MathUtils.clamp(Math.atan2(lo.along - hi.along, hi.height - lo.height), 0, MAX_TILT) : 0
  return { profile, back: { along: hi.along, height: hi.height, tilt } }
}

/** The highest cushion height measured between `a` and `b` metres along (NaN if none). */
export function cushionNear(profile: Float32Array, a: number, b: number): number {
  let best = Number.NaN
  for (let i = 0; i < profile.length; i++) {
    const at = alongAt(i)
    const y = profile[i]!
    if (at < a - 1e-6 || at > b + 1e-6 || !(y <= CUSHION_MAX)) continue
    if (!(y <= best)) best = y
  }
  return best
}

/** The cushion's height nearest `along` (NaN if none). */
function cushionClosest(profile: Float32Array, along: number): number {
  let best = Number.NaN
  let gap = Number.POSITIVE_INFINITY
  for (let i = 0; i < profile.length; i++) {
    const y = profile[i]!
    const d = Math.abs(alongAt(i) - along)
    if (y <= CUSHION_MAX && d < gap - 1e-6) {
      best = y
      gap = d
    }
  }
  return best
}

/** A cushion running this far in front of the hip (m) is a sofa's or a chaise's (0.4 m and more):
    the legs (a toy's, short) lie along it. An office chair's or an armchair's ends about 0.3 m in
    front, and the legs bend over its edge. */
const DEEP = 0.38

/** Where an agent sits on a measured seat: its hip joint, in metres along from the spot and over
    the floor, how far its torso leans back, and whether the cushion goes on under its feet (a
    deep sofa, a chaise), where the legs lie along it rather than bend over its edge. */
export type Sitting = { along: number; hip: number; tilt: number; legsOn: boolean }

/**
 * Fits a body to a seat. `thigh` is the thighs' radius (the hip joint stands that high over the
 * cushion), `back` the distance from the torso's middle to its back, `lap` how far the thighs
 * reach forward from the hip (all in metres, at the agent's size). With a backrest the hip sits
 * where the back just meets it, on the cushion there; the two depend on each other (a sloped back
 * meets a higher hip further back), so it settles in a few rounds.
 */
export function fitBody(fit: SeatFit, thigh: number, back: number, lap: number, fallback: number): Sitting {
  const cushion = (along: number) => {
    const y = cushionNear(fit.profile, along, along + lap)
    return Number.isFinite(y) ? y : fallback
  }
  const feet = (along: number) => Number.isFinite(cushionNear(fit.profile, along + DEEP, along + DEEP + 0.03))
  if (!fit.back) return { along: 0, hip: cushion(-0.05) + thigh, tilt: 0, legsOn: feet(0) }
  const { tilt } = fit.back
  const slope = Math.tan(tilt)
  // the backrest's face at a height (a straight line through the measured one)
  const faceAt = (height: number) => fit.back!.along + (fit.back!.height - height) * slope
  let hip = cushion(0) + thigh
  let along = 0
  for (let round = 0; round < 4; round++) {
    // the torso's axis parallel to the backrest, `back` in front of it
    along = faceAt(hip) + back / Math.cos(tilt)
    hip = cushion(along) + thigh
  }
  return { along, hip, tilt, legsOn: feet(along) }
}
