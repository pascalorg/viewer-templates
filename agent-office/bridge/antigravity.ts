import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Tool, ToolKind } from '../src/agents/events.ts'
import type { Hub } from './hub.ts'
import { modelName, programOf, titleOf } from './names.ts'
import { type RoleOf, Tracker } from './tracker.ts'

/* Antigravity keeps its conversations in SQLite, not in log files:

   <root>/conversations/<id>.db       the steps: 14 a prompt, 15 a model turn, 132 a tool call (a
                                      protobuf holding the call id, the tool's name and its JSON
                                      arguments); a step's status is 3 once done, 7 while a tool
                                      waits for the user's approval, 8 while the model generates
   <root>/presence/<id>.lock          held by the agy process while the conversation is open
   <root>/conversation_summaries.db   a row per conversation (prompt, workspaces); only a hint: it
                                      can say IDLE while a run is still going

   Roots: ~/.gemini/antigravity-cli (the `agy` CLI) and ~/.gemini/antigravity (the app). So: a
   conversation whose database changed lately and whose lock is held is here; it works while
   steps come or its last step is unfinished, waits when a tool waits for approval, and is idle
   once its last step is the model's finished reply. When the lock is let go (an `agy -p` run
   ends, a session closes), it walks out. Everything is opened read-only. */

export type AntigravityOptions = {
  roots: string[]
  sinceMs: number
  idleEndMs: number
  redact: boolean
  roleOf: RoleOf
  /** Which lock files a process holds (tests replace it; the default asks `lsof`). */
  heldLocks?: (paths: string[]) => Promise<Set<string>>
}

type Step = { idx: number; step_type: number; status: number; step_payload: Uint8Array | null }
type Summary = { preview: string; title: string; workspace_uris: string; parent_conversation_id: string }

type Followed = {
  id: string
  root: string
  tracker: Tracker
  lastIdx: number
  /** The newest step, as last read. */
  newest: Step | null
  mtime: number
  /** When steps last came (ms). */
  movedAt: number
  modelRead: boolean
}

export const STEP = { prompt: 14, model: 15, tool: 132 } as const
export const STATUS = { done: 3, waiting: 7 } as const
/** With its last step the model's finished reply and nothing new for this long, a turn is over. */
const SETTLE_MS = 15_000

export class AntigravityWatcher {
  private hub: Hub
  private opts: AntigravityOptions
  private followed = new Map<string, Followed>()
  /** Databases seen finished, by their time then: not followed again until they change. */
  private finished = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false

  constructor(hub: Hub, opts: AntigravityOptions) {
    this.hub = hub
    this.opts = opts
  }

  start() {
    void this.poll()
    this.timer = setInterval(() => void this.poll(), 1500)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
  }

  get count() {
    return this.followed.size
  }

  async poll(now = Date.now()) {
    if (this.busy) return
    this.busy = true
    try {
      // conversations that changed lately, not yet followed
      const fresh: { id: string; root: string; mtime: number }[] = []
      for (const root of this.opts.roots) {
        const dir = join(root, 'conversations')
        for (const name of list(dir)) {
          if (!name.endsWith('.db')) continue
          const id = name.slice(0, -3)
          if (this.followed.has(id)) continue
          const mtime = mtimeOf(join(dir, name))
          if (mtime < now - this.opts.sinceMs || this.finished.get(id) === mtime) continue
          fresh.push({ id, root, mtime })
        }
      }
      const locks = [...fresh.map((c) => lockOf(c.root, c.id)), ...[...this.followed.values()].map((f) => lockOf(f.root, f.id))]
      const held = locks.length ? await (this.opts.heldLocks ?? lsofHeld)(locks) : new Set<string>()

      for (const c of fresh) {
        if (!held.has(lockOf(c.root, c.id))) {
          // finished before the bridge saw it
          this.finished.set(c.id, c.mtime)
          continue
        }
        const f = this.follow(c.id, c.root)
        this.read(f, now)
        f.tracker.flush(now - this.opts.sinceMs)
      }
      for (const f of [...this.followed.values()]) {
        if (!held.has(lockOf(f.root, f.id))) {
          // the process let go: an `agy -p` run is over, or the session closed
          this.read(f, now)
          f.tracker.endTask(Math.max(f.movedAt, f.tracker.lastActivity), 'done')
          this.drop(f, now)
          continue
        }
        this.read(f, now)
        this.judge(f, now)
        if (!f.tracker.task && now - f.tracker.lastActivity > this.opts.idleEndMs) this.drop(f, now)
      }
    } finally {
      this.busy = false
    }
  }

