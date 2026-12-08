import { emitter } from '@pascal-app/core'
import { framedLookAt } from '@pascal-app/viewer/ui'
import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'

/** Where the camera rests: looking from `position` at `target`. */
export type CameraView = { position: THREE.Vector3; target: THREE.Vector3 }

/** Orbit controls that open on the whole office, follow an agent while one is picked (the camera
    keeps its angle and distance, the target rides along), come back out when it is let go, and
    frame what Pascal's viewer asks to frame (a room, a floor) with Pascal's own framing. */
/** What the camera follows: where the agent is, and which way it faces once settled (null while it walks). */
export type Followed = { position: THREE.Vector3; facing: number | null }

export function CameraRig({ home, follow }: { home: CameraView; follow: (() => Followed | null) | null }) {
  const controls = useRef<OrbitControlsImpl>(null)
  const camera = useThree((s) => s.camera)
  const invalidate = useThree((s) => s.invalidate)
  const flying = useRef(0)
  const wantPos = useMemo(() => new THREE.Vector3(), [])
  const wantTgt = useMemo(() => new THREE.Vector3(), [])
  const before = useRef<CameraView | null>(null)
  const followRef = useRef(follow)
  followRef.current = follow

  /** Seconds left of the approach to a newly picked agent; then the camera rides along. */
  const approach = useRef(0)
  useEffect(() => {
    const c = controls.current
    if (!c) return
    if (follow) {
      if (!before.current) before.current = { position: camera.position.clone(), target: c.target.clone() }
      approach.current = 4
    } else if (before.current) {
      wantPos.copy(before.current.position)
      wantTgt.copy(before.current.target)
      before.current = null
      flying.current = 1.4
    }
    invalidate()
  }, [follow, camera, wantPos, wantTgt, invalidate])

  useEffect(() => {
    const onFrame = (event: Parameters<typeof framedLookAt>[0]) => {
      const c = controls.current
      if (!c) return
      const fov = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? (camera as THREE.PerspectiveCamera).fov : undefined
      const pose = framedLookAt(event, { position: camera.position.toArray(), target: c.target.toArray() }, fov)
      if (!pose) return
      wantPos.set(...pose.position)
      wantTgt.set(...pose.target)
      flying.current = 1.4
      invalidate()
    }
    emitter.on('camera-controls:frame', onFrame)
    return () => emitter.off('camera-controls:frame', onFrame)
  }, [camera, wantPos, wantTgt, invalidate])

  useEffect(() => {
    camera.position.copy(home.position)
    controls.current?.target.copy(home.target)
    invalidate()
  }, [camera, home, invalidate])

  const last = useMemo(() => new THREE.Vector3(), [])
  const dir = useMemo(() => new THREE.Vector3(), [])
  useFrame((_, delta) => {
    const c = controls.current
    if (!c) return
    const dt = Math.min(delta, 1 / 30)
    const followed = followRef.current?.()
    if (followed) {
      const at = followed.position
      at.y += 0.6
      if (approach.current > 0) {
        // close in over the agent's shoulder when it is settled (its screen in view), else from
        // the side the camera is already on; a little from above either way
        const step = Math.min(delta, 0.25)
        approach.current -= step
        if (followed.facing !== null) dir.set(-Math.sin(followed.facing), 0, -Math.cos(followed.facing))
        else dir.copy(camera.position).sub(c.target).setY(0).normalize()
        dir.y = 0.95
        dir.normalize()
        const k = 1 - Math.exp(-step * 4)
        c.target.lerp(at, k)
        camera.position.lerp(wantPos.copy(at).addScaledVector(dir, 6.5), k)
        c.update()
        // arrived: from now on the camera rides along
        if (c.target.distanceTo(at) < 0.08 && camera.position.distanceTo(wantPos) < 0.15) approach.current = 0
      } else {
        // ride along: camera and target move as the agent moves
        camera.position.add(dir.copy(at).sub(last))
        c.target.add(dir)
        c.update()
      }
      last.copy(at)
      return
    }
    if (flying.current <= 0) return
    flying.current -= dt
    const k = 1 - Math.exp(-dt * 3.5)
    camera.position.lerp(wantPos, k)
    c.target.lerp(wantTgt, k)
    c.update()
    invalidate()
  })

  return <OrbitControls ref={controls} makeDefault maxPolarAngle={Math.PI / 2.05} minDistance={1.5} maxDistance={80} onStart={() => (flying.current = 0)} />
}
