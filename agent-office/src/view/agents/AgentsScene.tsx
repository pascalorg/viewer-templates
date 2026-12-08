import { type AnyNodeId, closeDoorOpenState, getDisplayedDoorValue, isOperationDoorType, openDoorOpenState, sceneRegistry, useScene } from '@pascal-app/core'
import { type ThreeEvent, useFrame, useThree } from '@react-three/fiber'
import { type MutableRefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import type { Choreographer } from '../../agents/choreo'
import { feed, useFeed } from '../../agents/feed'
import type { Flash } from '../../agents/state'
import type { Office, Spot } from '../../office/office'
import type { ShapeBox } from '../../office/recipe'
import { floorShown } from '../floors'
import { fitBody, measureSeat, type SeatFit } from './seatFit'
import { outfitOf, personOf, STATUS, vendorColor } from './look'
import { isNight, logoOf, useView } from './ui'
import type { World } from './world'

/* The agents in 3D: a small figure per worker that walks the office's routes, sits on real chairs
   and types at desks, a ring under it for its status, its desk's monitors lit with its last tool
   calls, and an arc for every delegation. The clock and the choreography advance here, once per
   frame, and the viewer is asked for every frame while anyone is here (it draws on demand). */

/** The interface's elements the frame loop places: each agent's label, each room's folded chip,
    each waiting agent's off-screen pointer, the layer they sit in, and a way to fly to a room. */
export type LabelRefs = MutableRefObject<{
  labels: Record<string, HTMLElement | null>
  clusters: Record<string, HTMLElement | null>
  edges: Record<string, HTMLElement | null>
  layer: HTMLElement | null
  zoomTo?: (roomId: string) => void
}>
export const labelRefs = () => ({ labels: {}, clusters: {}, edges: {}, layer: null })

export function AgentsScene({ office, world, choreo, refs }: { office: Office; world: World; choreo: Choreographer; refs: LabelRefs }) {
  const [ids, setIds] = useState<string[]>([])
  const lastDecide = useRef(0)
  const invalidate = useThree((s) => s.invalidate)
  const epoch = useRef(feed.epoch)
  // the viewer draws on demand: ask for the first frame, and every frame after asks for the next
  useEffect(() => invalidate(), [invalidate])

  useFrame((_, delta) => {
    // the clock keeps real time even when frames come slowly (a background tab); walking steps stay small
    feed.tick(Math.min(delta, 5) * 1000)
    const dt = Math.min(delta, 0.1)
    const { speed, playing, mode } = useFeed.getState()
    const live = mode === 'live'
    if (epoch.current !== feed.epoch) {
      // a seek or a new source: everyone is placed afresh
      epoch.current = feed.epoch
      choreo.reset()
      choreo.update(feed.state, feed.state.now)
      choreo.settle()
    }
    const t = performance.now()
    if (t - lastDecide.current > 150) {
      lastDecide.current = t
      choreo.update(feed.state, feed.state.now)
      const next = [...choreo.walkers.keys()]
      if (next.length !== ids.length || next.some((id, i) => id !== ids[i])) setIds(next)
    }
    // walking keeps to a believable pace however fast the clock runs; doors keep real time
    choreo.step(live || playing ? dt : 0, live ? 1 : Math.min(speed, 6))
    // night falls after a long quiet (or when the visitor asks for it), and dusk eases in and out
    const { daylight, night } = useView.getState()
    const dark = isNight(daylight, feed.state.now, feed.state.lastEventAt)
    if (dark !== night) useView.setState({ night: dark })
    dusk.level = THREE.MathUtils.damp(dusk.level, dark ? 1 : 0, 1.4, dt)
    if (Math.abs(dusk.level - (dark ? 1 : 0)) < 0.002) dusk.level = dark ? 1 : 0
    invalidate()
  })

  return (
    <>
      {ids.map((id) => <Avatar key={id} id={id} choreo={choreo} world={world} />)}
      <Screens office={office} choreo={choreo} world={world} />
      <Arcs choreo={choreo} world={world} />
      <Doors choreo={choreo} />
      <Glows office={office} world={world} />
      <DeskLamps office={office} choreo={choreo} world={world} />
      <LabelTracker office={office} choreo={choreo} world={world} refs={refs} />
    </>
  )
}

/* ---------------- night ---------------- */

/** How dark the office is, from 0 (day) to 1 (night), eased: what glows reads it every frame. */
const dusk = { level: 0 }

const glowBox = new THREE.BoxGeometry(1, 1, 1)
const glowMat = new THREE.MeshBasicMaterial({ toneMapped: false })

/** The furniture's own lights after dark: server racks' LED strips blinking each on its own beat,
    status LEDs pulsing, glowing accents steady. Drawn over the model's own pieces, a hair larger,
    one instanced mesh per floor, and only at night. */
function Glows({ office, world }: { office: Office; world: World }) {
  const floors = useMemo(() => {
    const by = new Map<string, { matrices: THREE.Matrix4[]; colors: THREE.Color[]; blink: number[]; phase: number[] }>()
    for (const f of office.furniture) {
      if (!f.lights.length) continue
      const place = new THREE.Matrix4().compose(
        world.point(f.levelId, [f.place.position[0], f.place.position[2]], f.place.position[1]),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, world.yaw(f.levelId, f.place.yaw), 0)),
        new THREE.Vector3(1, 1, 1))
      const floor = by.get(f.levelId) ?? { matrices: [], colors: [], blink: [], phase: [] }
      by.set(f.levelId, floor)
      f.lights.forEach((l, i) => {
        const size = new THREE.Vector3(...l.size).multiplyScalar(1.04).addScalar(0.004)
        const shape = new THREE.Matrix4().compose(new THREE.Vector3(...l.center),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(l.rotation[0], l.rotation[1], l.rotation[2], 'XYZ')), size)
        floor.matrices.push(place.clone().multiply(shape))
        floor.colors.push(new THREE.Color(l.color ?? '#38bdf8'))
        const text = `${l.slot ?? ''} ${l.slotLabel ?? ''}`
        // a rack's strips flicker fast, a status LED pulses slowly, a glow stays on
        floor.blink.push(f.kind === 'server' ? 2 : /led/i.test(text) ? 1 : 0)
        floor.phase.push(((f.id.charCodeAt(f.id.length - 1) || 1) * 1.3 + i * 2.1) % (Math.PI * 2))
      })
    }
    return [...by.entries()]
  }, [office, world])
  return <>{floors.map(([levelId, floor]) => <GlowFloor key={levelId} levelId={levelId} {...floor} />)}</>
}

