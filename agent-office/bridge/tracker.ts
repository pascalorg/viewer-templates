import type { EventInput, Outcome, Profile, Tool, WorkerStatus } from '../src/agents/events.ts'

/* One worker as an adapter sees it: who it is, whether it has a task open, its last tool calls.
   Adapters call the verbs (startTask, tool, waiting, endTask, end); the tracker turns them into
   office events, and keeps the worker's state so that nothing is emitted twice.

   A tracker starts quiet: while an adapter reads the end of a log to catch up, nothing goes out.
   `flush()` then announces the worker as it is now (seated and working, or idle), so a bridge
   started mid-session doesn't replay hours of history into the counts. */

export type Sink = (event: EventInput, ts: number) => void

/** What a role rule can look at. */
export type Facts = { host: string; folder?: string; title?: string; agentType?: string; model?: string; subagent: boolean }
export type RoleOf = (facts: Facts) => string

type OpenTask = { id: string; startedAt: number; title?: string; branch?: string; parentTaskId?: string }

const KEEP_TOOLS = 4

export class Tracker {
  readonly workerId: string
  name = ''
  facts: Facts
  parentId?: string
  status: WorkerStatus = 'idle'
  task: OpenTask | null = null
  ask: string | null = null
  /** When the log last said anything (ms). */
  lastActivity = 0
  ended = false
  private model?: string
  private vendor?: string
  private role = ''
  private tools: Tool[] = []
  private quiet = true
  private catchingUp = false
  private announced = false
  private taskCount = 0
  private sink: Sink
  private roleOf: RoleOf
  /** Called once each time the worker walks in (live, not on catch-up): a delegation arc, say. */
  onArrive: ((ts: number) => void) | null = null

  constructor(workerId: string, facts: Facts, sink: Sink, roleOf: RoleOf) {
    this.workerId = workerId
    this.facts = facts
    this.sink = sink
    this.roleOf = roleOf
  }

  /** Name, model and the facts roles are matched on. Re-announces the worker if they changed. */
  identify(patch: { name?: string; model?: string; vendor?: string; facts?: Partial<Facts>; parentId?: string }, ts: number) {
    let changed = false
    if (patch.name && patch.name !== this.name) {
      this.name = patch.name
      changed = true
    }
    if (patch.model && patch.model !== this.model) {
      this.model = patch.model
      this.facts = { ...this.facts, model: patch.model }
      changed = true
    }
    if (patch.vendor && patch.vendor !== this.vendor) {
      this.vendor = patch.vendor
      changed = true
    }
    if (patch.parentId && patch.parentId !== this.parentId) {
      this.parentId = patch.parentId
      changed = true
    }
    if (patch.facts) {
      const next = { ...this.facts, ...patch.facts }
      if (JSON.stringify(next) !== JSON.stringify(this.facts)) {
        this.facts = next
        changed = true
      }
    }
    // `ts` is 0 for a line without a time: it changes who it is, not when it last did something
    if (ts) this.touch(ts)
    if (changed && this.announced) this.upsert(ts || this.lastActivity || Date.now())
  }

  startTask(ts: number, task: { key: string; title?: string; branch?: string; parentTaskId?: string }) {
    if (this.task) this.endTask(ts, 'done')
    this.wake(ts)
    this.task = { id: `${this.workerId}:${task.key}`, startedAt: ts, title: task.title, branch: task.branch, parentTaskId: task.parentTaskId }
    this.taskCount++
    this.tools = []
    this.ask = null
    this.status = 'working'
    this.touch(ts)
    if (!this.quiet) this.emit({ type: 'task.start', task: { ...this.task, workerId: this.workerId } }, ts)
  }

  /** A tool call. Opens a task first if the log came in mid-turn. */
  tool(ts: number, tool: Tool) {
    if (!this.task) this.startTask(ts, { key: `t${ts}` })
    this.tools.push(tool)
    if (this.tools.length > KEEP_TOOLS) this.tools.shift()
    this.status = 'working'
    this.ask = null
    this.touch(ts)
    if (!this.quiet) this.emit({ type: 'task.state', taskId: this.task!.id, state: 'tool', tool }, ts)
  }

