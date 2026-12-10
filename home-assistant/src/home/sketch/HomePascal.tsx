import { sceneRegistry, useInteractive, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import { SCENE_LAYER } from '@pascal-app/viewer'
import type { ViewerSource } from '@pascal-app/viewer/ui'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { mrt, oneMinus, output, pow, uniform, uv, vec4 } from 'three/tsl'
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import {
  buildLiveOwnerMap,
  classifyMesh,
  createCutCache,
  type CullingPipeline,
  CURTAIN_FALLOFF,
  CURTAIN_STRENGTH,
  CUT_BURST_FRAMES,
  CUT_HEIGHT,
  CUT_KINDS,
  CUT_SOLIDS,
  cutMaterials,
  FLOOR_SLACK,
  hostedBy,
  hostSolidId,
  isSiteEnvironmentObject,
  isTourMaterial,
  isUnderTourNoir,
  LATE_PRIORITY,
  materialIsInvisibleHitbox,
  NO_CUT,
  NO_RAYCAST,
  type NodeLike,
  type NodeOwner,
  OUTLINE_CORE_STRENGTH,
  outlineMesh,
  ownerKind,
  ownership,
  REBUILD_BURST_FRAMES,
  RESCAN_INTERVAL_S,
  storeyWalls,
  WALL_BATCH,
  wallLid,
} from './HomeNoir'
import { buildRoomCutPlan, createWallUnbatcher, evaluateRoomCut, type RoomCutPlan } from './roomCut'
import { type DevelopRoom, roomOf } from './roomInk'

/**
 * The home lit as Pascal's official viewer lights it (`daylight` on: Pascal's own sun, sky,
 * hemisphere/IBL, daylight ground, post-processing, shadows and lamp pool).
 *
 * Unlike `HomeNoir` (fast mode), this never overrides `sceneAppearance`, never replaces the ground
 * or sky backdrop, never changes mesh shadow flags, and never patches `NodeMaterial.outputNode`
 * (avoiding WebGPU empty-struct shader errors under daylight MRT). It keeps the room cutaway,
 * section lid, cyan room outline and hidden editor markers working on top of Pascal's own scene,
 * and drives Pascal's live sun and weather from Home Assistant.
 */

const ROOM_OUTLINE_COLOR = '#00aaff'
const SECTION_CAP_COLOR = '#8a8d94'

function createPascalKit() {
  const none = new MeshStandardNodeMaterial({ visible: false })
  const roomColor = uniform(new THREE.Color(ROOM_OUTLINE_COLOR))
  const cutY = uniform(NO_CUT)
  // Flat neutral poché cap over cut walls; Pascal's MeshBasicNodeMaterial daylight hook keeps its
  // brightness steady across day and night exposure.
  const section = new MeshBasicNodeMaterial({ color: SECTION_CAP_COLOR })
  const onFloor = { depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }
  const outline = new MeshBasicNodeMaterial(onFloor)
  outline.colorNode = roomColor.mul(OUTLINE_CORE_STRENGTH)
  const halo = new MeshBasicNodeMaterial({ ...onFloor, transparent: true })
  halo.colorNode = roomColor
  halo.opacityNode = pow(oneMinus(uv().y), CURTAIN_FALLOFF).mul(CURTAIN_STRENGTH)
  for (const material of [outline, halo]) material.mrtNode = mrt({ output, diffuseColor: vec4(0), normal: vec4(0) })
  for (const material of [none, outline, halo, section]) material.userData.__tourNoir = true
  const cutCache = createCutCache()
  return {
    none, outline, halo, section, cutY, cutCache,
    dispose() {
      cutCache.dispose()
      for (const material of [none, outline, halo, section]) material.dispose()
    },
  }
}

type HiddenStash = { material: THREE.Material | THREE.Material[] }

function pinHidden(mesh: THREE.Mesh, surface: THREE.Material, saved: HiddenStash) {
  Object.defineProperty(mesh, 'material', {
    configurable: true,
    enumerable: true,
    get: () => surface,
    set: (next: THREE.Material | THREE.Material[]) => {
      if (!isTourMaterial(next)) saved.material = next
    },
  })
}

function unpinHidden(mesh: THREE.Mesh, saved: HiddenStash) {
  delete (mesh as { material?: unknown }).material
  mesh.material = saved.material
}

function sameMaterial(a: THREE.Material | THREE.Material[], b: THREE.Material | THREE.Material[]): boolean {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((m, i) => m === b[i])
}

const _floorBox = new THREE.Box3()
/** The top of the picked room's floor in the world, read from floor meshes under its outline. */
function floorTopInScene(room: DevelopRoom, scene: THREE.Object3D, owners: Map<THREE.Object3D, NodeOwner>): number {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (const [x, z] of room.outline) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x)
    z0 = Math.min(z0, z); z1 = Math.max(z1, z)
  }
  const root = (room.levelId ? sceneRegistry.nodes.get(room.levelId as never) : undefined) ?? scene
  let top = -Infinity
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (!mesh.isMesh || !mesh.visible || (mesh as THREE.InstancedMesh).isInstancedMesh) return
    if (isUnderTourNoir(mesh) || isSiteEnvironmentObject(mesh, owners)) return
    const classified = classifyMesh(mesh, owners)
    if (classified?.role !== 'floor') return
    const geometry = mesh.geometry
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingBox) return
    mesh.updateWorldMatrix(true, false)
    const box = _floorBox.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld)
    const overRoom = box.max.x > x0 && box.min.x < x1 && box.max.z > z0 && box.min.z < z1
    if (overRoom && Math.abs(box.max.y - room.floorY) <= FLOOR_SLACK) top = Math.max(top, box.max.y)
  })
  return Number.isFinite(top) ? top : room.floorY
}