function GlowFloor({ levelId, matrices, colors, blink, phase }: { levelId: string; matrices: THREE.Matrix4[]; colors: THREE.Color[]; blink: number[]; phase: number[] }) {
  const mesh = useRef<THREE.InstancedMesh>(null)
  const c = useMemo(() => new THREE.Color(), [])
  useLayoutEffect(() => {
    const m = mesh.current
    if (!m) return
    matrices.forEach((x, i) => {
      m.setMatrixAt(i, x)
      m.setColorAt(i, c.setRGB(0, 0, 0))
    })
    m.instanceMatrix.needsUpdate = true
  }, [matrices, c])
  useFrame(({ clock }) => {
    const m = mesh.current
    if (!m) return
    const k = dusk.level
    m.visible = k > 0.02 && floorShown(levelId)
    if (!m.visible) return
    const t = clock.elapsedTime
    for (let i = 0; i < colors.length; i++) {
      const p = phase[i]!
      const on = blink[i] === 2
        // a rack: mostly on, with quick irregular flickers
        ? (Math.sin(t * 7.3 + p) + Math.sin(t * 2.9 + p * 1.7) > -1.2 ? 1 : 0.12)
        : blink[i] === 1 ? 0.55 + 0.45 * Math.sin(t * 2.2 + p) : 1
      m.setColorAt(i, c.copy(colors[i]!).multiplyScalar(k * on * 1.5))
    }
    if (m.instanceColor) m.instanceColor.needsUpdate = true
  })
  return <instancedMesh args={[glowBox, glowMat, matrices.length]} frustumCulled={false} ref={mesh} />
}

/** At night, a warm desk lamp over each agent still at work (the first few: lights cost every
    pixel). Always mounted, off by day, so the number of lights never changes and nothing recompiles. */
const LAMPS = 4
function DeskLamps({ office, choreo, world }: { office: Office; choreo: Choreographer; world: World }) {
  const lights = useRef<(THREE.PointLight | null)[]>([])
  const v = useMemo(() => new THREE.Vector3(), [])
  const desks = useMemo(() => new Map(office.furniture.map((f) => [f.id, f])), [office])
  useFrame(() => {
    const k = dusk.level
    let n = 0
    if (k > 0.02) {
      for (const w of choreo.walkers.values()) {
        if (n >= LAMPS) break
        const desk = w.spot?.facesItemId ? desks.get(w.spot.facesItemId) : undefined
        if (!desk || w.pose !== 'sit' || feed.state.workers.get(w.id)?.status !== 'working' || !floorShown(w.levelId)) continue
        // over the desk, toward the agent
        const x = desk.place.position[0] * 0.7 + w.position[0] * 0.3
        const z = desk.place.position[2] * 0.7 + w.position[1] * 0.3
        const light = lights.current[n++]
        if (!light) continue
        light.position.copy(world.point(w.levelId, [x, z], 1.5, v))
        light.intensity = k * 2.6
      }
    }
    for (let i = n; i < LAMPS; i++) if (lights.current[i]) lights.current[i]!.intensity = 0
  })
  return (
    <>
      {Array.from({ length: LAMPS }, (_, i) => (
        <pointLight color="#ffc983" decay={1.5} distance={3.4} intensity={0} key={i} ref={(el) => { lights.current[i] = el }} />
      ))}
    </>
  )
}


/* ---------------- doors ---------------- */

/** Swings the office's doors open and shut as the choreography asks, by Pascal's own door animation,
    for this visit only (nothing is saved). A door the project already has open is left as it is,
    and every door opened here is shut again when the agents go. */
function Doors({ choreo }: { choreo: Choreographer }) {
  const opened = useRef(new Set<string>())
  /** Doors this viewer swings: one it is still shutting reopens for the next agent. */
  const ours = useRef(new Set<string>())
  useFrame(() => {
    const want = choreo.openDoors
    for (const id of want) {
      if (opened.current.has(id)) continue
      if (!ours.current.has(id)) {
        if (openInProject(id)) continue
        ours.current.add(id)
      }
      openDoorOpenState(id as AnyNodeId, { persist: false })
      opened.current.add(id)
    }
    for (const id of opened.current) {
      if (want.has(id)) continue
      closeDoorOpenState(id as AnyNodeId, { persist: false })
      opened.current.delete(id)
    }
  })
  useEffect(() => () => {
    for (const id of opened.current) closeDoorOpenState(id as AnyNodeId, { persist: false })
    opened.current.clear()
  }, [])
  return null
}

/** Whether a door stands open in the project itself (not one opened here). */
function openInProject(id: string) {
  const node = useScene.getState().nodes[id as AnyNodeId]
  if (node?.type !== 'door') return true
  return isOperationDoorType(node.doorType)
    ? getDisplayedDoorValue(node.id, 'operationState', node.operationState) > 0.05
    : Math.abs(getDisplayedDoorValue(node.id, 'swingAngle', node.swingAngle)) > 0.05
}

/* ---------------- one agent ---------------- */

