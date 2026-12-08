import { sceneRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { GraphNodes } from '../office/graph'

/* Which floor the office is seen on. The choice is Pascal's own selected level, with the levels
   above it hidden (`hideLevelsAboveSelection`, which `useViewerFloorDisplay` turns on): the chosen
   floor and those below show, those above keep only their shadows. Roofs show only on the roof
   view, where nothing is cut; on any floor they would hide the rooms from above. */

export { type Floor, firstFloor, floorsOf } from '../office/floors'

/** Shows a floor: it and those below, the ones above cut away (null: the whole building, roofs on). */
export function showFloor(id: string | null) {
  const viewer = useViewer.getState()
  const parent = id ? (useScene.getState().nodes as GraphNodes)[id]?.parentId : null
  viewer.setSelection({ buildingId: parent ?? viewer.selection.buildingId, levelId: id, zoneId: null, selectedIds: [] } as Parameters<typeof viewer.setSelection>[0])
}

/** Whether roofs are drawn: only on the roof view. */
export const roofsShown = () => useViewer.getState().selection.levelId === null

/**
 * Whether the viewer shows a level's floor now: the author didn't hide it, and it is the chosen
 * floor or below it. Agents, their labels and lamps on a floor that isn't shown hide with it.
 */
export function floorShown(levelId: string): boolean {
  if (sceneRegistry.nodes.get(levelId)?.visible === false) return false
  const cut = useViewer.getState().selection.levelId
  if (!cut || cut === levelId) return true
  const nodes = useScene.getState().nodes as GraphNodes
  return (nodes[levelId]?.level ?? 0) <= (nodes[cut]?.level ?? 0)
}