  /** It stopped to ask the human something (a question, a plan to approve, a permission). */
  waiting(ts: number, summary: string) {
    if (!this.task) this.startTask(ts, { key: `t${ts}` })
    if (this.status === 'waiting_human' && this.ask === summary) return
    this.status = 'waiting_human'
    this.ask = summary
    this.touch(ts)
    if (!this.quiet) {
      this.emit({ type: 'task.state', taskId: this.task!.id, state: 'waiting_human' }, ts)
      this.emit({ type: 'human.ping', workerId: this.workerId, summary }, ts)
    }
  }

  /** The human answered: back to work. */
  resume(ts: number) {
    this.touch(ts)
    if (this.status !== 'waiting_human' || !this.task) return
    this.status = 'working'
    this.ask = null
    if (!this.quiet) this.emit({ type: 'task.state', taskId: this.task.id, state: 'working' }, ts)
  }

  endTask(ts: number, outcome: Outcome) {
    this.touch(ts)
    if (!this.task) return
    const id = this.task.id
    this.task = null
    this.ask = null
    this.status = 'idle'
    if (!this.quiet) this.emit({ type: 'task.end', taskId: id, outcome }, ts)
  }

  /** The session is over (it said so, or it has been silent too long): it walks out. */
  end(ts: number) {
    if (this.ended) return
    if (this.task) this.endTask(ts, 'cancelled')
    this.ended = true
    this.status = 'offline'
    if (!this.quiet && this.announced) this.emit({ type: 'worker.end', workerId: this.workerId }, ts)
    this.announced = false
  }

  /** Ends the catch-up: announces the worker as it is now, unless it has already gone or did
      nothing since `liveAfter` (a log can change without the agent doing anything: a fork, a title). */
  flush(liveAfter = 0) {
    if (!this.quiet) return
    if (this.lastActivity < liveAfter) {
      this.quiet = false
      this.ended = true
      return
    }
    this.quiet = false
    if (this.ended || !this.lastActivity) return
    this.catchingUp = true
    if (this.task) {
      this.upsert(this.task.startedAt, 'working')
      this.emit({ type: 'task.start', task: { ...this.task, workerId: this.workerId } }, this.task.startedAt)
      for (const tool of this.tools) this.emit({ type: 'task.state', taskId: this.task.id, state: 'tool', tool }, this.lastActivity)
      if (this.ask) {
        this.emit({ type: 'task.state', taskId: this.task.id, state: 'waiting_human' }, this.lastActivity)
        this.emit({ type: 'human.ping', workerId: this.workerId, summary: this.ask }, this.lastActivity)
      }
    } else {
      this.upsert(this.lastActivity, 'idle')
    }
    this.catchingUp = false
  }

  get live() {
    return !this.quiet
  }

  get tasksSeen() {
    return this.taskCount
  }

  private touch(ts: number) {
    if (ts > this.lastActivity) this.lastActivity = ts
  }

  /** Something happened after it ended: it is back. */
  private wake(ts: number) {
    if (!this.ended) return
    this.ended = false
    this.status = 'idle'
    void ts
  }

  private emit(event: EventInput, ts: number) {
    if (!this.announced && event.type !== 'worker.upsert') this.upsert(ts)
    this.sink(event, ts)
  }

  private upsert(ts: number, status: WorkerStatus = this.status) {
    const first = !this.announced
    this.announced = true
    this.role = this.roleOf(this.facts)
    const profile: Profile = { host: this.facts.host, role: this.role }
    if (this.model) profile.model = this.model
    if (this.vendor) profile.vendor = this.vendor
    this.sink({ type: 'worker.upsert', worker: { id: this.workerId, name: this.name || this.workerId, profile, status, ...(this.parentId ? { parentId: this.parentId } : {}) } }, ts)
    if (first && this.onArrive && !this.quiet && !this.catchingUp) this.onArrive(ts)
  }
}
