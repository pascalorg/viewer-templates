import type { EventInput, OfficeEvent, TaskSnapshot, WorkerSnapshot } from '../src/agents/events.ts'
import { apply, emptyState, sweep } from '../src/agents/state.ts'
import type { Facts, RoleOf } from './tracker.ts'

/* The one stream every adapter writes to. It numbers the events, folds them into the same state
   the viewer keeps (so a viewer that connects late gets a snapshot of who is here and what they are
   doing), and hands each event to whoever listens. */

export class Hub {
  readonly state = emptyState()
  private seq = 0
  private listeners = new Set<(e: OfficeEvent) => void>()

  publish(input: EventInput, ts = Date.now()) {
    const event = { v: 1, seq: ++this.seq, ts, ...input } as OfficeEvent
    apply(this.state, event)
    this.tick()
    for (const fn of this.listeners) fn(event)
    return event
  }

  subscribe(fn: (e: OfficeEvent) => void) {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /** Who is here now, as one event: what a viewer gets first. */
  snapshot(now = Date.now()): OfficeEvent {
    this.tick(now)
    const workers: WorkerSnapshot[] = []
    for (const w of this.state.workers.values()) {
      if (w.endedAt !== null) continue
      workers.push({
        id: w.id, name: w.name, profile: w.profile, status: w.status, since: w.since, done: w.done, failed: w.failed,
        tools: w.tools.slice(-4), ...(w.parentId ? { parentId: w.parentId } : {}), ...(w.ask ? { ask: w.ask } : {}),
      })
    }
    const here = new Set(workers.map((w) => w.id))
    const openTasks: TaskSnapshot[] = [...this.state.tasks.values()].filter((t) => here.has(t.workerId))
    return { v: 1, seq: this.seq, ts: now, type: 'snapshot', workers, openTasks, stats: structuredClone(this.state.stats) }
  }

  /** Keeps the clock on the wall (events can carry older times) and lets go of workers that left. */
  tick(now = Date.now()) {
    this.state.now = Math.max(this.state.now, now)
    sweep(this.state)
  }

  get size() {
    return [...this.state.workers.values()].filter((w) => w.endedAt === null).length
  }
}

/** A role rule: every field given must match (`*` is a wildcard, case is ignored). First match wins. */
export type RoleRule = { match: Partial<Record<'host' | 'folder' | 'title' | 'agentType' | 'model', string>> & { subagent?: boolean }; role: string }

export const DEFAULT_ROLE_RULES: RoleRule[] = [
  { match: { subagent: true, agentType: '*review*' }, role: 'reviewer' },
  { match: { subagent: true, agentType: '*explore*' }, role: 'research' },
  { match: { subagent: true, agentType: '*research*' }, role: 'research' },
  { match: { subagent: true, agentType: 'plan' }, role: 'research' },
  { match: { subagent: true, agentType: '*test*' }, role: 'qa' },
  { match: { subagent: true }, role: 'helper' },
  // a session whose name or prompt is a review sits with the reviewers
  { match: { title: '*review*' }, role: 'reviewer' },
  { match: {}, role: 'builder' },
]

export function roleRules(rules: RoleRule[] = []): RoleOf {
  const all = [...rules, ...DEFAULT_ROLE_RULES]
  return (facts: Facts) => {
    for (const rule of all) {
      const { subagent, ...fields } = rule.match
      if (subagent !== undefined && subagent !== facts.subagent) continue
      if (Object.entries(fields).every(([k, pattern]) => glob(pattern!, facts[k as keyof typeof fields]))) return rule.role
    }
    return 'builder'
  }
}

function glob(pattern: string, value: string | undefined) {
  if (value === undefined) return false
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')
  return re.test(value)
}