const geo = {
  // a leg is a thigh from the hip and a shin from the knee, so a seated agent bends at the knee
  thigh: new THREE.CapsuleGeometry(0.058, 0.08, 4, 8).translate(0, -0.07, 0),
  shin: new THREE.CapsuleGeometry(0.052, 0.07, 4, 8).translate(0, -0.055, 0),
  shoe: new THREE.SphereGeometry(0.06, 12, 8).scale(1, 0.62, 1.45).translate(0, -0.13, 0.03),
  // an arm is a sleeve and a hand
  sleeve: new THREE.CapsuleGeometry(0.039, 0.12, 4, 8).translate(0, -0.075, 0),
  hand: new THREE.SphereGeometry(0.035, 10, 8).scale(0.95, 1.08, 0.85).translate(0, -0.192, 0.006),
  body: new THREE.CapsuleGeometry(0.135, 0.15, 6, 12),
  neck: new THREE.CylinderGeometry(0.048, 0.058, 0.08, 12),
  head: new THREE.SphereGeometry(0.19, 20, 14),
  hair: new THREE.SphereGeometry(0.2, 20, 14, 0, Math.PI * 2, 0, Math.PI * 0.55),
  bun: new THREE.SphereGeometry(0.09, 12, 10),
  hairRoll: new THREE.CapsuleGeometry(0.062, 0.14, 6, 10),
  hairTuft: new THREE.SphereGeometry(0.075, 12, 8).scale(1.35, 0.65, 0.85),
  hairTie: new THREE.TorusGeometry(0.052, 0.011, 6, 14).rotateX(Math.PI / 2),
  // a face: oval eyes flush with the head, ears, cheeks, and glasses for some
  eye: new THREE.SphereGeometry(0.021, 10, 8).scale(0.88, 1.15, 0.42),
  ear: new THREE.SphereGeometry(0.034, 10, 8).scale(0.55, 1, 0.85),
  blush: new THREE.SphereGeometry(0.025, 10, 6).scale(1.25, 0.7, 0.22),
  lens: new THREE.TorusGeometry(0.036, 0.005, 6, 16),
  bridge: new THREE.CapsuleGeometry(0.004, 0.044, 4, 6).rotateZ(Math.PI / 2),
  // what a vendor's agents wear
  collar: new THREE.TorusGeometry(0.082, 0.022, 8, 18).rotateX(Math.PI / 2),
  cuff: new THREE.TorusGeometry(0.04, 0.009, 6, 14).rotateX(Math.PI / 2),
  headband: new THREE.TorusGeometry(0.212, 0.01, 6, 20, Math.PI),
  earcup: new THREE.CylinderGeometry(0.044, 0.044, 0.024, 12).rotateZ(Math.PI / 2),
  earcap: new THREE.CylinderGeometry(0.026, 0.026, 0.028, 12).rotateZ(Math.PI / 2),
  pip: new THREE.SphereGeometry(0.011, 8, 6),
  ring: new THREE.RingGeometry(0.24, 0.3, 32).rotateX(-Math.PI / 2),
  hit: new THREE.CylinderGeometry(0.3, 0.3, 1.1, 8).translate(0, 0.55, 0),
}
/** Materials shared by colour and finish: matte cloth, satin skin, soft-gloss hair and shoes. */
const mats = new Map<string, THREE.MeshStandardMaterial>()
const mat = (color: string, roughness = 0.7) => {
  const key = `${color}:${roughness}`
  let m = mats.get(key)
  if (!m) mats.set(key, (m = new THREE.MeshStandardMaterial({ color, roughness })))
  return m
}
const CLOTH = 0.86
const SKIN = 0.56
const HAIR = 0.44
const eyeMat = new THREE.MeshStandardMaterial({ color: '#141519', roughness: 0.14, metalness: 0.1 })
const frameMat = new THREE.MeshStandardMaterial({ color: '#27272a', roughness: 0.35, metalness: 0.55 })
const GOOGLE_DOTS = ['#4285f4', '#ea4335', '#fbbc05', '#34a853']

/** A vendor's mark on a white pin, for the chest: drawn once per vendor, shared by everyone. */
const pins = new Map<string, THREE.MeshBasicMaterial | null>()
const pinGeo = new THREE.CircleGeometry(0.052, 24)
/** The same mark, larger, printed on the back: what the follow camera and the overview see. */
const backGeo = new THREE.CircleGeometry(0.085, 28)
function pinFor(vendor: string | undefined, redraw: () => void): THREE.MeshBasicMaterial | null {
  const key = vendor?.toLowerCase() ?? ''
  if (pins.has(key)) return pins.get(key)!
  const src = logoOf(key)
  if (!src) {
    pins.set(key, null)
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.beginPath()
  ctx.arc(64, 64, 64, 0, Math.PI * 2)
  ctx.fill()
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, toneMapped: false })
  const img = new Image()
  img.onload = () => {
    ctx.drawImage(img, 22, 22, 84, 84)
    texture.needsUpdate = true
    redraw()
  }
  img.src = src
  pins.set(key, material)
  return material
}
const hitMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, colorWrite: false })

/** The hip's height over the floor when standing, and the knee's below it. */
const HIP = 0.27
const KNEE = 0.135
/** A seat whose top could not be measured: Pascal's chairs and sofas are about this high. */
const SEAT = 0.46
/** The body's measures in its own units (scaled with the agent): the thighs' radius, the torso's
    middle to its back, and the thighs' reach forward from the hip. */
const THIGH_R = 0.06
const BACK = 0.139
const LAP = 0.135
/** A backrest leaning back more than this (radians) is lain on: straight legs, the head raised. */
const LOUNGE = 0.4

/** Each seat as measured from its own model, once it has loaded (`seatFit.ts`). */
const seatFits = new Map<string, SeatFit | null>()
const seatTried = new Map<string, number>()
function seatFitOf(spot: Spot, world: World, now: number): SeatFit | null {
  const known = seatFits.get(spot.id)
  if (known !== undefined) return known
  const seat = spot.itemId ? sceneRegistry.nodes.get(spot.itemId) : undefined
  // a model still loading has nothing to hit: try again now and then
  if (!seat || now - (seatTried.get(spot.id) ?? -1) < 0.5) return null
  seatTried.set(spot.id, now)
  const fit = measureSeat(seat, world.point(spot.levelId, spot.position, 0), world.yaw(spot.levelId, spot.yaw))
  if (fit) seatFits.set(spot.id, fit)
  return fit
}

