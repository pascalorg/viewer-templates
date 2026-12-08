import { useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo, useState } from 'react'
import type { Choreographer } from '../agents/choreo'
import { useFeed } from '../agents/feed'
import type { GraphNodes } from '../office/graph'
import { type Floor, floorShown, floorsOf, showFloor } from './floors'

/** How often the agents on each floor are counted, and the followed agent's floor checked (ms). */
const TICK_MS = 400

/**
 * The building's floors, top first, to see the office on one of them: the floors above it are cut
 * away, and the roof view puts the roof back on. Each floor says how many agents are on it. An
 * agent picked on a floor that is cut away (or climbing to one) brings its floor into view.
 */
export function FloorPicker({ choreo, className = '' }: { choreo: Choreographer; className?: string }) {
  const nodes = useScene((s) => s.nodes) as GraphNodes
  const floors = useMemo(() => floorsOf(nodes), [nodes])
  const current = useViewer((s) => s.selection.levelId)
  const counts = useAgentsPerFloor(choreo, floors)
  useFollowedFloor(choreo)
  if (floors.length < 2) return null

  return (
    <div aria-label="Floors" className={`pointer-events-auto flex w-44 flex-col gap-0.5 rounded-3xl border border-border/60 bg-background/95 p-1.5 text-foreground shadow-elevation-4 backdrop-blur-xl ${className}`} role="group">
      {floors.map((f) => {
        const active = f.id === current
        const count = f.id ? counts.get(f.id) ?? 0 : 0
        return (
          <button
            aria-pressed={active}
            className={`group flex h-9 items-center gap-2.5 rounded-full pr-3 pl-1.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 ${
              active ? 'bg-foreground text-background' : 'text-foreground/75 hover:bg-accent hover:text-foreground'
            }`}
            key={f.id ?? 'roof'}
            onClick={() => showFloor(f.id)}
            title={f.id ? `See the office on ${f.name}, the floors above cut away` : 'See the whole building with its roof'}
            type="button"
          >
            <Slab active={active} roof={f.id === null} />
            <span className="min-w-0 flex-1 truncate font-medium">{f.name}</span>
            {count > 0 && (
              <span aria-label={`${count} agent${count === 1 ? '' : 's'}`} className={`font-mono text-[10px] tabular-nums ${active ? 'text-background/75' : 'text-foreground/60'}`}>
                {count}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

/** A floor's glyph: a slab seen from above at an angle, or a pitched roof. */
function Slab({ active, roof }: { active: boolean; roof: boolean }) {
  return (
    <svg aria-hidden="true" className="h-5 w-7 shrink-0 overflow-visible" viewBox="0 0 28 20">
      {roof ? (
        <path d="M3 13 L14 4 L25 13 L14 17 Z M14 4 L14 17" fill="currentColor" fillOpacity={active ? 0.3 : 0.08} stroke="currentColor" strokeLinejoin="round" strokeOpacity={active ? 1 : 0.55} strokeWidth={1.1} />
      ) : (
        <polygon fill="currentColor" fillOpacity={active ? 0.3 : 0.08} points="14,5 25,10 14,15 3,10" stroke="currentColor" strokeLinejoin="round" strokeOpacity={active ? 1 : 0.55} strokeWidth={1.1} />
      )}
    </svg>
  )
}

/** Level id → the agents on it now. */
function useAgentsPerFloor(choreo: Choreographer, floors: readonly Floor[]) {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(new Map())
  useEffect(() => {
    const count = () => {
      const next = new Map<string, number>()
      for (const w of choreo.walkers.values()) if (w.presence > 0.05) next.set(w.levelId, (next.get(w.levelId) ?? 0) + 1)
      setCounts((was) => (same(was, next) ? was : next))
    }
    count()
    const timer = setInterval(count, TICK_MS)
    return () => clearInterval(timer)
  }, [choreo, floors])
  return counts
}

const same = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)

/** The picked agent stays in sight: when it is on a floor that is cut away, that floor is shown. */
function useFollowedFloor(choreo: Choreographer) {
  const selected = useFeed((s) => s.selected)
  useEffect(() => {
    if (!selected) return
    const check = () => {
      const w = choreo.walkers.get(selected)
      const cut = useViewer.getState().selection.levelId
      if (w && cut && cut !== w.levelId && !floorShown(w.levelId)) showFloor(w.levelId)
    }
    check()
    const timer = setInterval(check, TICK_MS)
    return () => clearInterval(timer)
  }, [selected, choreo])
}
