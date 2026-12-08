import { codexTool, modelName, titleOf, vendorOf } from './names.ts'
import type { Tracker } from './tracker.ts'

/* Codex writes each session to ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl. A turn
   runs from `task_started` to `task_complete` (or `turn_aborted`); the user's message, the model's
   tool calls (`exec`, `shell`, `apply_patch`, MCP tools) and approval requests come in between. */

type Payload = {
  type?: string
  id?: string
  cwd?: string
  originator?: string
  source?: unknown
  git?: { branch?: string }
  model?: string
  role?: string
  name?: string
  input?: unknown
  arguments?: unknown
  action?: unknown
  content?: { type?: string; text?: string }[]
  message?: string
  turn_id?: string
  reason?: string
  item?: { type?: string; command?: string[]; content?: { text?: string }[]; changes?: Record<string, unknown> | { path?: string }[]; server?: string; tool?: string; query?: string }
}
type Line = { timestamp?: string; type?: string; payload?: Payload }

export class CodexReader {
  readonly tracker: Tracker
  private redact: boolean
  private branch?: string
  /** A turn has started; the task opens with the user's message, which comes just after. */
  private pending: { ts: number; key: string } | null = null
  /** A `codex exec` run does one job and exits: it leaves when its turn ends. */
  private oneShot = false
  /** Newer Codex reports each finished item (`item_completed`): read those, not the raw calls. */
  private items = false

  constructor(tracker: Tracker, opts: { redact: boolean }) {
    this.tracker = tracker
    this.redact = opts.redact
  }

  line(text: string) {
    let d: Line
    try {
      d = JSON.parse(text)
    } catch {
      return
    }
    if (d && typeof d === 'object') this.record(d)
  }

  record(d: Line) {
    const t = this.tracker
    const p = d.payload ?? {}
    const stamped = Date.parse(d.timestamp ?? '')
    const ts = Number.isFinite(stamped) ? stamped : t.lastActivity || Date.now()
    switch (d.type) {
      case 'session_meta': {
        const folder = p.cwd?.split(/[\\/]/).filter(Boolean).at(-1)
        if (p.git?.branch) this.branch = p.git.branch
        this.oneShot = p.originator === 'codex_exec' || p.source === 'exec'
        t.identify({ facts: { folder }, ...(this.redact ? {} : { name: folder }) }, ts)
        return
      }
      case 'turn_context':
        if (p.model) t.identify({ model: modelName(p.model), vendor: vendorOf(p.model) ?? 'openai' }, ts)
        return
      case 'event_msg':
        return this.event(p, ts)
      case 'response_item':
        return this.item(p, ts)
    }
  }

  private event(p: Payload, ts: number) {
    const t = this.tracker
    switch (p.type) {
      case 'task_started':
        if (t.task) t.endTask(ts, 'done')
        this.pending = { ts, key: p.turn_id ?? String(ts) }
        return
      case 'user_message':
        return this.items ? undefined : this.prompt(p.message ?? '', ts)
      case 'item_completed':
        return this.completed(p.item ?? {}, ts)
      case 'task_complete':
        this.open(ts)
        t.endTask(ts, 'done')
        if (this.oneShot) t.end(ts)
        return
      case 'turn_aborted':
        this.pending = null
        t.endTask(ts, 'cancelled')
        if (this.oneShot) t.end(ts)
        return
      case 'exec_approval_request':
      case 'apply_patch_approval_request':
      case 'request_permissions':
        this.open(ts)
        return t.waiting(ts, 'Needs your approval')
      case 'request_user_input':
        this.open(ts)
        return t.waiting(ts, 'Has a question for you')
    }
  }

  private item(p: Payload, ts: number) {
    const t = this.tracker
    switch (p.type) {
      case 'message':
        if (p.role === 'user' && !this.items) return this.prompt((p.content ?? []).map((c) => c.text ?? '').join('\n'), ts)
        return
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call':
        if (this.items) return
        this.open(ts)
        return t.tool(ts, codexTool(p.name ?? 'shell', p.input ?? p.arguments ?? p.action, this.redact))
      case 'function_call_output':
      case 'custom_tool_call_output':
        return t.resume(ts)
    }
  }

  private completed(item: NonNullable<Payload['item']>, ts: number) {
    const t = this.tracker
    switch (item.type) {
      case 'UserMessage':
        this.items = true
        return this.prompt((item.content ?? []).map((c) => c.text ?? '').join('\n'), ts)
      case 'CommandExecution':
        this.items = true
        this.open(ts)
        return t.tool(ts, codexTool('shell', { command: item.command ?? [] }, this.redact))
      case 'FileChange': {
        this.items = true
        this.open(ts)
        const changes = item.changes ?? {}
        const first = Array.isArray(changes) ? changes[0]?.path : Object.keys(changes)[0]
        return t.tool(ts, codexTool('apply_patch', first ? `*** Update File: ${first}` : '', this.redact))
      }
      case 'McpToolCall':
        this.items = true
        this.open(ts)
        return t.tool(ts, { name: [item.server, item.tool].filter(Boolean).join(' · ') || 'mcp', kind: 'mcp' })
      case 'WebSearch':
        this.items = true
        this.open(ts)
        return t.tool(ts, this.redact || !item.query ? { name: 'web search', kind: 'web' } : { name: 'web search', kind: 'web', summary: item.query.slice(0, 40) })
    }
  }

  /** The user's message: the title of the turn that just started. Context blocks are skipped. */
  private prompt(text: string, ts: number) {
    const trimmed = text.trim()
    if (!trimmed || /^<(environment_context|user_instructions|permissions)/.test(trimmed) || /^# AGENTS\.md|<INSTRUCTIONS>/.test(trimmed)) return
    if (!this.pending) return this.tracker.resume(ts)
    this.open(ts, titleOf(trimmed))
  }

  private open(ts: number, title?: string) {
    if (!this.pending) return
    const { ts: startedAt, key } = this.pending
    this.pending = null
    this.tracker.startTask(Math.min(startedAt, ts), {
      key,
      ...(title && !this.redact ? { title } : {}),
      ...(this.branch && !this.redact ? { branch: this.branch } : {}),
    })
  }
}
