import { emitter } from '@pascal-app/core'
import { framedLookAt } from '@pascal-app/viewer/ui'
import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { HomeDevice } from './entities'

/** Where the camera rests: looking from `position` at `target`. */
export type CameraView = { position: THREE.Vector3; target: THREE.Vector3 }

/** Live camera state kept outside `<Viewer>` so a lighting-mode remount resumes at the same view. */
export type CameraSnapshot = { position: THREE.Vector3; target: THREE.Vector3; before: CameraView | null }

/** A device's view tilts within this (radians from straight down): near enough to the current one,
    never looking straight down on it nor flat along the floor. */
const DEVICE_TILT = [0.55, 1.2] as const
/** A framed room's view tilts within this. */
const FRAME_TILT = [0.35, 1.25] as const
/** At most this much (radians) a wall device turns the view towards its face. */
const WALL_TURN = 0.5
/** A device's view is never nearer than this (metres). */
const MIN_CLOSE = 1.6
/** Bounded real-time flight duration (ms): snappy on nearby moves, capped on long jumps across the home. */
const FLIGHT_MIN_MS = 650
const FLIGHT_MAX_MS = 850
/** Per-second damping rate for mouse orbit/pan: ~0.5 s to 95% settled (natural short glide, frame-rate independent). */
const DAMPING_RATE = 6

type Flight = {
  startPos: THREE.Vector3
  startTgt: THREE.Vector3
  endPos: THREE.Vector3
  endTgt: THREE.Vector3
  startMs: number
  durationMs: number
}

/** A view as heading (radians round the vertical, as `atan2(dx, dz)`), tilt from straight down, and distance. */
function viewFrom({ position, target }: CameraView): { heading: number; tilt: number; distance: number } {
  const d = position.clone().sub(target)
  const distance = Math.max(d.length(), 1e-6)
  return {
    heading: Math.hypot(d.x, d.z) > 1e-6 ? Math.atan2(d.x, d.z) : Math.PI / 4,
    tilt: Math.acos(THREE.MathUtils.clamp(d.y / distance, -1, 1)),
    distance,
  }
}

/** `heading` turned towards `goal` by at most `most` radians, the short way round. */
function turnToward(heading: number, goal: number, most: number): number {
  const diff = Math.atan2(Math.sin(goal - heading), Math.cos(goal - heading))
  return heading + THREE.MathUtils.clamp(diff, -most, most)
}

/** Sets `out` to the eye `distance` from `target` at `heading` and `tilt`. */
function placeAround(out: THREE.Vector3, target: THREE.Vector3, heading: number, tilt: number, distance: number) {
  const flat = Math.sin(tilt) * distance
  out.set(target.x + Math.sin(heading) * flat, target.y + Math.cos(tilt) * distance, target.z + Math.cos(heading) * flat)
}

/** Orbit controls that fly closer to the chosen device (from the side the camera already looks, at
    nearly the same tilt) and back out again,
    close in on a group of pins until they separate, or frame what Pascal's viewer asks to frame (a
    room, a floor, the building, from the explore panel) with Pascal's own framing. Shared by the lab
    and the project viewer. */