function Avatar({ id, choreo, world }: { id: string; choreo: Choreographer; world: World }) {
  const root = useRef<THREE.Group>(null)
  const body = useRef<THREE.Group>(null)
  const legL = useRef<THREE.Group>(null)
  const legR = useRef<THREE.Group>(null)
  const shinL = useRef<THREE.Group>(null)
  const shinR = useRef<THREE.Group>(null)
  const armL = useRef<THREE.Group>(null)
  const armR = useRef<THREE.Group>(null)
  const head = useRef<THREE.Group>(null)
  const eyes = useRef<THREE.Group>(null)
  const ring = useRef<THREE.Mesh>(null)
  const worker = feed.state.workers.get(id)
  const person = useMemo(() => personOf(id), [id])
  const outfit = outfitOf(worker?.profile.vendor)
  const shirt = outfit.shirt
  const invalidate = useThree((st) => st.invalidate)
  const pin = useMemo(() => pinFor(worker?.profile.vendor, invalidate), [worker?.profile.vendor, invalidate])
  const ringMat = useMemo(() => new THREE.MeshBasicMaterial({ color: '#94a3b8', transparent: true, opacity: 0.85, depthWrite: false }), [])
  const v = useMemo(() => new THREE.Vector3(), [])
  const gl = useThree((s) => s.gl)
  // a helper is smaller (a slice of someone else's job), with a slightly bigger head
  const helper = !!worker?.parentId
  const scale = (helper ? 0.78 : 1) * person.height
  // each agent looks around and blinks on its own beat
  const phase = useMemo(() => ((id.charCodeAt(0) || 1) * 1.7 + id.length * 0.9) % (Math.PI * 2), [id])

  useEffect(() => () => ringMat.dispose(), [ringMat])

  useFrame(({ clock }, delta) => {
    const w = choreo.walkers.get(id)
    const g = root.current
    if (!g || !w) return
    const state = feed.state.workers.get(id)
    world.point(w.levelId, w.position, w.lift, v)
    const sitting = w.pose === 'sit'
    g.position.copy(v)
    g.rotation.y = world.yaw(w.levelId, w.yaw)
    const p = w.presence
    g.scale.setScalar(scale * (0.5 + 0.5 * p))
    g.visible = p > 0.02 && floorShown(w.levelId)
    const t = clock.elapsedTime
    const dt = Math.min(delta, 0.1)
    const damp = (from: number, to: number, k = 8) => THREE.MathUtils.damp(from, to, k, dt)
    const swing = w.pose === 'walk' ? Math.sin(w.stride * 7.5) * 0.7 : 0
    const status = state?.status
    const typing = sitting && status === 'working' && w.spot?.kind === 'work'
    const needs = status === 'waiting_human'
    const stuck = status === 'blocked'
    const resting = sitting && status === 'idle'

    // seated: on the cushion, the back against the backrest and leaning back with it (a lounger's)
    const size = g.scale.x
    const fit = sitting && w.spot ? seatFitOf(w.spot, world, t) : null
    const seat = fit ? fitBody(fit, THIGH_R * size, BACK * size, LAP * size, SEAT) : sitting ? { along: 0, hip: SEAT + THIGH_R * size, tilt: 0, legsOn: false } : null
    const recline = seat?.tilt ?? 0
    // lying back on a lounger, or on a cushion deep enough for the feet: legs out along it
    const lounging = recline > LOUNGE || !!seat?.legsOn
    if (body.current) {
      // leaning in to type, back when resting, slumped when stuck; never back through a backrest
      let lean = typing ? 0.09 : resting ? -0.14 : stuck ? 0.12 : needs ? -0.04 : w.pose === 'walk' ? 0.06 : 0
      if (fit?.back) lean = Math.max(lean, 0) - recline
      const r = (body.current.rotation.x = damp(body.current.rotation.x, lean))
      if (seat) {
        // the body turns about its feet: placed so the hip joint stays where the seat wants it
        body.current.position.y = seat.hip / size - HIP * Math.cos(r)
        body.current.position.z = seat.along / size - HIP * Math.sin(r)
      } else {
        body.current.position.y = w.pose === 'walk' ? Math.abs(Math.sin(w.stride * 7.5)) * 0.03
          : needs ? Math.abs(Math.sin(t * 3.5)) * 0.015
          : Math.sin(t * 1.6 + phase) * 0.006
        body.current.position.z = 0
      }
    }
    const tilt = body.current?.rotation.x ?? 0
    if (legL.current && legR.current && shinL.current && shinR.current) {
      // seated, the thighs lie along the cushion whatever the torso's lean
      legL.current.rotation.x = sitting ? -1.5 - tilt : swing
      legR.current.rotation.x = sitting ? -1.5 - tilt : -swing
      // seated, the legs stick out over the seat like a toy's (they are too short to reach its
      // edge), feet bobbing a little when idle; on a lounger or a deep cushion, stretched out along
      // it; walking, the trailing knee bends
      const dangle = sitting && !lounging && status !== 'working' ? Math.sin(t * 2.2 + phase) * 0.12 : 0
      const knee = lounging ? 0.04 : 0.28
      shinL.current.rotation.x = sitting ? knee + dangle : Math.max(0, -swing) * 0.9
      shinR.current.rotation.x = sitting ? knee - dangle : Math.max(0, swing) * 0.9
    }
    if (armL.current && armR.current) {
      let lx = -swing * 0.8
      let lz = 0.05
      let rx = swing * 0.8
      let rz = -0.05
      if (typing) {
        // hands in over the keyboard
        lx = -1.2 + Math.sin(t * 17) * 0.08
        lz = 0.22
        rx = -1.2 + Math.sin(t * 17 + 1.7) * 0.08
        rz = -0.22
      } else if (needs) {
        // a hand up, waving: it needs you
        lx = sitting ? -0.55 : -0.25
        lz = -0.12
        rx = -2.75
        rz = 0.32 + Math.sin(t * 7.5) * 0.24
      } else if (stuck) {
        lx = -0.85
        lz = -0.25
        rx = -0.85
        rz = 0.25
      } else if (resting) {
        // hands on the lap, not through the seat
        lx = -0.62
        lz = 0.14
        rx = -0.62
        rz = -0.14
      }
      armL.current.rotation.x = damp(armL.current.rotation.x, lx, 12)
      armL.current.rotation.z = damp(armL.current.rotation.z, lz, 12)
      armR.current.rotation.x = damp(armR.current.rotation.x, rx, 12)
      armR.current.rotation.z = damp(armR.current.rotation.z, rz, 12)
    }
    if (head.current) {
      // reading the screens, looking around for you, shaking its head, idly looking about
      // lying back, the head is raised to look ahead
      const hx = (typing ? 0.14 : stuck ? 0.26 : needs ? -0.1 : resting ? -0.04 : 0) + recline * 0.55
      const hy = typing ? Math.sin(t * 0.9 + phase) * 0.22
        : needs ? Math.sin(t * 2.2) * 0.2
        : stuck ? Math.sin(t * 3.2) * 0.18
        : resting ? Math.sin(t * 0.4 + phase) * 0.25 : 0
      const hz = needs ? Math.sin(t * 2.2) * 0.12 : w.pose === 'walk' ? -swing * 0.06 : 0
      head.current.rotation.x = damp(head.current.rotation.x, hx)
      head.current.rotation.y = damp(head.current.rotation.y, hy)
      head.current.rotation.z = damp(head.current.rotation.z, hz)
    }
    if (eyes.current) {
      // a blink now and then; half closed when resting, wide when it needs you
      const blink = (t + phase) % 4.2 > 4.07
      eyes.current.scale.y = damp(eyes.current.scale.y, blink ? 0.12 : resting ? 0.52 : needs ? 1.15 : 1, 22)
    }
    if (ring.current && state) {
      ringMat.color.set(STATUS[state.status].color)
      ringMat.opacity = needs ? 0.55 + 0.4 * Math.sin(t * 5) : state.status === 'idle' ? 0.45 : 0.85
      ring.current.visible = !sitting || state.status !== 'idle'
    }
  })

  const select = (e: ThreeEvent<MouseEvent>) => {
    if (e.delta > 6) return
    e.stopPropagation()
    useFeed.setState({ selected: id })
  }
  const hair = mat(person.hair, HAIR)
  const skin = mat(person.skin, SKIN)
  const arm = (side: -1 | 1) => (
    <>
      <mesh geometry={geo.sleeve} material={mat(outfit.sleeve, CLOTH)} />
      <mesh geometry={geo.hand} material={skin} />
      {(outfit.kind === 'knit' || outfit.kind === 'raglan') && (
        <mesh geometry={geo.cuff} material={mat(outfit.kind === 'knit' ? '#f5ebe0' : shirt, CLOTH)} position={[0, -0.15, 0]} key={side} />
      )}
    </>
  )

  return (
    <group ref={root} visible={false}>
      <mesh ref={ring} geometry={geo.ring} material={ringMat} position={[0, 0.012, 0]} renderOrder={2} />
      <group ref={body}>
        {([[legL, shinL, -0.075], [legR, shinR, 0.075]] as const).map(([leg, shin, x]) => (
          <group key={x} ref={leg} position={[x, HIP, 0]}>
            <mesh geometry={geo.thigh} material={mat(person.pants, CLOTH)} />
            <group ref={shin} position={[0, -KNEE, 0]}>
              <mesh geometry={geo.shin} material={mat(person.pants, CLOTH)} />
              <mesh geometry={geo.shoe} material={mat(outfit.shoe, 0.36)} />
            </group>
          </group>
        ))}
        <mesh geometry={geo.body} material={mat(shirt, CLOTH)} position={[0, 0.435, 0]} />
        <mesh geometry={geo.neck} material={skin} position={[0, 0.64, 0]} />
        {outfit.kind === 'knit' && <mesh geometry={geo.collar} material={mat('#f5ebe0', CLOTH)} position={[0, 0.625, 0]} />}
        {outfit.kind === 'raglan' && GOOGLE_DOTS.map((c, i) => (
          <mesh key={c} geometry={geo.pip} material={mat(c, CLOTH)} position={[(i - 1.5) * 0.024, 0.622, -0.072]} />
        ))}
        {pin && <mesh geometry={pinGeo} material={pin} position={[0.049, 0.495, 0.13]} rotation={[0, 0.36, 0]} />}
        {pin && <mesh geometry={backGeo} material={pin} position={[0, 0.46, -0.139]} rotation={[0, Math.PI, 0]} />}
        <group ref={armL} position={[-0.172, 0.525, 0]}>{arm(-1)}</group>
        <group ref={armR} position={[0.172, 0.525, 0]}>{arm(1)}</group>
        <group ref={head} position={[0, 0.835, 0]} scale={helper ? 1.08 : 1}>
          <mesh geometry={geo.head} material={skin} />
          <mesh geometry={geo.hair} material={hair} position={[0, 0.02, -0.015]} rotation={[-0.35, 0, 0]} scale={person.style === 4 ? 1.05 : 1} />
          <Hair style={person.style} hair={hair} tie={mat(shirt, CLOTH)} />
          {outfit.kind !== 'tech' && <mesh geometry={geo.ear} material={skin} position={[-0.184, -0.012, -0.008]} />}
          {outfit.kind !== 'tech' && <mesh geometry={geo.ear} material={skin} position={[0.184, -0.012, -0.008]} />}
          <group ref={eyes}>
            <mesh geometry={geo.eye} material={eyeMat} position={[-0.062, -0.015, 0.179]} rotation={[0.08, -0.33, 0]} />
            <mesh geometry={geo.eye} material={eyeMat} position={[0.062, -0.015, 0.179]} rotation={[0.08, 0.33, 0]} />
          </group>
          <mesh geometry={geo.blush} material={mat(person.blush, SKIN)} position={[-0.095, -0.044, 0.158]} rotation={[0.23, -0.54, 0]} />
          <mesh geometry={geo.blush} material={mat(person.blush, SKIN)} position={[0.095, -0.044, 0.158]} rotation={[0.23, 0.54, 0]} />
          {person.glasses && (
            <>
              <mesh geometry={geo.lens} material={frameMat} position={[-0.06, -0.015, 0.192]} rotation={[0.08, -0.26, 0]} />
              <mesh geometry={geo.lens} material={frameMat} position={[0.06, -0.015, 0.192]} rotation={[0.08, 0.26, 0]} />
              <mesh geometry={geo.bridge} material={frameMat} position={[0, -0.012, 0.2]} />
            </>
          )}
          {outfit.kind === 'tech' && (
            <>
              <mesh geometry={geo.headband} material={mat('#1e293b', 0.5)} position={[0, 0.005, 0.01]} rotation={[0.24, 0, 0]} />
              <mesh geometry={geo.earcup} material={mat('#1e293b', 0.5)} position={[-0.205, -0.01, 0.005]} />
              <mesh geometry={geo.earcup} material={mat('#1e293b', 0.5)} position={[0.205, -0.01, 0.005]} />
              <mesh geometry={geo.earcap} material={mat(shirt, 0.5)} position={[-0.207, -0.01, 0.005]} />
              <mesh geometry={geo.earcap} material={mat(shirt, 0.5)} position={[0.207, -0.01, 0.005]} />
            </>
          )}
        </group>
      </group>
      <mesh geometry={geo.hit} material={hitMat} onClick={select}
        onPointerOver={(e) => { e.stopPropagation(); gl.domElement.style.cursor = 'pointer'; useView.setState({ hovered: id }) }}
        onPointerOut={() => { gl.domElement.style.cursor = ''; if (useView.getState().hovered === id) useView.setState({ hovered: null }) }} />
    </group>
  )
}

