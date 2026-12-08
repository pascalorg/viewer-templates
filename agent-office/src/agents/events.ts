/* What reaches the office from the agents: one stream of plain events, whatever produced them (the
   simulator, a recorded trace, a bridge reading Claude Code, Codex or OpenTelemetry). Agents never
   say where to walk; the office decides that from what they are doing.

   A worker is one running session or thread: what takes a seat. Its profile says who it is (model,
   vendor, role); a role is free text, with suggested values the office knows how to seat. A task is
   a unit of work with a lifecycle: what gets counted. */

export type Profile = { model?: string; vendor?: string; role?: string; host?: string; tags?: string[] }
export type WorkerStatus = 'idle' | 'working' | 'waiting_human' | 'blocked' | 'offline'
export type Worker = { id: string; name: string; profile: Profile; parentId?: string; status: WorkerStatus }

export type ToolKind = 'read' | 'edit' | 'shell' | 'browser' | 'search' | 'web' | 'mcp' | 'delegate' | 'other'
export type Tool = { name: string; kind: ToolKind; summary?: string }

export type Task = { id: string; workerId: string; startedAt: number; title?: string; branch?: string; parentTaskId?: string; async?: boolean }
export type TaskState = 'working' | 'tool' | 'waiting_human' | 'blocked'
export type Outcome = 'done' | 'failed' | 'cancelled'

/** Task counts: all of them, and per role and per model, so captions survive a reconnect or a seek. */
export type Counts = { started: number; done: number; failed: number; cancelled: number }
export type Stats = { all: Counts; byRole: Record<string, Counts>; byModel: Record<string, Counts> }

/** A worker as a snapshot carries it, so a viewer that connects late sees how long each agent has
    been at it, its counts and its last tool calls. The extra fields are optional. */
export type WorkerSnapshot = Worker & { since?: number; done?: number; failed?: number; ask?: string; tools?: Tool[] }
export type TaskSnapshot = Task & { state?: TaskState; tool?: Tool }

export type OfficeEvent = { v: 1; ts: number; seq: number } & (
  | { type: 'snapshot'; workers: WorkerSnapshot[]; openTasks: TaskSnapshot[]; stats: Stats }
  | { type: 'worker.upsert'; worker: Worker }
  | { type: 'worker.end'; workerId: string }
  | { type: 'task.start'; task: Task }
  | { type: 'task.state'; taskId: string; state: TaskState; tool?: Tool }
  | { type: 'task.end'; taskId: string; outcome: Outcome }
  | { type: 'delegate'; fromWorkerId: string; toWorkerId: string; taskId: string }
  | { type: 'handoff'; fromWorkerId: string; toWorkerId: string; artifact: 'plan' | 'diff' | 'report' }
  | { type: 'human.ping'; workerId: string; summary: string }
)

/** An event as written, before the stream numbers it. */
export type EventBody = OfficeEvent extends infer E ? (E extends OfficeEvent ? Omit<E, 'v' | 'seq'> : never) : never
/** An event as a source makes it, before the clock stamps it. */
export type EventInput = OfficeEvent extends infer E ? (E extends OfficeEvent ? Omit<E, 'v' | 'seq' | 'ts'> : never) : never

export const emptyCounts = (): Counts => ({ started: 0, done: 0, failed: 0, cancelled: 0 })
export const emptyStats = (): Stats => ({ all: emptyCounts(), byRole: {}, byModel: {} })

/** Reads an NDJSON trace: one event per line, blank lines and lines that don't parse skipped. */
export function parseTrace(text: string): OfficeEvent[] {
  const out: OfficeEvent[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as OfficeEvent
      if (e && e.v === 1 && typeof e.ts === 'number' && typeof e.type === 'string') out.push(e)
    } catch {
      // a torn last line, a comment: skip it
    }
  }
  return out.sort((a, b) => a.ts - b.ts || a.seq - b.seq)
}