  private follow(id: string, root: string): Followed {
    const sink = (e: Parameters<Hub['publish']>[0], ts: number) => this.hub.publish(e, ts)
    const summary = summaryOf(root, id)
    const folder = summary ? workspaceOf(summary.workspace_uris) : undefined
    const subagent = !!summary?.parent_conversation_id
    const tracker = new Tracker(`ag:${id.slice(0, 13)}`, { host: 'antigravity', subagent, ...(folder ? { folder } : {}) }, sink, this.opts.roleOf)
    if (summary?.parent_conversation_id) tracker.parentId = `ag:${summary.parent_conversation_id.slice(0, 13)}`
    const name = this.opts.redact ? (folder ?? 'Antigravity') : (summary?.title ? titleOf(summary.title, 40) : undefined) ?? folder ?? 'Antigravity'
    tracker.identify({ name, vendor: 'google' }, 0)
    const f: Followed = { id, root, tracker, lastIdx: -1, newest: null, mtime: 0, movedAt: 0, modelRead: false }
    this.followed.set(id, f)
    return f
  }

  /** Reads the steps added since last time, if the database changed. */
  private read(f: Followed, now: number) {
    const path = join(f.root, 'conversations', `${f.id}.db`)
    const mtime = mtimeOf(path)
    if (!mtime || (mtime === f.mtime && f.newest)) return
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(path, { readOnly: true })
      const t = f.tracker
      if (!f.modelRead) {
        const model = modelOf(db)
        if (model) {
          t.identify({ model: modelName(model), vendor: /claude/.test(model) ? 'anthropic' : /gpt/.test(model) ? 'openai' : 'google' }, 0)
          f.modelRead = true
        }
      }
      if (!t.facts.folder) {
        const folder = folderOf(db)
        if (folder) t.identify({ facts: { folder }, ...(this.opts.redact || t.name !== 'Antigravity' ? {} : { name: folder }) }, 0)
      }
      // new steps, and the newest again: its status changes as it runs
      const steps = db.prepare('select idx, step_type, status, step_payload from steps where idx > ? or idx = (select max(idx) from steps) order by idx').all(f.lastIdx) as Step[]
      // steps carry no time we can read: they are stamped with the database's
      const ts = Math.min(mtime, now)
      for (const s of steps) {
        if (s.idx <= f.lastIdx) continue
        f.lastIdx = s.idx
        f.movedAt = ts
        if (s.step_type === STEP.prompt) {
          const text = promptOf(s.step_payload) ?? summaryOf(f.root, f.id)?.preview ?? ''
          const title = this.opts.redact ? undefined : titleOf(text.replace(/^\/\w+\s+/, ''))
          if (title) t.identify({ facts: { title } }, 0)
          t.startTask(ts, { key: String(s.idx), ...(title ? { title } : {}) })
        } else if (s.step_type === STEP.tool) {
          const tool = toolOf(s.step_payload, this.opts.redact)
          if (tool) t.tool(ts, tool)
        } else if (!t.task) {
          t.startTask(ts, { key: String(s.idx) })
        }
      }
      f.newest = steps.at(-1) ?? f.newest
      f.mtime = mtime
    } catch {
      // being written, or locked for a moment: next poll
    } finally {
      db?.close()
    }
  }

  /** Working, waiting for approval, or done with its turn. */
  private judge(f: Followed, now: number) {
    const t = f.tracker
    const s = f.newest
    if (!s) return
    if (s.status === STATUS.waiting) return t.waiting(now, 'Needs your approval')
    if (t.status === 'waiting_human') t.resume(now)
    if (t.task && s.step_type === STEP.model && s.status === STATUS.done && now - f.movedAt > SETTLE_MS) t.endTask(f.movedAt, 'done')
  }

  private drop(f: Followed, now: number) {
    f.tracker.end(now)
    this.followed.delete(f.id)
    this.finished.set(f.id, f.mtime)
  }
}

const lockOf = (root: string, id: string) => join(root, 'presence', `${id}.lock`)

function list(dir: string) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** The database's last change, its write-ahead log included. */
function mtimeOf(path: string) {
  let t = 0
  for (const p of [path, `${path}-wal`]) {
    try {
      t = Math.max(t, statSync(p).mtimeMs)
    } catch {
      // no log
    }
  }
  return t
}