/** Five hairstyles over the same cap: a sweep, a bun, a bob, a ponytail, curls. */
function Hair({ style, hair, tie }: { style: number; hair: THREE.Material; tie: THREE.Material }) {
  switch (style) {
    case 0:
      return <mesh geometry={geo.hairTuft} material={hair} position={[0.035, 0.135, 0.13]} rotation={[0.45, 0.25, -0.22]} />
    case 1:
      return (
        <>
          <mesh geometry={geo.bun} material={hair} position={[0, 0.2, -0.055]} />
          <mesh geometry={geo.hairTie} material={tie} position={[0, 0.155, -0.045]} />
        </>
      )
    case 2:
      return (
        <>
          <mesh geometry={geo.hairRoll} material={hair} position={[-0.155, -0.035, -0.015]} rotation={[0.08, 0, -0.14]} />
          <mesh geometry={geo.hairRoll} material={hair} position={[0.155, -0.035, -0.015]} rotation={[0.08, 0, 0.14]} />
          <mesh geometry={geo.hairRoll} material={hair} position={[0, -0.045, -0.145]} rotation={[0.14, 0, 0]} scale={[2, 1, 0.72]} />
        </>
      )
    case 3:
      return (
        <>
          <mesh geometry={geo.hairTie} material={tie} position={[0, 0.145, -0.155]} rotation={[1.05, 0, 0]} />
          <mesh geometry={geo.hairRoll} material={hair} position={[0, 0.07, -0.205]} rotation={[0.45, 0, 0]} scale={[0.82, 1.1, 0.82]} />
        </>
      )
    default:
      return (
        <>
          <mesh geometry={geo.bun} material={hair} position={[-0.135, 0.13, -0.03]} />
          <mesh geometry={geo.bun} material={hair} position={[0.135, 0.13, -0.03]} />
          <mesh geometry={geo.bun} material={hair} position={[0, 0.175, 0.035]} scale={1.15} />
          <mesh geometry={geo.bun} material={hair} position={[0, 0.12, -0.13]} scale={1.2} />
        </>
      )
  }
}

