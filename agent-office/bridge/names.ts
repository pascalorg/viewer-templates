import type { Tool, ToolKind } from '../src/agents/events.ts'

/* Small readers shared by the adapters: a model id made readable, what kind of tool a call is and
   a one-line summary of it, the first line of a prompt as a task title. Summaries stay short and
   leave out paths and raw commands: a desk screen shows a file's name or a command's description,
   never its arguments. */

/** "claude-opus-5-5" → "Opus 5.5", "claude-haiku-4-5-20251001" → "Haiku 4.5", "gpt-6-astra" → "GPT-6 Astra". */
export function modelName(id: string | undefined): string | undefined {
  if (!id || id.startsWith('<')) return undefined
  const bare = id.replace(/^(?:anthropic|openai|google)[./]/, '').replace(/\[.*\]$/, '')
  if (/^(opus|sonnet|haiku|fable)$/i.test(bare)) return cap(bare.toLowerCase())
  let m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(bare)
  if (m) return `${cap(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  m = /^claude-(\d+)(?:-(\d))?-([a-z]+)/.exec(bare)
  if (m) return `${cap(m[3]!)} ${m[1]}${m[2] ? `.${m[2]}` : ''}`
  m = /^gpt-([\d.]+[a-z]?)(?:-(.+))?$/.exec(bare)
  if (m) return `GPT-${m[1]}${m[2] ? ` ${m[2].split('-').map(cap).join(' ')}` : ''}`
  m = /^gemini-([\d.]+)(?:-(.+))?$/.exec(bare)
  if (m) return `Gemini ${m[1]}${m[2] ? ` ${m[2].split('-').map(cap).join(' ')}` : ''}`
  return bare
}

export function vendorOf(model: string | undefined): string | undefined {
  if (!model) return undefined
  if (/claude|opus|sonnet|haiku|fable/i.test(model)) return 'anthropic'
  if (/gpt|^o\d|codex/i.test(model)) return 'openai'
  if (/gemini/i.test(model)) return 'google'
  return undefined
}

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

/** The first line of a prompt, without markup, at most `max` characters. */
export function titleOf(text: string, max = 80): string | undefined {
  const command = /<command-name>\/?([^<]+)<\/command-name>/.exec(text)
  if (command) return `/${command[1]!.trim()}`
  const plain = text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ').replace(/<[^>]+>/g, ' ')
  // markdown's heading and quote marks are not part of the title
  const first = plain.split(/\r?\n/).map((l) => l.trim().replace(/^(?:#{1,6}|>)\s+/, '')).find(Boolean)
  if (!first) return undefined
  // a path shows as its file name
  const line = first.replace(/(?:~|\.{0,2})?\/(?:[\w.@-]+\/)+([\w.@-]+)/g, '$1')
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

const base = (p: unknown) => (typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).at(-1) : undefined)
const short = (s: unknown, max = 60) => {
  if (typeof s !== 'string' || !s.trim()) return undefined
  const line = s.trim().split(/\r?\n/)[0]!
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
const host = (u: unknown) => {
  try {
    return typeof u === 'string' ? new URL(u).host : undefined
  } catch {
    return undefined
  }
}

/** A Claude Code tool call as the office shows it. `redact` keeps only the tool's name. */
export function claudeTool(name: string, input: Record<string, unknown>, redact: boolean): Tool {
  const kind = claudeToolKind(name)
  const label = name.startsWith('mcp__') ? name.split('__').slice(1).join(' · ').replace(/^Claude_/, '') : name
  if (redact) return { name: label, kind }
  let summary: string | undefined
  switch (kind) {
    case 'read':
    case 'edit':
      summary = base(input.file_path ?? input.notebook_path ?? input.path)
      break
    case 'shell':
      // the call's own description; a bare command shows only its program
      summary = short(input.description) ?? (typeof input.command === 'string' ? programOf(input.command) : undefined)
      break
    case 'search':
      summary = short(input.pattern ?? input.query, 40)
      break
    case 'web':
      summary = host(input.url) ?? short(input.query, 40)
      break
    case 'delegate':
      summary = short(input.description ?? input.title, 50)
      break
    case 'browser':
      summary = host(input.url) ?? short(input.action, 30)
      break
    default:
      summary = undefined
  }
  return summary ? { name: label, kind, summary } : { name: label, kind }
}

export function claudeToolKind(name: string): ToolKind {
  if (/^(Read|NotebookRead|LS)$/.test(name)) return 'read'
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return 'edit'
  if (/^(Bash|BashOutput|KillShell|KillBash|Monitor|PowerShell)$/.test(name)) return 'shell'
  if (/^(Grep|Glob|ToolSearch|LSP)$/.test(name)) return 'search'
  if (/^(WebFetch|WebSearch)$/.test(name)) return 'web'
  if (/^(Agent|Task|SendMessage|Workflow)$/.test(name) || /start_session|send_message/.test(name)) return 'delegate'
  if (/browser|chrome|playwright|puppeteer/i.test(name)) return 'browser'
  if (name.startsWith('mcp__')) return 'mcp'
  return 'other'
}

/** A Codex tool call (`exec`, `shell`, `apply_patch`, MCP tools) as the office shows it. */
export function codexTool(name: string, input: unknown, redact: boolean): Tool {
  let kind: ToolKind = 'other'
  let summary: string | undefined
  const args = typeof input === 'string' ? tryJson(input) ?? input : input
  if (/^(exec|shell|exec_command|local_shell|container\.exec)$/.test(name)) {
    kind = 'shell'
    const command = commandOf(args)
    summary = programOf(command)
    if (/apply_patch/.test(command)) {
      kind = 'edit'
      summary = patchFile(command)
    }
  } else if (name === 'apply_patch') {
    kind = 'edit'
    summary = patchFile(typeof args === 'string' ? args : JSON.stringify(args))
  } else if (/search|web/.test(name)) {
    kind = 'web'
  } else if (name.includes('__') || name.includes('.')) {
    kind = 'mcp'
  }
  if (redact) summary = undefined
  return summary ? { name, kind, summary } : { name, kind }
}

/** The command a Codex call ran: an argv (`["zsh", "-lc", "git status"]`), a string, or the code
    of an `exec` call (`tools.exec_command({cmd:"git status"})`). */
function commandOf(args: unknown): string {
  if (typeof args === 'string') return /cmd:\s*"((?:[^"\\]|\\.)*)"/.exec(args)?.[1] ?? args
  const a = args as { command?: unknown; cmd?: unknown } | null
  if (Array.isArray(a?.command)) return String(a.command.at(-1) ?? '')
  return String(a?.command ?? a?.cmd ?? '')
}

const TWO_WORDS = /^(git|npm|npx|bun|bunx|pnpm|yarn|cargo|go|make|uv|pip|docker|gh|node)$/

/** "git status --short; cat x" → "git status", "cat src/a.ts" → "cat". Never the arguments. */
export function programOf(command: string): string | undefined {
  const words = command.replace(/^(?:\S*\/)?(?:bash|zsh|sh)\s+-l?c\s+/, '').trim().replace(/^['"]/, '').split(/[\s;&|]+/)
  let i = 0
  while (i < words.length && /^[A-Z_][A-Z0-9_]*=/.test(words[i]!)) i++
  const program = words[i]?.split('/').at(-1)
  if (!program) return undefined
  const next = words[i + 1]
  return TWO_WORDS.test(program) && next && /^[a-z][\w:-]*$/.test(next) ? `${program} ${next}` : program
}

function patchFile(patch: string) {
  const m = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(patch)
  return m ? base(m[1]!.trim()) : undefined
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}
