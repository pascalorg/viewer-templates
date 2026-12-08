import { initSpatialGridSync, sceneRegistry, useScene } from '@pascal-app/core'
import { InteractiveSystem, SceneEnvironment, useViewer, Viewer } from '@pascal-app/viewer'
import { SceneLoader, useViewerFloorDisplay, type ViewerSource } from '@pascal-app/viewer/ui'
import { useFrame, useThree } from '@react-three/fiber'
import { Tag } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { Choreographer, DEFAULT_RULES } from '../agents/choreo'
import { feed, useFeed } from '../agents/feed'
import type { GraphNodes } from '../office/graph'
import { type Office, readOffice } from '../office/office'
import type { SceneResponse } from '../pascal'
import { pluginInstallStateOf, publishedSceneSetup } from '../runtime/plugins'
import { AgentLabels, Inspector, Roster } from './agents/AgentsOverlay'
import { AgentsScene, type LabelRefs, labelRefs } from './agents/AgentsScene'
import { useView } from './agents/ui'
import { type World, worldOf } from './agents/world'
import { overridesOf, seatsOf } from '../settings'
import { CameraRig, type CameraView, type Followed } from './CameraRig'
import { Customize } from './Customize'
import { RoomLabels } from './explore/RoomLabels'
import { FloorPicker } from './FloorPicker'
import { firstFloor, floorShown, floorsOf, roofsShown, showFloor } from './floors'
import { SettingsMenu } from './SettingsMenu'
import { useUiSounds } from './sound'
import { useOfficeSettings } from './useOfficeSettings'

/* A Pascal project as an office of agents: the building as Pascal's own viewer renders it (its
   materials, daylight, shadows and post-processing, as in the `pascal` template), the office read
   from its graph (rooms, desks, seats, walks), and the agents on top, from the simulator or a
   recorded trace. The graph is always rebuilt live. */

type SetSceneArgs = Parameters<ReturnType<typeof useScene.getState>['setScene']>
type Graph = Parameters<typeof publishedSceneSetup>[0]

/** Roofs would hide the agents from above (ceilings already show only from below): they show only
    on the roof view of the floor picker. */
const ROOF_KINDS: ReadonlySet<string> = new Set(['roof', 'roof-segment'])

export function OfficeViewer({ scene, runtimeRevision, token }: { scene: SceneResponse; runtimeRevision: number; token?: string }) {
  const { project } = scene
  const graph = useMemo(() => ({ ...scene.graph, installedPlugins: pluginInstallStateOf(scene.graph).installedPlugins }) as unknown as Graph, [scene.graph])
  const [mounted, setMounted] = useState(false)
  const [sceneReady, setSceneReady] = useState(false)

  useEffect(() => {
    document.title = project.name || 'Agent office'
    const g = graph as unknown as { nodes: SetSceneArgs[0]; rootNodeIds: SetSceneArgs[1] }
    useScene.getState().setScene(g.nodes, g.rootNodeIds, publishedSceneSetup(graph))
    const stopGrid = initSpatialGridSync()
    const viewer = useViewer.getState()
    viewer.setProjectId(project.id)
    viewer.resetSelection()
    viewer.setWalkthroughMode(false)
    viewer.setCameraMode('perspective')
    viewer.setLevelMode('stacked')
    viewer.setWallMode('up')
    viewer.setShowGrid(false)
    viewer.setShowMeasurements(false)
    viewer.setTimeOfDay('midday')
    // the office opens on its top floor under the roof (the roof and anything above cut away)
    showFloor(firstFloor(floorsOf(g.nodes as unknown as GraphNodes))?.id ?? null)
    setMounted(true)
    return () => {
      stopGrid()
      useViewer.getState().setProjectId(null)
    }
  }, [graph, project.id, project.name, runtimeRevision])
  useEffect(() => () => useScene.getState().unloadScene(), [])

  const nodes = (scene.graph as unknown as { nodes: GraphNodes }).nodes
  const world = useMemo(() => worldOf(nodes), [nodes])
  // the building as read, and as the manager's settings (or their draft) correct it
  const settings = useOfficeSettings(scene, token)
  const overrides = JSON.stringify(overridesOf(settings.value))
  const base = useMemo(() => readOffice(nodes), [nodes])
  const office = useMemo(() => (overrides === '{}' ? base : readOffice(nodes, JSON.parse(overrides))), [nodes, base, overrides])
  const seats = JSON.stringify(seatsOf(settings.value))
  const view = useMemo(() => viewOf(base, world), [base, world])
  const title = project.name || 'Agent office'

  return (
    <main className="relative h-full overflow-hidden" data-state={sceneReady ? 'ready' : 'loading'}>
      {mounted && <Stage office={office} seats={seats} view={view} world={world} title={title} sceneReady={sceneReady} onSceneReady={setSceneReady} sceneKey={`${project.id}:${runtimeRevision}`} />}
      {mounted && sceneReady && <Customize settings={settings} office={office} projectName={title} />}
      {!sceneReady && <SceneLoader className="bg-background" fullScreen />}
    </main>
  )
}