/* ---------------- desk screens ---------------- */

type Screen = { deskId: string; levelId: string; matrix: THREE.Matrix4; size: [number, number]; seatIds: string[] }

/** The monitors of every desk someone can work at, each turned to face its seat. */
function Screens({ office, choreo, world }: { office: Office; choreo: Choreographer; world: World }) {
  const screens = useMemo(() => {
    const out: Screen[] = []
    for (const desk of office.furniture) {
      if (!desk.screenShapes.length) continue
      const seats = office.spots.filter((s) => s.facesItemId === desk.id && s.kind === 'work')
      for (const seat of seats) {
        const local = new THREE.Vector3()
        const c = Math.cos(desk.place.yaw)
        const s = Math.sin(desk.place.yaw)
        const dx = seat.position[0] - desk.place.position[0]
        const dz = seat.position[1] - desk.place.position[2]
        local.set(c * dx - s * dz, 0, s * dx + c * dz)
        // the screens nearest this seat: both monitors of a desk, one face of a round island
        const dist = (sh: (typeof desk.screenShapes)[number]) => Math.hypot(sh.center[0] - local.x, sh.center[2] - local.z)
        const nearest = Math.min(...desk.screenShapes.map(dist))
        // into the world: the desk's place on its level, then the level's place in the world
        const deskWorld = world.point(desk.levelId, [desk.place.position[0], desk.place.position[2]], desk.place.position[1])
        const deskMatrix = new THREE.Matrix4().compose(deskWorld, new THREE.Quaternion().setFromEuler(new THREE.Euler(0, world.yaw(desk.levelId, desk.place.yaw), 0)), new THREE.Vector3(1, 1, 1))
        for (const sh of desk.screenShapes.filter((x) => dist(x) <= nearest + 0.35)) {
          const face = screenFace(sh, desk.shapes, local)
          out.push({ deskId: desk.id, levelId: desk.levelId, matrix: deskMatrix.clone().multiply(face.matrix), size: face.size, seatIds: [seat.id] })
        }
      }
    }
    return out
  }, [office, world])
  return <>{screens.map((s, i) => <DeskScreen key={i} screen={s} choreo={choreo} />)}</>
}

/** A screen's lit face in its desk's own space: on the screen's true plane (a toed-in monitor is
    turned), just outside everything stacked on it on the seat's side, facing the seat. A desk used
    from its back shows its ticker on the monitors' backs, toward the agent. */
function screenFace(sh: ShapeBox, shapes: ShapeBox[], seat: THREE.Vector3): { matrix: THREE.Matrix4; size: [number, number] } {
  const turn = (b: ShapeBox) => new THREE.Quaternion().setFromEuler(new THREE.Euler(b.rotation[0], b.rotation[1], b.rotation[2], 'XYZ'))
  const q = turn(sh)
  const centre = new THREE.Vector3(...sh.center)
  // the panel is thin across x or z; its normal is that axis, turned with it, toward the seat
  const thinX = sh.size[0] < sh.size[2]
  const normal = new THREE.Vector3(thinX ? 1 : 0, 0, thinX ? 0 : 1).applyQuaternion(q)
  if (normal.dot(seat.clone().sub(centre)) < 0) normal.negate()
  // how far out along the normal a box reaches, from the screen's centre
  const reach = (b: ShapeBox) => {
    const qb = turn(b)
    let r = new THREE.Vector3(...b.center).sub(centre).dot(normal)
    for (const [k, axis] of [[0, new THREE.Vector3(1, 0, 0)], [1, new THREE.Vector3(0, 1, 0)], [2, new THREE.Vector3(0, 0, 1)]] as const) {
      r += Math.abs(axis.clone().applyQuaternion(qb).dot(normal)) * (b.size[k] / 2)
    }
    return r
  }
  const axis = Math.abs(normal.x) > Math.abs(normal.z) ? 0 : 2
  const across = axis === 0 ? 2 : 0
  // what is stacked on the screen: its bezel, its stand, its back
  const stacked = shapes.filter((o) =>
    Math.abs(o.center[across] - sh.center[across]) < o.half[across] + sh.half[across] * 0.5 &&
    Math.abs(o.center[1] - sh.center[1]) < o.half[1] + sh.half[1] * 0.5 &&
    Math.abs(o.center[axis] - sh.center[axis]) < 0.12)
  const out = Math.max(reach(sh), ...stacked.map(reach)) + 0.004
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q)
  const right = up.clone().cross(normal).normalize()
  const matrix = new THREE.Matrix4().makeBasis(right, up, normal).setPosition(centre.addScaledVector(normal, out))
  return { matrix, size: [(thinX ? sh.size[2] : sh.size[0]) * 0.94, sh.size[1] * 0.9] }
}

function DeskScreen({ screen, choreo }: { screen: Screen; choreo: Choreographer }) {
  const mesh = useRef<THREE.Mesh>(null)
  const { canvas, texture, material } = useMemo(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 144
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    const material = new THREE.MeshBasicMaterial({ map: texture, toneMapped: false })
    return { canvas, texture, material }
  }, [])
  const last = useRef({ key: '', at: 0 })
  useEffect(() => () => { texture.dispose(); material.dispose() }, [texture, material])

  useFrame(({ clock }) => {
    const m = mesh.current
    if (!m) return
    // who works here now: the walker sitting at this screen's seat
    let workerId: string | null = null
    for (const w of choreo.walkers.values()) if (w.spot && screen.seatIds.includes(w.spot.id) && w.pose === 'sit') workerId = w.id
    const worker = workerId ? feed.state.workers.get(workerId) : undefined
    const on = !!worker && (worker.status === 'working' || worker.status === 'waiting_human' || worker.status === 'blocked') && floorShown(screen.levelId)
    m.visible = on
    if (!on || !worker) return
    const key = `${worker.id}:${worker.tools.length}:${worker.tools.at(-1)?.summary}:${worker.status}`
    const t = clock.elapsedTime
    if (key === last.current.key && t - last.current.at < 0.5) return
    last.current = { key, at: t }
    drawTerminal(canvas, worker.tools.map((x) => `${x.name} ${x.summary ?? ''}`), vendorColor(worker.profile.vendor), worker.status, t)
    texture.needsUpdate = true
  })

  return (
    <mesh ref={mesh} matrixAutoUpdate={false} matrix={screen.matrix} material={material} visible={false}>
      <planeGeometry args={screen.size} />
    </mesh>
  )
}