export function HomePascal({ source, keep, hide, room = null, ready = true }: {
  source: ViewerSource
  keep: ReadonlySet<string>
  hide?: ReadonlySet<string>
  room?: string | null
  ready?: boolean
}) {
  const { scene, camera, invalidate, gl } = useThree()
  const kit = useMemo(() => createPascalKit(), [])
  const liveSource = useRef(source)
  liveSource.current = source
  const keepRef = useRef(keep)
  keepRef.current = keep
  const hideRef = useRef(hide)
  hideRef.current = hide

  // Editor-only markers (`spawn`): pinned invisible while mounted, restored cleanly on unmount.
  const hidden = useRef(new Map<THREE.Mesh, HiddenStash>())
  const scanHidden = () => {
    const kinds = hideRef.current
    if (!kinds?.size) return
    let changed = false
    for (const kind of kinds) {
      const ids = sceneRegistry.byType[kind as keyof typeof sceneRegistry.byType]
      if (!ids) continue
      for (const id of ids) {
        const root = sceneRegistry.nodes.get(id)
        if (!root) continue
        root.traverse((obj) => {
          const mesh = obj as THREE.Mesh
          if (!mesh.isMesh || hidden.current.has(mesh)) return
          if (materialIsInvisibleHitbox(mesh.material) || isTourMaterial(mesh.material)) return
          const saved: HiddenStash = { material: mesh.material }
          hidden.current.set(mesh, saved)
          pinHidden(mesh, kit.none, saved)
          changed = true
        })
      }
    }
    for (const mesh of [...hidden.current.keys()]) if (!mesh.parent) hidden.current.delete(mesh)
    if (changed) invalidate()
  }

  // View-dependent room cutaway: keep the picked room's interior-facing walls full-height and
  // solid so room lights wash across them, and cut only the walls standing between the camera and
  // the room (capped by one flat section lid), updating cheaply only when the camera moves.
  const cutting = useRef<{ plan: RoomCutPlan; wallIds: string[] } | null>(null)
  const cut = useRef(new Map<THREE.Mesh, { own: THREE.Material | THREE.Material[]; kind: string | null }>())
  const lid = useRef<{ mesh: THREE.Mesh | null; signature: string }>({ mesh: null, signature: '' })
  const unbatcher = useMemo(() => createWallUnbatcher(WALL_BATCH), [])
  const timing = useRef({ elapsed: 0, burst: 0 })
  const lastCam = useRef({ pos: new THREE.Vector3(NaN, NaN, NaN), dir: new THREE.Vector3() })
  const camDir = useMemo(() => new THREE.Vector3(), [])

  const uncut = (mesh: THREE.Mesh) => {
    const entry = cut.current.get(mesh)
    if (!entry) return
    if (isTourMaterial(mesh.material)) mesh.material = entry.own
    cut.current.delete(mesh)
  }

  const clearLid = () => {
    const state = lid.current
    state.mesh?.removeFromParent()
    state.mesh?.geometry.dispose()
    state.mesh = null
    state.signature = ''
  }

  const fitLid = () => {
    const state = lid.current
    const walls: THREE.Mesh[] = []
    if (cutting.current) {
      for (const [mesh, entry] of cut.current) {
        if (mesh.parent && (entry.kind === 'wall' || entry.kind === 'fence') && !(mesh as THREE.InstancedMesh).isInstancedMesh) walls.push(mesh)
      }
    }
    const signature = walls.length ? `${kit.cutY.value}|${walls.map((m) => m.geometry.uuid).sort().join(',')}` : ''
    if (signature === state.signature) return
    state.signature = signature
    state.mesh?.removeFromParent()
    state.mesh?.geometry.dispose()
    state.mesh = null
    const geometry = walls.length ? wallLid(walls, kit.cutY.value) : null
    if (!geometry) return
    const mesh = new THREE.Mesh(geometry, kit.section)
    mesh.raycast = NO_RAYCAST
    mesh.userData = { __tourNoir: true }
    mesh.castShadow = false
    mesh.receiveShadow = false
    scene.add(mesh)
    state.mesh = mesh
    invalidate()
  }

  const applyCut = () => {
    const active = cutting.current
    if (!active) {
      if (cut.current.size > 0) {
        for (const mesh of [...cut.current.keys()]) uncut(mesh)
        invalidate()
      }
      fitLid()
      return
    }
    const storey = active.plan
    // Keep any re-merged `wall-batch` meshes hidden and their source walls visible on `SCENE_LAYER`.
    unbatcher.unbatch(scene, storey.levelId, active.wallIds)
    const nodes = liveSource.current.nodes as unknown as Record<string, NodeLike | undefined>
    const owners = buildLiveOwnerMap(nodes)
    const wantedSet = new Set<THREE.Mesh>()
    let changed = false
    scene.traverse((obj) => {
      if (isUnderTourNoir(obj) || isSiteEnvironmentObject(obj, owners)) return
      const mesh = obj as THREE.Mesh
      if (!mesh.isMesh || !mesh.visible || !mesh.layers.isEnabled(SCENE_LAYER)) return
      if (materialIsInvisibleHitbox(mesh.material)) return
      if (ownership(mesh, owners, keepRef.current) !== 'graph') return
      const classified = classifyMesh(mesh, owners)
      if (!classified) return
      const kind = ownerKind(mesh, owners)
      if (kind && hideRef.current?.has(kind)) return
      const solidId = hostSolidId(mesh, owners, nodes)
      if (!solidId || !storey.cutIds.has(solidId)) return
      const onWall = hostedBy(mesh, owners, CUT_KINDS)
      // Cut the obstructing wall itself and any unlinked openings/items hosted on it (linked HA
      // devices already returned early via `ownership(...) === 'kept'`, and full-height walls keep
      // all of their doors, windows and fixtures intact).
      const wanted = (storey.levelId == null || classified.levelId === storey.levelId)
        && ((kind != null && CUT_SOLIDS.has(kind))
          || onWall || (kind != null && CUT_KINDS.has(kind)))
      if (!wanted) return
      wantedSet.add(mesh)
      const existing = cut.current.get(mesh)
      const own = existing && isTourMaterial(mesh.material) ? existing.own : mesh.material
      if (isTourMaterial(own)) return
      const next = cutMaterials(own, kit.cutY, kit.cutCache)
      if (!existing || existing.own !== own || !sameMaterial(mesh.material, next)) {
        mesh.material = next
        cut.current.set(mesh, { own, kind })
        changed = true
      }
    })
    for (const mesh of [...cut.current.keys()]) {
      if (!wantedSet.has(mesh)) {
        uncut(mesh)
        changed = true
      }
    }
    fitLid()
    if (changed) invalidate()
  }

  // Restore every mesh and dispose all materials on unmount (including switching to fast mode).
  useLayoutEffect(() => {
    scanHidden()
    return () => {
      clearLid()
      for (const mesh of [...cut.current.keys()]) uncut(mesh)
      unbatcher.restore()
      for (const [mesh, saved] of hidden.current) unpinHidden(mesh, saved)
      hidden.current.clear()
      kit.dispose()
      invalidate()
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: mount and unmount only
  }, [])

  // Hide any editor markers that finished mounting during `<Viewer>` startup right away.
  useEffect(() => {
    if (ready) scanHidden()
    // biome-ignore lint/correctness/useExhaustiveDependencies: run once when viewer becomes ready
  }, [ready])

  // While a room cut is active, walls are clipped in the shader rather than in geometry: bypass
  // Pascal's occlusion culler so furniture visible over the cut walls isn't culled, and restore it
  // as soon as the cut closes or this unmounts.
  const pipeline = (gl as unknown as { drawingPipeline?: CullingPipeline }).drawingPipeline
  const culling = useRef<{ own: CullingPipeline['isCulled']; before: CullingPipeline['isCulled'] } | null>(null)
  useEffect(() => {
    if (!room) return
    const frustumOnly = pipeline && Object.getPrototypeOf(pipeline)?.isCulled
    if (!pipeline || typeof frustumOnly !== 'function') return
    const own: CullingPipeline['isCulled'] = function (this: unknown, object, camera) {
      return frustumOnly.call(this, object, camera)
    }
    culling.current = { own, before: pipeline.isCulled }
    pipeline.isCulled = own
    invalidate()
    return () => {
      if (pipeline.isCulled === own) pipeline.isCulled = culling.current?.before
      culling.current = null
      invalidate()
    }
  }, [room, pipeline, invalidate])

  // Picked room: cyan outline on its floor and view-dependent wall cutaway (only obstructing walls cut).
  // Runs immediately on mount (and refreshes once `ready` settles after a `<Viewer>` remount so
  // `floorTopInScene` and wall cuts pick up every rebuilt mesh without waiting for all items).
  useEffect(() => {
    const picked = room ? roomOf(liveSource.current, room) : null
    if (!picked) return
    scanHidden()
    const nodes = liveSource.current.nodes as unknown as Record<string, NodeLike | undefined>
    const owners = buildLiveOwnerMap(nodes)
    const floorY = floorTopInScene(picked, scene, owners)
    const outline = outlineMesh(picked, floorY, kit, liveSource.current)
    scene.add(outline)
    const plan = buildRoomCutPlan(liveSource.current, picked, floorY)
    evaluateRoomCut(plan, camera.position)
    lastCam.current.pos.copy(camera.position)
    camera.getWorldDirection(lastCam.current.dir)
    const storeyWallIds = storeyWalls(liveSource.current, picked.levelId)
    cutting.current = { plan, wallIds: storeyWallIds }
    kit.cutY.value = floorY + CUT_HEIGHT
    // Reveal walls hidden inside Pascal's `wall-batch` mesh and unbatch wall-hosted openings so
    // each wall on the storey can stay full-height or be cut individually as the camera orbits.
    unbatcher.unbatch(scene, picked.levelId, storeyWallIds)
    const overrides = useLiveNodeOverrides.getState()
    const walls = storeyWallIds.filter((id) => overrides.get(id) === undefined)
    overrides.setMany(walls.map((id) => [id, {}] as const))
    applyCut()
    timing.current.burst = CUT_BURST_FRAMES
    invalidate()
    return () => {
      cutting.current = null
      lastCam.current.pos.set(NaN, NaN, NaN)
      kit.cutY.value = NO_CUT
      applyCut()
      unbatcher.restore()
      const live = useLiveNodeOverrides.getState()
      for (const id of walls) {
        const now = live.get(id)
        if (now && Object.keys(now).length === 0) live.clear(id)
      }
      timing.current.burst = CUT_BURST_FRAMES
      outline.removeFromParent()
      for (const child of outline.children) (child as THREE.Mesh).geometry.dispose()
      invalidate()
    }
    // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on picked room and viewer readiness
  }, [room, ready, scene, kit, invalidate])

  // When linked devices change while a room is cut, re-apply so newly linked devices stay whole.
  useEffect(() => {
    if (cutting.current) applyCut()
    // biome-ignore lint/correctness/useExhaustiveDependencies: on a new keep set only
  }, [keep])

  useFrame(({ camera: activeCam }, delta) => {
    if (pipeline && culling.current && pipeline.isCulled !== culling.current.own) {
      culling.current.before = pipeline.isCulled
      pipeline.isCulled = culling.current.own
    }
    const state = timing.current
    state.elapsed += delta
    if (cutting.current) {
      // Re-evaluate cut walls only when the camera moves or turns past a small threshold.
      activeCam.getWorldDirection(camDir)
      const camMoved = !Number.isFinite(lastCam.current.pos.x)
        || activeCam.position.distanceToSquared(lastCam.current.pos) > 0.01
        || camDir.dot(lastCam.current.dir) < 0.9994
      if (camMoved) {
        lastCam.current.pos.copy(activeCam.position)
        lastCam.current.dir.copy(camDir)
        if (evaluateRoomCut(cutting.current.plan, activeCam.position)) applyCut()
      }
      const { doorAnimations, windowAnimations, skylightAnimations } = useInteractive.getState()
      const busy = useScene.getState().dirtyNodes.size > 0
        || Object.keys(doorAnimations).length > 0 || Object.keys(windowAnimations).length > 0 || Object.keys(skylightAnimations).length > 0
      if (busy) state.burst = Math.max(state.burst, REBUILD_BURST_FRAMES)
    }
    if (state.burst > 0) state.burst--
    if (state.elapsed >= RESCAN_INTERVAL_S || state.burst > 0) {
      state.elapsed = 0
      scanHidden()
      if (cutting.current) {
        if (state.burst > 0) invalidate()
        applyCut()
      }
    }
  })

  // Between Pascal's rebuilds (0) and its draw (1): cut newly rebuilt openings/walls before they draw.
  useFrame(() => {
    if (!cutting.current || timing.current.burst <= 0) return
    applyCut()
  }, LATE_PRIORITY)

  return null
}