function summaryOf(root: string, id: string): Summary | null {
  const path = join(root, 'conversation_summaries.db')
  if (!existsSync(path)) return null
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return (db.prepare('select preview, title, workspace_uris, parent_conversation_id from conversation_summaries where conversation_id = ?').get(id) as Summary | undefined) ?? null
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/** The workspace the agent works in: the first that isn't a notes folder under ~/.claude. */
export function workspaceOf(uris: string): string | undefined {
  let list: string[] = []
  try {
    list = JSON.parse(uris) as string[]
  } catch {
    return undefined
  }
  const paths = list.map((u) => decodeURIComponent(u.replace(/^file:\/\//, '')))
  const pick = paths.find((p) => !/[\\/]\.claude[\\/]projects[\\/]/.test(p)) ?? paths[0]
  return pick?.split(/[\\/]/).filter(Boolean).at(-1)
}

/** The strings in a protobuf, in order, nested messages included: enough to find a tool's name
    and arguments, or a prompt. Reads the wire format without a schema: a length-delimited field
    that is printable UTF-8 is a string, anything else is tried as a message. */
export function strings(payload: Uint8Array | null): string[] {
  const out: string[] = []
  if (payload) walk(payload, 0, out)
  return out
}

const decoder = new TextDecoder('utf-8', { fatal: true })

function walk(buf: Uint8Array, depth: number, out: string[]) {
  let i = 0
  while (i < buf.length) {
    const key = varint(buf, i)
    if (!key) return
    i = key.next
    const wire = key.value & 7
    if (wire === 0) {
      const v = varint(buf, i)
      if (!v) return
      i = v.next
    } else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const len = varint(buf, i)
      if (!len || len.next + len.value > buf.length) return
      const sub = buf.subarray(len.next, len.next + len.value)
      i = len.next + len.value
      const text = asText(sub)
      if (text !== null) {
        if (text.length >= 3) out.push(text)
      } else if (depth < 12) walk(sub, depth + 1, out)
    } else return
  }
}

function varint(buf: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0
  let shift = 0
  for (let i = at; i < buf.length && shift < 49; i++) {
    value += (buf[i]! & 0x7f) * 2 ** shift
    if (!(buf[i]! & 0x80)) return { value, next: i + 1 }
    shift += 7
  }
  return null
}

function asText(bytes: Uint8Array): string | null {
  if (!bytes.length) return null
  try {
    const text = decoder.decode(bytes)
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? null : text
  } catch {
    return null
  }
}

export function toolOf(payload: Uint8Array | null, redact: boolean): Tool | null {
  const parts = strings(payload)
  const at = parts.findIndex((p) => /^call_/.test(p))
  const name = at >= 0 ? parts[at + 1]?.match(/^[a-z][a-z0-9_]*$/)?.[0] : undefined
  if (!name) return null
  const kind = antigravityKind(name)
  if (redact) return { name, kind }
  const args = Object.fromEntries([...(parts[at + 2] ?? '').matchAll(/"(\w+)":"((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1]!, m[2]!.replace(/\\(.)/g, '$1')]))
  let summary: string | undefined
  if (kind === 'shell') summary = args.toolSummary?.slice(0, 60) || (args.CommandLine ? programOf(args.CommandLine) : undefined)
  else if (kind === 'read' || kind === 'edit') summary = (args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.File)?.split(/[\\/]/).filter(Boolean).at(-1)
  else if (kind === 'search') summary = (args.Query ?? args.Pattern)?.slice(0, 40)
  else if (kind === 'web') summary = args.Url ? safeHost(args.Url) : args.Query?.slice(0, 40)
  return summary ? { name, kind, summary } : { name, kind }
}

/** A prompt step's text: its first string with words in it. */
function promptOf(payload: Uint8Array | null): string | undefined {
  return strings(payload).find((s) => /\s/.test(s.trim()) && !/^[\w$"]*\$[0-9a-f-]{36}/.test(s) && s.trim().length > 3)?.trim()
}

function antigravityKind(name: string): ToolKind {
  if (/^(read_file|view_file|view_file_outline|view_code_item|list_dir|read_resource)$/.test(name)) return 'read'
  if (/write|replace|edit|create_file|delete_file|patch/.test(name)) return 'edit'
  if (/command|terminal|shell/.test(name)) return 'shell'
  if (/search|grep|find/.test(name) && !/web/.test(name)) return 'search'
  if (/url|web/.test(name)) return 'web'
  if (/browser/.test(name)) return 'browser'
  if (/subagent|delegate|invoke_agent/.test(name)) return 'delegate'
  if (/mcp/.test(name)) return 'mcp'
  return 'other'
}

function modelOf(db: DatabaseSync): string | undefined {
  try {
    const rows = db.prepare('select data from gen_metadata order by idx desc limit 3').all() as { data: Uint8Array | null }[]
    for (const r of rows) {
      const m = strings(r.data).find((s) => /^(gemini|claude|gpt)-[\w.-]+$/.test(s))
      if (m) return m
    }
  } catch {
    // an older format
  }
  return undefined
}

/** The workspace named in the conversation's own metadata, when the summary has none. */
function folderOf(db: DatabaseSync): string | undefined {
  try {
    const row = db.prepare("select data from trajectory_metadata_blob where id = 'main'").get() as { data: Uint8Array | null } | undefined
    const uri = strings(row?.data ?? null).map((s) => /file:\/\/(\/[^\s"]+)/.exec(s)?.[1]).find(Boolean)
    return uri ? decodeURIComponent(uri).split('/').filter(Boolean).at(-1) : undefined
  } catch {
    return undefined
  }
}

function safeHost(url: string) {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

/** Which of these lock files some process has open, from one `lsof` call. */
function lsofHeld(paths: string[]): Promise<Set<string>> {
  const existing = paths.filter((p) => existsSync(p))
  if (!existing.length) return Promise.resolve(new Set())
  return new Promise((resolve) => {
    execFile('lsof', ['-F', 'n', '--', ...existing], { timeout: 3000 }, (_err, out) => {
      // lsof exits 1 when some files are open by nobody: the output still lists the others
      resolve(new Set(String(out ?? '').split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1))))
    })
  })
}
