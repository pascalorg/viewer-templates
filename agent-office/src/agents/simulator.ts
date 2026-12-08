import type { EventBody, EventInput, OfficeEvent, Profile, Tool, ToolKind } from './events.ts'

/* A made-up team at work, so any office comes alive with no setup: a conductor that plans and
   delegates, builders that edit and test in parallel (and now and then spawn a short-lived
   helper), a deep worker on long tasks, reviewers, QA clicking through previews, ops at the
   servers. Seeded: the same seed plays the same day. Its events are the ones a bridge sends. */

export type SimMember = { id: string; name: string; profile: Profile }

/** The default team. Names and models are labels only; swap them for your own. */
export const DEFAULT_TEAM: SimMember[] = [
  { id: 'conductor', name: 'Conductor', profile: { role: 'orchestrator', model: 'Opus 5.5', vendor: 'anthropic' } },
  { id: 'builder-1', name: 'Builder 1', profile: { role: 'builder', model: 'Opus 5.5', vendor: 'anthropic' } },
  { id: 'builder-2', name: 'Builder 2', profile: { role: 'builder', model: 'Sonnet 5.5', vendor: 'anthropic' } },
  { id: 'builder-3', name: 'Builder 3', profile: { role: 'builder', model: 'GPT-6.1', vendor: 'openai' } },
  { id: 'builder-4', name: 'Builder 4', profile: { role: 'builder', model: 'GPT-6.1', vendor: 'openai' } },
  { id: 'deep', name: 'Deep work', profile: { role: 'research', model: 'Fable 5.2', vendor: 'anthropic' } },
  { id: 'second', name: 'Second opinion', profile: { role: 'reviewer', model: 'Gemini 4', vendor: 'google' } },
  { id: 'review', name: 'Reviewer', profile: { role: 'reviewer', model: 'GPT-6', vendor: 'openai' } },
  { id: 'qa', name: 'QA', profile: { role: 'qa', model: 'Sonnet 5.5', vendor: 'anthropic' } },
  { id: 'ops', name: 'Ops', profile: { role: 'infra', model: 'Haiku 5.5', vendor: 'anthropic' } },
]

/** mulberry32: small, fast and the same everywhere. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TITLES = [
  'Second opinion on auth', 'Split the billing service', 'Fix flaky upload test', 'Add dark mode to settings', 'Migrate search to the new index',
  'Profile the dashboard query', 'Rate-limit the public API', 'Write the onboarding guide', 'Port the CLI to Bun', 'Cache the scene reads',
  'Review the payments diff', 'Audit dependency licences', 'Retry webhooks with backoff', 'Trim the bundle under 2 MB', 'Add an export to CSV',
  'Investigate memory spike', 'Clean up feature flags', 'Make the importer resumable', 'Plan the Q1 refactor', 'Check the plan for gaps',
]
const FILES = ['src/auth/session.ts', 'src/api/routes.ts', 'src/ui/Settings.tsx', 'lib/billing/invoice.ts', 'src/search/index.ts', 'tests/upload.spec.ts', 'README.md', 'src/cli/main.ts', 'server/webhooks.ts', 'src/scene/cache.ts']
const COMMANDS = ['npm test', 'npm run build', 'pnpm typecheck', 'git diff --stat', 'npx playwright test', 'cargo check', 'docker compose up -d', 'kubectl rollout status', 'git rebase main']
const QUERIES = ['where is the session refreshed', 'rate limiter usage', 'TODO(auth)', 'flaky upload', 'export csv', 'memory leak heap']
const PAGES = ['/settings', '/billing', '/dashboard', '/projects/new', '/login', '/export']
const ASKS = ['Merge the auth refactor now, or wait for review?', 'Two ways to split billing: which one?', 'The migration drops a column. OK?', 'Deploy to staging?']

/** How each role works: task length (s), the gap between tool calls (s), its tools, and how often it fails. */
const STYLE: Record<string, { task: [number, number]; gap: [number, number]; tools: ToolKind[]; fail: number }> = {
  orchestrator: { task: [25, 60], gap: [3, 7], tools: ['read', 'search', 'delegate'], fail: 0 },
  builder: { task: [60, 180], gap: [2, 6], tools: ['edit', 'edit', 'read', 'shell', 'search'], fail: 0.06 },
  research: { task: [300, 600], gap: [8, 20], tools: ['read', 'read', 'search', 'web', 'edit'], fail: 0.03 },
  reviewer: { task: [40, 120], gap: [4, 9], tools: ['read', 'read', 'search', 'shell'], fail: 0.02 },
  qa: { task: [45, 110], gap: [3, 7], tools: ['browser', 'browser', 'browser', 'shell'], fail: 0.1 },
  infra: { task: [30, 90], gap: [4, 10], tools: ['shell', 'shell', 'read'], fail: 0.05 },
  helper: { task: [10, 35], gap: [2, 5], tools: ['read', 'search', 'edit'], fail: 0.03 },
}