/** From this window width (px) the panels are docked beside the office (Tailwind's `lg`). */
export const DOCKED = 1024

/** Looking down on the whole office from the south-east. */
function viewOf(office: Office, world: World): CameraView {
  const level = office.levels.find((l) => l.grid)
  const rooms = office.rooms.filter((r) => r.levelId === level?.id)
  if (!level || !rooms.length) return { position: new THREE.Vector3(13, 15, 19), target: new THREE.Vector3(0, 0.4, 0) }
  const pts = rooms.flatMap((r) => r.polygon).map((p) => world.point(level.id, p))
  const box = new THREE.Box3().setFromPoints(pts)
  // a little left of centre where the team panel floats over the left of the screen; centred
  // where it is docked beside the office
  const target = box.getCenter(new THREE.Vector3()).setY(0.4)
  if (typeof innerWidth === 'number' && innerWidth < DOCKED) target.x -= (box.max.x - box.min.x) * 0.12
  const size = Math.max(box.max.x - box.min.x, box.max.z - box.min.z, 6)
  return { position: target.clone().add(new THREE.Vector3(size * 0.08, size * 0.6, size * 0.52)), target }
}

function Stage({ office, seats, view, world, title, sceneReady, onSceneReady, sceneKey }: {
  office: Office
  /** Room id → worker roles seated there first, as JSON (stable across renders). */
  seats: string
  view: CameraView
  world: World
  title: string
  sceneReady: boolean
  onSceneReady: (ready: boolean) => void
  sceneKey: string
}) {
  const nodes = useScene((s) => s.nodes)
  const source = useMemo<ViewerSource>(() => ({ nodes, objectFor: (id) => sceneRegistry.nodes.get(id) }), [nodes])
  useUiSounds()
  useViewerFloorDisplay()
  const refs: LabelRefs = useRef(labelRefs())
  const choreo = useMemo(() => new Choreographer(office, DEFAULT_RULES, JSON.parse(seats)), [office, seats])
  // a changed office (a settings draft) re-seats everyone in place, nobody walks in again
  const first = useRef(true)
  useEffect(() => {
    if (first.current) first.current = false
    else feed.epoch++
  }, [choreo])

  // follow the picked agent
  const selected = useFeed((s) => s.selected)
  const follow = useMemo(() => {
    if (!selected) return null
    return (): Followed | null => {
      const w = choreo.walkers.get(selected)
      return w ? { position: world.point(w.levelId, w.position), facing: w.pose === 'walk' ? null : world.yaw(w.levelId, w.yaw) } : null
    }
  }, [selected, choreo, world])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useFeed.setState({ selected: null })
      if (e.key === ' ' && !(e.target as HTMLElement | null)?.closest('input, textarea, button')) {
        e.preventDefault()
        useFeed.setState((s) => ({ playing: !s.playing }))
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const labels = useView((s) => s.rooms)
  // the floor picked in the floor picker: rooms are named on it and the floors below
  const cut = useViewer((s) => s.selection.levelId)
  const named = useMemo(() => office.levels.filter((l) => floorShown(l.id)), [office, cut])
  // night is Pascal's own: its night sky and sun, eased by the viewer
  const night = useView((s) => s.night)
  useEffect(() => {
    useViewer.getState().setTimeOfDay(night ? 'night' : 'midday')
    // glass panels frost over at night, where the dark office behind would drown their text
    document.documentElement.toggleAttribute('data-night', night)
  }, [night])
  useEffect(() => () => document.documentElement.removeAttribute('data-night'), [])
  // the Customize tab (fixed to the window's edge) keeps clear of the docked details panel
  useEffect(() => {
    document.documentElement.toggleAttribute('data-inspector', !!selected)
    return () => document.documentElement.removeAttribute('data-inspector')
  }, [selected])
  useEffect(() => {
    if (import.meta.env.DEV) (window as unknown as { __agents: unknown }).__agents = { choreo, office, world, feed }
  }, [choreo, office, world])

  return (
    // a wide screen docks the team panel left and the picked agent's details right, and the office
    // draws only between them (fewer pixels a frame, and nothing hides behind a panel); a narrow
    // one floats them over the office
    <div className="relative flex h-full">
      {sceneReady && <Roster title={title} office={office} choreo={choreo} />}
      <div className="relative h-full min-w-0 flex-1">
      <Viewer defaultRender={{ shading: 'rendered' }} onSceneReadyChange={onSceneReady} renderContext="viewer" sceneReadyKey={sceneKey} selectionManager="custom" useBvh={false}>
        <SceneEnvironment />
        <CameraRig home={view} follow={follow} />
        {import.meta.env.DEV && <DevHandle />}
        <InteractiveSystem />
        {/* every floor shown names its rooms (the selected level is only where the cut is) */}
        {labels && named.map((l) => <RoomLabels key={l.id} level={l.id} plate onPick={(id) => refs.current.zoomTo?.(id)} roomId={null} source={source} />)}
        <HideKinds kinds={ROOF_KINDS} when={() => !roofsShown()} />
        {sceneReady && <AgentsScene office={office} world={world} choreo={choreo} refs={refs} />}
      </Viewer>

      {sceneReady && <AgentLabels refs={refs} office={office} choreo={choreo} />}

      {sceneReady && <FloorPicker choreo={choreo} className="absolute right-4 bottom-20 z-30 sm:right-6" />}

      <div className="pointer-events-none absolute right-4 bottom-6 z-30 flex flex-wrap items-center justify-end gap-2 sm:right-6">
        <button aria-pressed={!labels} className={TOOL} onClick={() => useView.setState({ rooms: !labels })} type="button">
          <Tag aria-hidden="true" className="h-3.5 w-3.5" />
          {labels ? 'Hide rooms' : 'Show rooms'}
        </button>
        <SettingsMenu />
      </div>
      </div>
      {sceneReady && <Inspector office={office} choreo={choreo} />}
    </div>
  )
}

const TOOL = 'corner-smooth pointer-events-auto flex h-10 items-center gap-2 rounded-full border border-border/60 bg-background/95 px-4 backdrop-blur-xl font-medium text-foreground text-xs shadow-elevation-4 transition-colors hover:bg-background focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2'

/** Development builds only: the three.js state and the agents on `window`. */
function DevHandle() {
  const state = useThree()
  useEffect(() => {
    ;(window as unknown as { __office: unknown }).__office = state
    ;(window as unknown as { __sceneRegistry: unknown }).__sceneRegistry = sceneRegistry
  }, [state])
  return null
}

/** Hides the nodes of these kinds (the roof) wherever Pascal draws them while `when` holds, and
    again when it rebuilds one; shows again the ones it hid once it no longer does. Items never hang
    under a roof, so hiding its whole object hides nothing else. */
function HideKinds({ kinds, when }: { kinds: ReadonlySet<string>; when: () => boolean }) {
  const nodes = useScene((s) => s.nodes)
  const ids = useMemo(() => Object.values(nodes).filter((n) => kinds.has(n.type)).map((n) => n.id), [nodes, kinds])
  const hidden = useMemo(() => new Set<object>(), [])
  useFrame(() => {
    const hide = when()
    for (const id of ids) {
      const obj = sceneRegistry.nodes.get(id)
      if (!obj) continue
      if (hide && obj.visible) {
        obj.visible = false
        hidden.add(obj)
      } else if (!hide && hidden.delete(obj)) obj.visible = true
    }
  })
  return null
}