function drawTerminal(c: HTMLCanvasElement, lines: string[], accent: string, status: string, t: number) {
  const g = c.getContext('2d')!
  g.fillStyle = '#0b1220'
  g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = accent
  g.fillRect(0, 0, c.width, 6)
  g.font = '600 13px ui-monospace, Menlo, monospace'
  const shown = lines.slice(-7)
  shown.forEach((line, i) => {
    const latest = i === shown.length - 1
    g.fillStyle = latest ? '#e2e8f0' : '#64748b'
    const [tool, ...rest] = line.split(' ')
    g.fillStyle = latest ? '#7dd3fc' : '#475569'
    g.fillText(tool ?? '', 8, 24 + i * 17)
    g.fillStyle = latest ? '#e2e8f0' : '#64748b'
    g.fillText(rest.join(' ').slice(0, 26), 8 + g.measureText(`${tool} `).width, 24 + i * 17)
  })
  if (status === 'waiting_human') {
    g.fillStyle = '#f59e0b'
    g.fillRect(0, c.height - 20, c.width, 20)
    g.fillStyle = '#0b1220'
    g.fillText('waiting for you…', 8, c.height - 6)
  } else if (Math.sin(t * 6) > 0) {
    g.fillStyle = '#e2e8f0'
    g.fillRect(8, 24 + Math.min(shown.length, 7) * 17 - 11, 8, 13)
  }
}

/* ---------------- delegation arcs ---------------- */

const ARC_S = 1.6
const ARCS = 10

/** A glowing parcel that flies from the delegating agent to the one it hands work to. */
function Arcs({ choreo, world }: { choreo: Choreographer; world: World }) {
  const group = useRef<THREE.Group>(null)
  const seen = useMemo(() => new WeakMap<Flash, number>(), [])
  const a = useMemo(() => new THREE.Vector3(), [])
  const b = useMemo(() => new THREE.Vector3(), [])
  const mid = useMemo(() => new THREE.Vector3(), [])
  const parcels = useMemo(() => Array.from({ length: ARCS }, () => new THREE.MeshBasicMaterial({ color: '#fde68a', toneMapped: false })), [])
  useFrame(() => {
    const g = group.current
    if (!g) return
    const now = performance.now() / 1000
    let i = 0
    for (const f of feed.state.flashes) {
      if (f.kind !== 'delegate' && f.kind !== 'handoff') continue
      if (!seen.has(f)) seen.set(f, now)
      const k = (now - seen.get(f)!) / ARC_S
      if (k < 0 || k > 1 || i >= ARCS) continue
      const from = choreo.walkers.get(f.from)
      const to = choreo.walkers.get(f.to)
      if (!from || !to || !floorShown(from.levelId) || !floorShown(to.levelId)) continue
      world.point(from.levelId, from.position, 1.05, a)
      world.point(to.levelId, to.position, 1.05, b)
      mid.addVectors(a, b).multiplyScalar(0.5)
      mid.y += 0.6 + a.distanceTo(b) * 0.25
      const e = k * k * (3 - 2 * k)
      const m = g.children[i] as THREE.Mesh
      // a quadratic Bézier from a over mid to b
      m.position.set(
        (1 - e) * (1 - e) * a.x + 2 * (1 - e) * e * mid.x + e * e * b.x,
        (1 - e) * (1 - e) * a.y + 2 * (1 - e) * e * mid.y + e * e * b.y,
        (1 - e) * (1 - e) * a.z + 2 * (1 - e) * e * mid.z + e * e * b.z,
      )
      m.visible = true
      m.scale.setScalar(0.8 + Math.sin(k * Math.PI) * 0.6)
      ;(m.material as THREE.MeshBasicMaterial).color.set(f.kind === 'handoff' ? '#a7f3d0' : '#fde68a')
      i++
    }
    for (; i < ARCS; i++) g.children[i]!.visible = false
  })
  return (
    <group ref={group}>
      {parcels.map((m, i) => (
        <mesh key={i} material={m} visible={false}>
          <octahedronGeometry args={[0.07, 0]} />
        </mesh>
      ))}
    </group>
  )
}

/* ---------------- the labels' places ---------------- */

/** Camera distances (m) past which labels shrink: a card up close, a pill, a face from afar. */
const NEAR = 7
const FAR = 17
/** Space kept between labels on screen (px), and how high a label may climb over others. */
const GAP = 6
const MAX_STEM = 240

type Placed = { l: number; r: number; t: number; b: number }

/** Moves the labels over their agents every frame: how much each says (by the camera's distance,
    or the viewer's choice), a room's agents folded into one chip from afar, labels that would
    overlap stacked upward on longer stems, and a pointer at the screen's edge for anyone who
    needs you out of view. Sizes come from a ResizeObserver, never from layout in a frame. */
