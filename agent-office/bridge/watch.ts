import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { applyHook, ClaudeCodeReader, type HookPayload, type SubagentMeta } from './claude-code.ts'
import { CodexReader } from './codex.ts'
import type { Hub } from './hub.ts'
import { type RoleOf, Tracker } from './tracker.ts'

/* Finds the session logs that are being written and follows them. A log counts as live when it
   changed in the last `sinceMs`; the bridge then reads its last megabyte to catch up (quietly) and
   follows what is appended. A session silent for `idleEndMs` walks out; if it writes again it
   comes back. No file is ever written, and only the event fields leave this process. */

export type WatchOptions = {
  claudeDir: string | null
  codexDir: string | null
  sinceMs: number
  idleEndMs: number
  redact: boolean
  roleOf: RoleOf
}

type Reader = ClaudeCodeReader | CodexReader
type Followed = { path: string; offset: number; partial: string; reader: Reader; metaPath?: string; size: number; mtime: number }

const TAIL_BYTES = 1 << 20
const CHUNK = 1 << 20

export class Watcher {
  private followed = new Map<string, Followed>()
  /** Logs let go of, and their time then: not followed again until they change. */
  private dropped = new Map<string, number>()
  /** Claude Code session id → its reader, for hooks. */
  private sessions = new Map<string, ClaudeCodeReader>()
  private hub: Hub
  private opts: WatchOptions
  private timers: ReturnType<typeof setInterval>[] = []

  constructor(hub: Hub, opts: WatchOptions) {
    this.hub = hub
    this.opts = opts
  }

  start() {
    this.scan()
    this.timers.push(setInterval(() => this.poll(), 400), setInterval(() => this.scan(), 3000))
  }

  stop() {
    for (const t of this.timers) clearInterval(t)
  }

  get count() {
    return this.followed.size
  }

  /** A Claude Code hook arrived (`POST /hooks/claude-code`). */
  hook(payload: HookPayload) {
    const reader = payload.session_id ? this.sessions.get(payload.session_id) : undefined
    if (reader) applyHook(reader, payload, this.opts.redact)
  }

  /** Looks for logs that started changing. Cheap: only today's and yesterday's Codex folders. */
  scan(now = Date.now()) {
    const since = now - this.opts.sinceMs
    for (const path of this.candidates(now)) {
      if (this.followed.has(path)) continue
      let st
      try {
        st = statSync(path)
      } catch {
        continue
      }
      if (st.mtimeMs < since || this.dropped.get(path) === st.mtimeMs) continue
      this.dropped.delete(path)
      this.follow(path, st.size, st.mtimeMs)
    }
  }

  /** Reads what was appended to every followed log; ends sessions that have gone quiet. */
  poll(now = Date.now()) {
    for (const f of this.followed.values()) {
      let st
      try {
        st = statSync(f.path)
      } catch {
        this.drop(f, now)
        continue
      }
      if (st.size !== f.size || st.mtimeMs !== f.mtime) {
        f.size = st.size
        f.mtime = st.mtimeMs
        if (st.size < f.offset) f.offset = 0
        this.read(f, st.size)
      }
      if (f.metaPath) this.readMeta(f)
      const quiet = now - Math.max(f.mtime, f.reader.tracker.lastActivity)
      // a finished subagent is let go of after a minute; any session after `idleEndMs` of silence
      if (quiet > this.opts.idleEndMs || (f.reader.tracker.ended && quiet > 60_000)) this.drop(f, now)
    }
  }

