import { claudeTool, modelName, titleOf, vendorOf } from './names.ts'
import type { Tracker } from './tracker.ts'

/* Claude Code writes one JSON line per message to ~/.claude/projects/<project>/<session>.jsonl, and
   a subagent's messages to <session>/subagents/agent-<id>.jsonl beside a .meta.json. This reads
   those lines into a tracker:
   - a prompt from the human (or another session) starts a task, titled with its first line;
   - each tool call is shown on the desk screen;
   - AskUserQuestion and ExitPlanMode mean it waits for the human, until the answer comes back;
   - a reply that ends the turn ends the task; "[Request interrupted by user]" cancels it.
   What the transcript can't say (a permission prompt, the session closing) comes from hooks. */

type Block = { type?: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
type Line = {
  type?: string
  timestamp?: string
  isMeta?: boolean
  cwd?: string
  gitBranch?: string
  uuid?: string
  agentName?: string
  customTitle?: string
  origin?: { kind?: string }
  message?: { model?: string; content?: string | Block[]; stop_reason?: string | null }
}

/** What a subagent's .meta.json says. */
export type SubagentMeta = { agentType?: string; description?: string; toolUseId?: string; model?: string; finished?: boolean }

const ASKS = new Set(['AskUserQuestion', 'ExitPlanMode'])
const INTERRUPTED = /^\[Request interrupted by user/

export class ClaudeCodeReader {
  readonly tracker: Tracker
  private redact: boolean
  private subagent: boolean
  private asks = new Set<string>()
  private branch?: string
  private named = false
  private modelSeen = false

  constructor(tracker: Tracker, opts: { redact: boolean; subagent?: SubagentMeta }) {
    this.tracker = tracker
    this.redact = opts.redact
    this.subagent = !!opts.subagent
    if (opts.subagent) this.meta(opts.subagent, 0)
  }

  /** A subagent's .meta.json: its type and what it was asked to do. */
  meta(meta: SubagentMeta, ts: number) {
    const name = this.redact ? meta.agentType : (shortName(meta.description) ?? meta.agentType)
    // the meta's model can be an alias ("haiku"): the replies' own model id wins once seen
    const model = this.modelSeen ? {} : { model: modelName(meta.model), vendor: vendorOf(meta.model) }
    this.tracker.identify({ name, facts: { agentType: meta.agentType }, ...model }, ts)
    if (name) this.named = true
    if (meta.finished) this.finish(ts || this.tracker.lastActivity || Date.now())
  }

  /** A subagent handed its result back: its task is done and it leaves. */
  private finish(ts: number) {
    if (!this.subagent || this.tracker.ended) return
    this.tracker.endTask(ts, 'done')
    this.tracker.end(ts)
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
    // names and titles carry no time: they say who it is, not that it did anything
    const stamped = Date.parse(d.timestamp ?? '')
    const ts = Number.isFinite(stamped) ? stamped : 0
    if (d.cwd && !t.facts.folder) {
      const folder = d.cwd.split(/[\\/]/).filter(Boolean).at(-1)
      t.identify({ facts: { folder }, ...(!this.named && !this.redact ? { name: folder } : {}) }, ts)
    }
    if (d.gitBranch && d.gitBranch !== 'HEAD') this.branch = d.gitBranch

    switch (d.type) {
      case 'agent-name':
      case 'custom-title': {
        const title = d.agentName ?? d.customTitle
        if (title && !this.subagent) {
          this.named = true
          t.identify({ facts: { title }, ...(this.redact ? {} : { name: shortName(title) }) }, ts)
        }
        return
      }
      case 'user':
        return this.user(d, ts || Date.now())
      case 'assistant':
        return this.assistant(d, ts || Date.now())
    }
  }

  private user(d: Line, ts: number) {
    if (d.isMeta) return
    const t = this.tracker
    const content = d.message?.content
    const blocks: Block[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
    const results = blocks.filter((b) => b.type === 'tool_result')
    if (results.length) {
      for (const r of results) {
        if (r.tool_use_id && this.asks.delete(r.tool_use_id)) t.resume(ts)
        if (INTERRUPTED.test(textOf(r.content))) return t.endTask(ts, 'cancelled')
      }
      // a permission prompt (from a hook) was answered
      if (t.status === 'waiting_human' && !this.asks.size) t.resume(ts)
      return
    }
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n')
    if (!text.trim()) return
    if (INTERRUPTED.test(text.trim())) return t.endTask(ts, 'cancelled')
    const kind = d.origin?.kind ?? 'human'
    // a message while it works steers the same task; one between turns starts the next
    if (t.task) return t.resume(ts)
    const assigned = kind === 'human' || kind === 'peer'
    t.startTask(ts, {
      key: d.uuid ?? String(ts),
      ...(assigned && !this.redact ? { title: titleOf(text) } : {}),
      ...(this.branch && !this.redact ? { branch: this.branch } : {}),
    })
  }

  private assistant(d: Line, ts: number) {
    const t = this.tracker
    const model = d.message?.model
    if (model && !model.startsWith('<')) {
      this.modelSeen = true
      t.identify({ model: modelName(model), vendor: vendorOf(model) }, ts)
    }
    const blocks = Array.isArray(d.message?.content) ? d.message!.content : []
    let called = false
    for (const b of blocks) {
      if (b.type !== 'tool_use' || !b.name) continue
      called = true
      if (b.name === 'SubagentHandback') return this.finish(ts)
      t.tool(ts, claudeTool(b.name, b.input ?? {}, this.redact))
      if (ASKS.has(b.name) && b.id) {
        this.asks.add(b.id)
        t.waiting(ts, this.askOf(b))
      }
    }
    if (!called && d.message?.stop_reason === 'end_turn') {
      t.endTask(ts, 'done')
      // a subagent is done when its turn is
      if (this.subagent) t.end(ts)
    }
  }

  private askOf(b: Block): string {
    if (b.name === 'ExitPlanMode') return 'Has a plan for you to approve'
    if (this.redact) return 'Has a question for you'
    const questions = (b.input?.questions as { question?: string }[] | undefined) ?? []
    return titleOf(questions[0]?.question ?? '', 120) ?? 'Has a question for you'
  }
}

/** A Claude Code hook's payload (sent by `curl` from the hook command): what transcripts can't tell. */
export type HookPayload = { hook_event_name?: string; session_id?: string; message?: string; notification_type?: string; tool_name?: string }

export function applyHook(reader: ClaudeCodeReader, hook: HookPayload, redact: boolean, now = Date.now()) {
  const t = reader.tracker
  switch (hook.hook_event_name) {
    case 'Notification': {
      const message = hook.message ?? ''
      // "Claude is waiting for your input" is just idle; permission prompts are what block it
      if (hook.notification_type === 'idle_prompt' || /waiting for your input/i.test(message)) return
      t.waiting(now, redact || !message ? 'Needs your permission' : message)
      return
    }
    case 'PermissionRequest':
      t.waiting(now, redact || !hook.tool_name ? 'Needs your permission' : `Wants to use ${hook.tool_name}`)
      return
    case 'PreToolUse':
    case 'PostToolUse':
    case 'UserPromptSubmit':
      t.resume(now)
      return
    case 'Stop':
      t.endTask(now, 'done')
      return
    case 'SessionEnd':
      t.end(now)
      return
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n')
  return ''
}

function shortName(s: string | undefined, max = 40) {
  if (!s) return undefined
  const line = s.trim().split(/\r?\n/)[0]!
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}