type Job = { at: number; run: () => void }

export class Simulator {
  private random: () => number
  private queue: Job[] = []
  private out: EventBody[] = []
  private seq = 0
  private taskN = 0
  private helperN = 0
  private busy = new Set<string>()
  private team: SimMember[]
  private clock: number

  constructor({ seed = 7, team = DEFAULT_TEAM, start = 0 }: { seed?: number; team?: SimMember[]; start?: number } = {}) {
    this.random = rng(seed)
    this.team = team
    this.clock = start
    // everyone arrives in the first half minute, the conductor first
    team.forEach((m, i) => this.at(start + (i === 0 ? 500 : 2000 + this.random() * 25_000), () => this.arrive(m)))
    this.at(start + 4000, () => this.conduct())
  }

  /** Every event up to `until` (ms), in order. */
  advance(until: number): OfficeEvent[] {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at)
      const next = this.queue[0]
      if (!next || next.at > until) break
      this.queue.shift()
      this.clock = next.at
      next.run()
    }
    this.clock = Math.max(this.clock, until)
    const out = this.out.map((e) => ({ ...e, v: 1 as const, seq: ++this.seq }) as OfficeEvent)
    this.out = []
    return out
  }

  private at(ts: number, run: () => void) {
    this.queue.push({ at: ts, run })
  }
  private emit(e: EventInput) {
    this.out.push({ ts: this.clock, ...e } as EventBody)
  }
  private between([a, b]: [number, number]) {
    return a + (b - a) * this.random()
  }
  private pick<T>(xs: T[]): T {
    return xs[Math.floor(this.random() * xs.length)]!
  }

  private arrive(m: SimMember) {
    this.emit({ type: 'worker.upsert', worker: { id: m.id, name: m.name, profile: m.profile, status: 'idle' } })
    // the deep worker and ops start on something of their own; the rest wait for the conductor
    if (m.profile.role === 'research' || m.profile.role === 'infra') this.at(this.clock + 8000, () => this.work(m, this.pick(TITLES)))
  }

  private role(m: SimMember) {
    return m.profile.role && STYLE[m.profile.role] ? m.profile.role : 'builder'
  }

  /** The conductor's loop: plan, hand pieces to whoever is free, now and then ask the human. */
  private conduct() {
    const conductor = this.team[0]!
    const free = this.team.slice(1).filter((m) => !this.busy.has(m.id))
    const title = this.pick(TITLES)
    const id = this.newTask(conductor, `Plan: ${title}`)
    const asks = this.random() < 0.18
    let t = this.clock
    for (let i = 0; i < 3; i++) {
      t += 2500 + this.random() * 3000
      this.at(t, () => this.emit({ type: 'task.state', taskId: id, state: 'tool', tool: this.toolFor(conductor, 'read') }))
    }
    if (asks) {
      t += 2000
      this.at(t, () => {
        this.emit({ type: 'task.state', taskId: id, state: 'waiting_human' })
        this.emit({ type: 'human.ping', workerId: conductor.id, summary: this.pick(ASKS) })
      })
      t += 15_000 + this.random() * 25_000
    }
    // delegate to up to three free members, preferring those whose role fits
    const n = Math.min(free.length, 1 + Math.floor(this.random() * 3))
    const chosen = [...free].sort(() => this.random() - 0.5).slice(0, n)
    for (const m of chosen) {
      t += 1500 + this.random() * 2000
      this.busy.add(m.id)
      this.at(t, () => {
        this.emit({ type: 'task.state', taskId: id, state: 'tool', tool: { name: 'Task', kind: 'delegate', summary: `${m.name}: ${title}` } })
        this.work(m, m.profile.role === 'reviewer' ? `Review: ${title}` : m.profile.role === 'qa' ? `Click through: ${title}` : title, conductor.id, id)
      })
    }
    t += 3000
    this.at(t, () => this.emit({ type: 'task.end', taskId: id, outcome: 'done' }))
    this.at(t + 12_000 + this.random() * 30_000, () => this.conduct())
  }

  private newTask(m: SimMember, title: string, parentTaskId?: string): string {
    const id = `t${++this.taskN}`
    const slug = title.toLowerCase().replace(/^\w+: /, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28)
    this.emit({
      type: 'task.start',
      task: { id, workerId: m.id, startedAt: this.clock, title, ...(m.profile.role === 'orchestrator' ? {} : { branch: `agent/${slug}` }), ...(parentTaskId ? { parentTaskId, async: true } : {}) },
    })
    return id
  }

  private work(m: SimMember, title: string, from?: string, parentTaskId?: string) {
    this.busy.add(m.id)
    if (from) this.emit({ type: 'delegate', fromWorkerId: from, toWorkerId: m.id, taskId: parentTaskId ?? '' })
    const style = STYLE[this.role(m)]!
    const id = this.newTask(m, title, parentTaskId)
    const end = this.clock + this.between(style.task) * 1000
    let t = this.clock
    while ((t += this.between(style.gap) * 1000) < end) {
      this.at(t, () => this.emit({ type: 'task.state', taskId: id, state: 'tool', tool: this.toolFor(m, this.pick(style.tools)) }))
    }
    // builders sometimes spawn a helper for a slice of the job
    if (this.role(m) === 'builder' && this.random() < 0.35) {
      this.at(this.clock + (end - this.clock) * 0.3, () => this.helper(m, title, id))
    }
    // and sometimes need the human mid-task
    if (this.role(m) !== 'research' && this.random() < 0.08) {
      const ask = this.clock + (end - this.clock) * 0.5
      this.at(ask, () => {
        this.emit({ type: 'task.state', taskId: id, state: 'waiting_human' })
        this.emit({ type: 'human.ping', workerId: m.id, summary: this.pick(ASKS) })
      })
      this.at(ask + 20_000, () => this.emit({ type: 'task.state', taskId: id, state: 'working' }))
    }
    const failed = this.random() < style.fail
    this.at(end, () => {
      this.emit({ type: 'task.end', taskId: id, outcome: failed ? 'failed' : 'done' })
      if (m.profile.role === 'builder' && !failed && this.random() < 0.5) {
        const reviewer = this.team.find((r) => r.profile.role === 'reviewer' && !this.busy.has(r.id))
        if (reviewer) {
          this.emit({ type: 'handoff', fromWorkerId: m.id, toWorkerId: reviewer.id, artifact: 'diff' })
          this.at(this.clock + 1500, () => this.work(reviewer, `Review: ${title}`, m.id, id))
        }
      }
      this.busy.delete(m.id)
      // research and ops pick up their own next thing
      if (m.profile.role === 'research' || m.profile.role === 'infra') this.at(this.clock + 20_000 + this.random() * 40_000, () => this.work(m, this.pick(TITLES)))
    })
  }

  private helper(parent: SimMember, title: string, parentTaskId: string) {
    const m: SimMember = { id: `${parent.id}.h${++this.helperN}`, name: `${parent.name} helper`, profile: { ...parent.profile, role: 'helper' } }
    this.emit({ type: 'worker.upsert', worker: { id: m.id, name: m.name, profile: m.profile, parentId: parent.id, status: 'idle' } })
    this.at(this.clock + 600, () => this.work(m, `Slice of ${title.toLowerCase()}`, parent.id, parentTaskId))
    const style = STYLE.helper!
    this.at(this.clock + this.between(style.task) * 1000 + 2500, () => {
      // whatever it was doing, the helper's session ends
      if (this.busy.has(m.id)) return this.at(this.clock + 4000, () => this.leave(m))
      this.leave(m)
    })
  }

  private leave(m: SimMember) {
    if (this.busy.has(m.id)) return this.at(this.clock + 3000, () => this.leave(m))
    this.emit({ type: 'worker.end', workerId: m.id })
  }

  private toolFor(m: SimMember, kind: ToolKind): Tool {
    switch (kind) {
      case 'edit': return { name: 'Edit', kind, summary: this.pick(FILES) }
      case 'read': return { name: 'Read', kind, summary: this.pick(FILES) }
      case 'shell': return { name: 'Bash', kind, summary: this.pick(COMMANDS) }
      case 'search': return { name: 'Grep', kind, summary: this.pick(QUERIES) }
      case 'web': return { name: 'WebSearch', kind, summary: this.pick(QUERIES) }
      case 'browser': return { name: 'Browser', kind, summary: `open ${this.pick(PAGES)}` }
      case 'delegate': return { name: 'Task', kind, summary: m.name }
      default: return { name: 'Tool', kind }
    }
  }
}