  private candidates(now: number): string[] {
    const out: string[] = []
    const { claudeDir, codexDir } = this.opts
    if (claudeDir) {
      for (const project of list(claudeDir)) {
        const dir = join(claudeDir, project)
        for (const name of list(dir)) {
          if (name.endsWith('.jsonl')) out.push(join(dir, name))
          else if (!name.includes('.')) {
            const sub = join(dir, name, 'subagents')
            for (const agent of list(sub)) if (agent.endsWith('.jsonl')) out.push(join(sub, agent))
          }
        }
      }
    }
    if (codexDir) {
      for (const day of [now, now - 86_400_000]) {
        const d = new Date(day)
        const dir = join(codexDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()))
        for (const name of list(dir)) if (name.endsWith('.jsonl')) out.push(join(dir, name))
      }
    }
    return out
  }

  private follow(path: string, size: number, mtime: number) {
    const reader = this.readerFor(path)
    if (!reader) return
    const start = Math.max(0, size - TAIL_BYTES)
    const f: Followed = { path, offset: start, partial: '', reader, size, mtime }
    if (/[\\/]subagents[\\/]/.test(path)) f.metaPath = path.replace(/\.jsonl$/, '.meta.json')
    // a Codex log says who it is only at its top: read that much first
    if (start > 0 && reader instanceof CodexReader) this.head(path, reader)
    // starting mid-file: the first line is torn, skip it
    this.read(f, size, start > 0)
    if (f.metaPath) this.readMeta(f)
    reader.tracker.flush(Date.now() - this.opts.sinceMs)
    this.followed.set(path, f)
  }

  private readerFor(path: string): Reader | null {
    const sink = (e: Parameters<Hub['publish']>[0], ts: number) => this.hub.publish(e, ts)
    const { redact, roleOf } = this.opts
    if (this.opts.codexDir && path.startsWith(this.opts.codexDir)) {
      const id = /([0-9a-f-]{36})\.jsonl$/.exec(path)?.[1] ?? basename(path, '.jsonl')
      return new CodexReader(new Tracker(`cx:${id.slice(0, 13)}`, { host: 'codex', subagent: false }, sink, roleOf), { redact })
    }
    const sub = /[\\/]([^\\/]+)[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/.exec(path)
    if (sub) {
      const [, sessionId, agentId] = sub
      const parentId = `cc:${sessionId!.slice(0, 13)}`
      const tracker = new Tracker(`${parentId}:${agentId!.slice(0, 8)}`, { host: 'claude-code', subagent: true }, sink, roleOf)
      tracker.parentId = parentId
      tracker.onArrive = (ts) => {
        const parentTask = this.sessions.get(sessionId!)?.tracker.task?.id
        if (this.hub.state.workers.has(parentId)) {
          this.hub.publish({ type: 'delegate', fromWorkerId: parentId, toWorkerId: tracker.workerId, taskId: parentTask ?? tracker.task?.id ?? '' }, ts)
        }
      }
      return new ClaudeCodeReader(tracker, { redact, subagent: {} })
    }
    const sessionId = basename(path, '.jsonl')
    const reader = new ClaudeCodeReader(new Tracker(`cc:${sessionId.slice(0, 13)}`, { host: 'claude-code', subagent: false }, sink, roleOf), { redact })
    this.sessions.set(sessionId, reader)
    return reader
  }

  private read(f: Followed, size: number, tornStart = false) {
    if (size <= f.offset) return
    let fd
    try {
      fd = openSync(f.path, 'r')
    } catch {
      return
    }
    try {
      let skip = tornStart
      while (f.offset < size) {
        const len = Math.min(CHUNK, size - f.offset)
        const buf = Buffer.alloc(len)
        const got = readSync(fd, buf, 0, len, f.offset)
        if (got <= 0) break
        f.offset += got
        const lines = (f.partial + buf.toString('utf8', 0, got)).split('\n')
        f.partial = lines.pop() ?? ''
        if (skip) {
          lines.shift()
          skip = false
        }
        for (const line of lines) if (line.trim()) f.reader.line(line)
      }
    } finally {
      closeSync(fd)
    }
  }

  private head(path: string, reader: CodexReader) {
    let fd
    try {
      fd = openSync(path, 'r')
    } catch {
      return
    }
    try {
      const buf = Buffer.alloc(256 * 1024)
      const got = readSync(fd, buf, 0, buf.length, 0)
      const lines = buf.toString('utf8', 0, got).split('\n').slice(0, -1)
      for (const line of lines) if (/^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"(session_meta|turn_context)"/.test(line)) reader.line(line)
    } finally {
      closeSync(fd)
    }
  }

  private readMeta(f: Followed) {
    if (!f.metaPath || !existsSync(f.metaPath) || !(f.reader instanceof ClaudeCodeReader)) return
    try {
      const meta = JSON.parse(readFileSync(f.metaPath, 'utf8')) as SubagentMeta
      f.reader.meta(meta, f.reader.tracker.lastActivity)
      // the meta file only changes when the agent finishes; stop re-reading it once it has
      if (meta.finished) f.metaPath = undefined
    } catch {
      // half-written: next poll
    }
  }

  private drop(f: Followed, now: number) {
    f.reader.tracker.end(now)
    this.followed.delete(f.path)
    if (f.reader instanceof ClaudeCodeReader) {
      const id = basename(f.path, '.jsonl')
      if (this.sessions.get(id) === f.reader) this.sessions.delete(id)
    }
    this.dropped.set(f.path, f.mtime)
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const pad = (n: number) => String(n).padStart(2, '0')