export function CameraRig({ device, group, home, snapshot }: {
  device: HomeDevice | null
  group: THREE.Vector3[] | null
  home: CameraView
  snapshot?: MutableRefObject<CameraSnapshot | null>
}) {
  const controls = useRef<OrbitControlsImpl>(null)
  const camera = useThree((s) => s.camera)
  const invalidate = useThree((s) => s.invalidate)
  const flight = useRef<Flight | null>(null)
  const wantPos = useMemo(() => new THREE.Vector3(), [])
  const wantTgt = useMemo(() => new THREE.Vector3(), [])
  /** Where the camera was before it went to a device (a room, say): where Back brings it. */
  const before = useRef<CameraView | null>(null)
  /** True while this mount is restoring a snapshot from the previous `<Viewer>` instance. */
  const restored = useRef(Boolean(snapshot?.current))
  /** Becomes true once this mount has moved off its restored snapshot (user drag, device, frame). */
  const movedSinceMount = useRef(false)
  const initialMount = useRef({ device, group, home })
  /** Records the current view into the caller's snapshot ref so a `<Viewer>` remount keeps it. */
  const recordSnapshot = () => {
    const c = controls.current
    if (!snapshot || !c) return
    const f = flight.current
    const pos = f ? f.endPos : camera.position
    const tgt = f ? f.endTgt : c.target
    snapshot.current = {
      position: pos.clone(),
      target: tgt.clone(),
      before: before.current
        ? { position: before.current.position.clone(), target: before.current.target.clone() }
        : null,
    }
  }
  /** The view now, or, mid-flight, the one it is flying to: a new move starts from there. */
  const currentView = (c: OrbitControlsImpl | null): CameraView => {
    const f = flight.current
    if (f) return { position: f.endPos.clone(), target: f.endTgt.clone() }
    if (!c) return { position: wantPos.clone(), target: wantTgt.clone() }
    return { position: camera.position.clone(), target: c.target.clone() }
  }
  /** Starts a wall-clock eased flight to `wantPos` / `wantTgt` from the camera's actual current pose. */
  const startFlight = () => {
    const c = controls.current
    const fromPos = camera.position.clone()
    const fromTgt = (c ? c.target : wantTgt).clone()
    if (c) {
      // Flush any leftover orbit/pan inertia without shifting the starting pose.
      const damped = c.enableDamping
      c.enableDamping = false
      c.update()
      c.enableDamping = damped
      camera.position.copy(fromPos)
      c.target.copy(fromTgt)
      c.update()
    }
    const move = Math.max(fromPos.distanceTo(wantPos), fromTgt.distanceTo(wantTgt))
    if (move < 1e-3) {
      camera.position.copy(wantPos)
      if (c) {
        c.target.copy(wantTgt)
        c.update()
      }
      flight.current = null
    } else {
      flight.current = {
        startPos: fromPos,
        startTgt: fromTgt,
        endPos: wantPos.clone(),
        endTgt: wantTgt.clone(),
        startMs: performance.now(),
        durationMs: THREE.MathUtils.clamp(550 + move * 18, FLIGHT_MIN_MS, FLIGHT_MAX_MS),
      }
    }
    recordSnapshot()
    invalidate()
  }

  // Place the camera synchronously on mount (and again if ViewerCamera swaps in its makeDefault
  // camera right after Canvas init): restore the snapshot when switching lighting mode, else `home`.
  useLayoutEffect(() => {
    const c = controls.current
    const saved = snapshot?.current
    if (saved && !movedSinceMount.current) {
      camera.position.copy(saved.position)
      wantPos.copy(saved.position)
      wantTgt.copy(saved.target)
      before.current = saved.before
        ? { position: saved.before.position.clone(), target: saved.before.target.clone() }
        : null
      flight.current = null
      if (c) {
        c.target.copy(saved.target)
        c.update()
      }
      invalidate()
    } else if (!restored.current) {
      camera.position.copy(home.position)
      wantPos.copy(home.position)
      wantTgt.copy(home.target)
      if (c) {
        c.target.copy(home.target)
        c.update()
      }
      recordSnapshot()
      invalidate()
    }
    return () => {
      if (movedSinceMount.current || !snapshot?.current) recordSnapshot()
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: sync camera on mount/swap and home change
  }, [camera, home, invalidate])

  useEffect(() => {
    // When remounting from a snapshot, keep the restored view instead of flying back to home/device.
    if (restored.current && device === initialMount.current.device && home === initialMount.current.home) return
    movedSinceMount.current = true
    if (device) {
      // from one device to the next keeps the view from before the first; mid-flight, where it was going
      const c = controls.current
      if (!before.current && c) {
        const f = flight.current
        before.current = {
          position: (f ? f.endPos : camera.position).clone(),
          target: (f ? f.endTgt : c.target).clone(),
        }
      }
      const [x, y, z] = device.anchor.position
      const mount = device.anchor.mount
      // closer to it from where the camera already looks: the same side and tilt, eased a little.
      // Never further out than it is, nearer for wall devices, further back for ceiling fittings
      const reach = mount === 'ceiling' ? 4.2 : mount === 'wall' ? 3 : 3.4
      wantTgt.set(x, mount === 'ceiling' ? y - 0.9 : y - 0.2, z)
      const from = currentView(controls.current)
      const view = viewFrom(from)
      // a wall device turns the view at most a little towards its face, so it isn't seen from behind
      // (`rotationY` 0 faces +x, as the anchor's own frame)
      const front = mount === 'wall' ? Math.atan2(Math.cos(device.anchor.rotationY), -Math.sin(device.anchor.rotationY)) : null
      const heading = front === null ? view.heading : turnToward(view.heading, front, WALL_TURN)
      const tilt = THREE.MathUtils.clamp(view.tilt, DEVICE_TILT[0], DEVICE_TILT[1])
      const dist = THREE.MathUtils.clamp(Math.min(view.distance, reach), MIN_CLOSE, reach)
      placeAround(wantPos, wantTgt, heading, tilt, dist)
    } else if (before.current) {
      // back from a device: to the view it was opened from, not the whole home
      wantPos.copy(before.current.position)
      wantTgt.copy(before.current.target)
      before.current = null
    } else {
      wantPos.copy(home.position)
      wantTgt.copy(home.target)
    }
    startFlight()
    // biome-ignore lint/correctness/useExhaustiveDependencies: startFlight reads refs and current camera pose
  }, [device, home, camera, wantPos, wantTgt, invalidate])

  useEffect(() => {
    if (restored.current && group === initialMount.current.group) return
    const c = controls.current
    if (!group?.length || !c) return
    movedSinceMount.current = true
    // keep looking from the same side, just closer: near enough that pins a few
    // centimetres apart sit a pin's width apart on screen
    const centre = group.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(group.length)
    const spread = Math.max(...group.map((p) => p.distanceTo(centre)))
    const dir = camera.position.clone().sub(c.target).normalize()
    wantTgt.copy(centre)
    wantPos.copy(centre).addScaledVector(dir, THREE.MathUtils.clamp(spread * 5 + 1.2, 1.4, 9))
    startFlight()
    // biome-ignore lint/correctness/useExhaustiveDependencies: startFlight reads refs and current camera pose
  }, [group, camera, wantPos, wantTgt, invalidate])

  // Pascal's framing requests (`frameViewerNode`): this rig owns the camera, so it flies there itself
  useEffect(() => {
    const onFrame = (event: Parameters<typeof framedLookAt>[0]) => {
      const c = controls.current
      if (!c) return
      movedSinceMount.current = true
      const fov = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera).fov : undefined
      const from = currentView(c)
      const pose = framedLookAt(event, { position: from.position.toArray(), target: from.target.toArray() }, fov)
      if (!pose) return
      wantTgt.set(...pose.target)
      if (event.pose) {
        // an exact view asked for (a saved one): exactly there
        wantPos.set(...pose.position)
      } else {
        // Pascal's framing keeps the heading but sets a 45° tilt; here the tilt stays too (eased
        // into a range that still shows the room), only the distance is Pascal's, to fit it
        const view = viewFrom(from)
        const distance = wantPos.set(...pose.position).distanceTo(wantTgt)
        placeAround(wantPos, wantTgt, view.heading, THREE.MathUtils.clamp(view.tilt, FRAME_TILT[0], FRAME_TILT[1]), distance)
      }
      // framed while a device is open (another room picked): leaving the device stays on this
      if (before.current) before.current = { position: wantPos.clone(), target: wantTgt.clone() }
      startFlight()
    }
    emitter.on('camera-controls:frame', onFrame)
    return () => emitter.off('camera-controls:frame', onFrame)
    // biome-ignore lint/correctness/useExhaustiveDependencies: startFlight reads refs and current camera pose
  }, [camera, wantPos, wantTgt, invalidate])

  // three-stdlib's OrbitControls applies `dampingFactor` per frame rather than per second: scaling
  // it by frame delta right before drei's priority -1 `controls.update()` gives a consistent ~0.5 s
  // natural glide after release at both 60 fps and 20 fps (neither sluggish nor stiff).
  useFrame((_, delta) => {
    const c = controls.current
    if (!c || flight.current) return
    c.dampingFactor = 1 - Math.exp(-Math.min(delta, 0.1) * DAMPING_RATE)
  }, -2)

  useFrame(() => {
    const f = flight.current
    const c = controls.current
    if (!f || !c) return
    // Progress by wall-clock time so slow GPU frames never stretch a flight past ~0.85 s.
    // Smoothstep over t^0.8 gives a gentle start (no abrupt snap) and a longer soft landing.
    const t = Math.min(1, (performance.now() - f.startMs) / f.durationMs)
    const u = t ** 0.8
    const eased = u * u * (3 - 2 * u)
    camera.position.lerpVectors(f.startPos, f.endPos, eased)
    c.target.lerpVectors(f.startTgt, f.endTgt, eased)
    c.update()
    if (t >= 1) {
      flight.current = null
    } else {
      invalidate()
    }
    recordSnapshot()
  })

  return (
    <OrbitControls
      ref={controls}
      makeDefault
      dampingFactor={0.1}
      rotateSpeed={1}
      zoomSpeed={1.15}
      panSpeed={1}
      maxPolarAngle={Math.PI / 2.05}
      minDistance={1}
      maxDistance={80}
      onStart={() => {
        flight.current = null
        movedSinceMount.current = true
      }}
      onChange={() => {
        if (movedSinceMount.current) recordSnapshot()
      }}
    />
  )
}
