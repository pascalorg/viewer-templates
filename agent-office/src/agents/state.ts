import { type Counts, emptyCounts, emptyStats, type OfficeEvent, type Stats, type Task, type TaskState, type Tool, type Worker, type WorkerStatus } from './events.ts'

/* The office as the events have made it so far: who is here, what each is doing and since when,
   their last tool calls, and the counts. A plain reducer: the viewer, a test and a replay seek all
   fold the same events through `apply`. */

export type OpenTask = Task & { state: TaskState; tool?: Tool }

export type WorkerView = Worker & {
  /** When the status last changed (the clock's ms). */
  since: number
  task: OpenTask | null
  /** The last tool calls, newest last: what its desk screen shows. */
  tools: Tool[]
  /** What it asked the human, while it waits. */
  ask: string | null
  done: number
  failed: number
  /** When it left (`worker.end`): it walks out, then goes. */
  endedAt: number | null
}

export type Flash =
  | { kind: 'delegate'; from: string; to: string; ts: number }
  | { kind: 'handoff'; from: string; to: string; ts: number; artifact: string }
  | { kind: 'ping'; workerId: string; ts: number }
  | { kind: 'end'; workerId: string; ts: number; outcome: 'done' | 'failed' | 'cancelled' }

export type OfficeState = {
  now: number
  workers: Map<string, WorkerView>
  tasks: Map<string, OpenTask>
  stats: Stats
  /** Recent moments to animate (a delegation's arc, a finished task's stamp), oldest first. */
  flashes: Flash[]
  /** Bumped on every change, for React to notice. */
  version: number
  /** When the last event came (ms): a long quiet turns the office to night. */
  lastEventAt: number
}

const TOOL_LOG = 8
const FLASH_KEEP_MS = 4000

export const emptyState = (): OfficeState => ({ now: 0, workers: new Map(), tasks: new Map(), stats: emptyStats(), flashes: [], version: 0, lastEventAt: 0 })

function counts(stats: Stats, w: WorkerView | undefined): Counts[] {
  const out = [stats.all]
  const role = w?.profile.role
  const model = w?.profile.model
  if (role) out.push((stats.byRole[role] ??= emptyCounts()))
  if (model) out.push((stats.byModel[model] ??= emptyCounts()))
  return out
}

function setStatus(w: WorkerView, status: WorkerStatus, ts: number) {
  if (w.status !== status) {
    w.status = status
    w.since = ts
  }
}

const statusOf = (state: TaskState): WorkerStatus => (state === 'waiting_human' ? 'waiting_human' : state === 'blocked' ? 'blocked' : 'working')

export function apply(s: OfficeState, e: OfficeEvent): OfficeState {
  s.now = Math.max(s.now, e.ts)
  s.lastEventAt = Math.max(s.lastEventAt, e.ts)
  s.version++
  switch (e.type) {
    case 'snapshot': {
      s.workers.clear()
      s.tasks.clear()
      s.stats = structuredClone(e.stats)
      for (const w of e.workers) {
        const { since, done, failed, ask, tools, ...worker } = w
        s.workers.set(w.id, { ...worker, since: since ?? e.ts, task: null, tools: tools ?? [], ask: ask ?? null, done: done ?? 0, failed: failed ?? 0, endedAt: null })
      }
      for (const t of e.openTasks) {
        const open: OpenTask = { ...t, state: t.state ?? 'working' }
        s.tasks.set(t.id, open)
        const w = s.workers.get(t.workerId)
        if (w) w.task = open
      }
      break
    }
    case 'worker.upsert': {
      const had = s.workers.get(e.worker.id)
      if (had) {
        Object.assign(had, { name: e.worker.name, profile: e.worker.profile, parentId: e.worker.parentId })
        setStatus(had, e.worker.status, e.ts)
        had.endedAt = null
      } else {
        s.workers.set(e.worker.id, { ...e.worker, since: e.ts, task: null, tools: [], ask: null, done: 0, failed: 0, endedAt: null })
      }
      break
    }
    case 'worker.end': {
      const w = s.workers.get(e.workerId)
      if (w) {
        setStatus(w, 'offline', e.ts)
        w.endedAt = e.ts
        w.task = null
      }
      break
    }
    case 'task.start': {
      const open: OpenTask = { ...e.task, state: 'working' }
      s.tasks.set(open.id, open)
      const w = s.workers.get(open.workerId)
      for (const c of counts(s.stats, w)) c.started++
      if (w) {
        w.task = open
        w.ask = null
        setStatus(w, 'working', e.ts)
      }
      break
    }
    case 'task.state': {
      const t = s.tasks.get(e.taskId)
      if (!t) break
      t.state = e.state
      if (e.tool) t.tool = e.tool
      const w = s.workers.get(t.workerId)
      if (!w) break
      if (e.tool) {
        w.tools.push(e.tool)
        if (w.tools.length > TOOL_LOG) w.tools.splice(0, w.tools.length - TOOL_LOG)
      }
      if (e.state !== 'waiting_human') w.ask = null
      setStatus(w, statusOf(e.state), e.ts)
      break
    }
    case 'task.end': {
      const t = s.tasks.get(e.taskId)
      if (!t) break
      s.tasks.delete(e.taskId)
      const w = s.workers.get(t.workerId)
      for (const c of counts(s.stats, w)) c[e.outcome]++
      if (w) {
        if (e.outcome === 'done') w.done++
        if (e.outcome === 'failed') w.failed++
        if (w.task?.id === e.taskId) {
          w.task = null
          w.ask = null
          setStatus(w, 'idle', e.ts)
        }
        s.flashes.push({ kind: 'end', workerId: w.id, ts: e.ts, outcome: e.outcome })
      }
      break
    }
    case 'delegate':
      s.flashes.push({ kind: 'delegate', from: e.fromWorkerId, to: e.toWorkerId, ts: e.ts })
      break
    case 'handoff':
      s.flashes.push({ kind: 'handoff', from: e.fromWorkerId, to: e.toWorkerId, ts: e.ts, artifact: e.artifact })
      break
    case 'human.ping': {
      const w = s.workers.get(e.workerId)
      if (w) {
        w.ask = e.summary
        setStatus(w, 'waiting_human', e.ts)
      }
      s.flashes.push({ kind: 'ping', workerId: e.workerId, ts: e.ts })
      break
    }
  }
  while (s.flashes.length && s.flashes[0]!.ts < s.now - FLASH_KEEP_MS) s.flashes.shift()
  return s
}

/** Workers that left more than `afterMs` ago are dropped (their avatar has walked out by then). */
export function sweep(s: OfficeState, afterMs = 20_000) {
  for (const [id, w] of s.workers) if (w.endedAt !== null && s.now - w.endedAt > afterMs) s.workers.delete(id)
}