function LabelTracker({ office, choreo, world, refs }: { office: Office; choreo: Choreographer; world: World; refs: LabelRefs }) {
  const camera = useThree((s) => s.camera)
  const size = useThree((s) => s.size)
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3; update: () => void } | null
  const invalidate = useThree((s) => s.invalidate)
  const v = useMemo(() => new THREE.Vector3(), [])
  const sizes = useMemo(() => new WeakMap<Element, { w: number; h: number }>(), [])
  const observed = useMemo(() => new WeakSet<Element>(), [])
  const observer = useMemo(() => typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
    for (const e of entries) {
      const box = e.borderBoxSize?.[0]
      if (box) sizes.set(e.target, { w: box.inlineSize, h: box.blockSize })
    }
  }), [sizes])
  useEffect(() => () => observer?.disconnect(), [observer])
  const sizeOf = (el: HTMLElement) => {
    const box = (el.querySelector('.ao-box') as HTMLElement | null) ?? el
    if (!observed.has(box)) {
      observed.add(box)
      observer?.observe(box)
      sizes.set(box, { w: box.offsetWidth, h: box.offsetHeight })
    }
    return sizes.get(box) ?? { w: 0, h: 0 }
  }

  // a room's chip flies the camera in to it, keeping the angle
  const flight = useRef<{ target: THREE.Vector3; position: THREE.Vector3 } | null>(null)
  useEffect(() => {
    refs.current.zoomTo = (roomId) => {
      const room = office.rooms.find((r) => r.id === roomId)
      if (!room || !controls) return
      const c = room.polygon.reduce((a, p) => [a[0] + p[0] / room.polygon.length, a[1] + p[1] / room.polygon.length], [0, 0])
      const target = world.point(room.levelId, c as [number, number], 0.4)
      const back = camera.position.clone().sub(controls.target).setLength(NEAR + 2)
      flight.current = { target, position: target.clone().add(back) }
      invalidate()
    }
  }, [office, world, camera, controls, refs, invalidate])

  useFrame(() => {
    const r = refs.current
    if (flight.current && controls) {
      const f = flight.current
      controls.target.lerp(f.target, 0.15)
      camera.position.lerp(f.position, 0.15)
      controls.update()
      if (camera.position.distanceTo(f.position) < 0.05) flight.current = null
    }
    const selected = useFeed.getState().selected
    const density = useView.getState().density
    const W = size.width
    const H = size.height
    type Item = { el: HTMLElement; x: number; y: number; rank: number; id?: string }
    const items: Item[] = []
    const far = new Map<string, { ids: string[]; at: THREE.Vector3 }>()
    const seen = new Map<string, { x: number; y: number; on: boolean; dist: number }>()

    for (const w of choreo.walkers.values()) {
      const el = r.labels[w.id]
      if (!el) continue
      const status = feed.state.workers.get(w.id)?.status
      world.point(w.levelId, w.position, w.lift + (w.pose === 'sit' ? 1.32 : 1.18), v)
      const dist = camera.position.distanceTo(v)
      const at = v.clone()
      v.project(camera)
      const behind = v.z > 1
      const x = (v.x * 0.5 + 0.5) * W
      const y = (-v.y * 0.5 + 0.5) * H
      const on = !behind && x > -40 && x < W + 40 && y > -40 && y < H + 60 && w.presence > 0.05 && floorShown(w.levelId)
      seen.set(w.id, { x: behind ? W - x : x, y: behind ? H - y : y, on, dist })
      if (!on) {
        el.style.visibility = 'hidden'
        continue
      }
      const needs = status === 'waiting_human'
      const lod = w.id === selected ? 'card'
        : density === 'pins' ? (needs ? 'pill' : 'pin')
        : density === 'pills' ? 'pill'
        : dist > FAR ? (needs ? 'pill' : 'pin') : dist > NEAR ? 'pill' : 'card'
      if (el.dataset.lod !== lod) el.dataset.lod = lod
      // from afar, a room's resting and working agents fold into one chip
      const roomId = w.spot?.roomId
      if (roomId && !needs && w.id !== selected && r.clusters[roomId] && density !== 'pills' && (density === 'pins' || dist > FAR)) {
        const c = far.get(roomId) ?? { ids: [], at: new THREE.Vector3() }
        c.ids.push(w.id)
        c.at.add(at)
        far.set(roomId, c)
      }
      el.style.opacity = String(Math.min(1, w.presence * 1.2))
      items.push({ el, x, y, rank: w.id === selected ? 3 : needs ? 2 : 0, id: w.id })
    }

    // fold: two or more agents of a room become its chip
    const folded = new Set<string>()
    for (const [roomId, chip] of Object.entries(r.clusters)) {
      if (!chip) continue
      const c = far.get(roomId)
      if (!c || c.ids.length < 2) {
        chip.style.visibility = 'hidden'
        continue
      }
      for (const id of c.ids) folded.add(id)
      v.copy(c.at.divideScalar(c.ids.length)).project(camera)
      items.push({ el: chip, x: (v.x * 0.5 + 0.5) * W, y: (-v.y * 0.5 + 0.5) * H, rank: 1 })
    }

    // place: the picked and the waiting first, then from the bottom of the screen up; a label that
    // would cover one already placed climbs over it on a longer stem
    const shown = items.filter((it) => {
      if (it.id && folded.has(it.id)) {
        it.el.style.visibility = 'hidden'
        return false
      }
      return true
    })
    shown.sort((a, b) => b.rank - a.rank || b.y - a.y)
    const placed: Placed[] = []
    shown.forEach((it, i) => {
      const { w, h } = sizeOf(it.el)
      let stem = 14
      for (let n = 0; n < 12; n++) {
        const box = { l: it.x - w / 2, r: it.x + w / 2, b: it.y - stem, t: it.y - stem - h }
        const hit = placed.find((p) => box.r + GAP > p.l && box.l - GAP < p.r && box.b + GAP > p.t && box.t - GAP < p.b)
        if (!hit) break
        stem = Math.min(MAX_STEM, it.y - hit.t + GAP)
      }
      placed.push({ l: it.x - w / 2, r: it.x + w / 2, b: it.y - stem, t: it.y - stem - h })
      it.el.style.translate = `${it.x.toFixed(1)}px ${it.y.toFixed(1)}px`
      it.el.style.setProperty('--stem', `${stem.toFixed(0)}px`)
      if (stem > 20) it.el.dataset.lifted = ''
      else delete it.el.dataset.lifted
      it.el.style.zIndex = String(it.rank === 3 ? 800 : it.rank === 2 ? 700 : 100 + shown.length - i)
      it.el.style.visibility = 'visible'
    })

    // someone who needs you, out of view: a pointer at the edge, toward them
    // a floating team panel covers the left of a narrow screen; a docked one is beside the canvas
    const left = innerWidth < 1024 && W > 700 ? 400 : 16
    for (const [id, edge] of Object.entries(r.edges)) {
      if (!edge) continue
      const s = seen.get(id)
      if (!s || s.on) {
        edge.style.visibility = 'hidden'
        continue
      }
      const ex = THREE.MathUtils.clamp(s.x, left + 130, W - 140)
      const ey = THREE.MathUtils.clamp(s.y, 36, H - 90)
      edge.style.translate = `calc(${ex.toFixed(1)}px - 50%) calc(${ey.toFixed(1)}px - 50%)`
      const arrow = edge.querySelector('[data-arrow]') as SVGElement | null
      if (arrow) arrow.style.transform = `rotate(${Math.atan2(s.y - ey, s.x - ex).toFixed(3)}rad)`
      edge.style.visibility = 'visible'
    }
  })
  return null
}
