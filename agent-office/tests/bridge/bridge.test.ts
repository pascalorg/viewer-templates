import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, test } from 'node:test'
import { AntigravityWatcher } from '../../bridge/antigravity.ts'
import { applyHook, ClaudeCodeReader } from '../../bridge/claude-code.ts'
import { CodexReader } from '../../bridge/codex.ts'
import { Hub, roleRules } from '../../bridge/hub.ts'
import { modelName, programOf, titleOf } from '../../bridge/names.ts'
import { startServer } from '../../bridge/server.ts'
import { Tracker } from '../../bridge/tracker.ts'
import { Watcher } from '../../bridge/watch.ts'
import type { EventInput, OfficeEvent } from '../../src/agents/events.ts'
import { apply, emptyState } from '../../src/agents/state.ts'

const T0 = Date.parse('2026-12-04T10:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

function collect() {
  const events: (EventInput & { ts: number })[] = []
  return { events, sink: (e: EventInput, ts: number) => events.push({ ...e, ts }) }
}

function claude(opts: { redact?: boolean; quiet?: boolean; subagent?: { agentType?: string; description?: string } } = {}) {
  const { events, sink } = collect()
  const tracker = new Tracker(opts.subagent ? 'cc:s:a1' : 'cc:s', { host: 'claude-code', subagent: !!opts.subagent }, sink, roleRules())
  const reader = new ClaudeCodeReader(tracker, { redact: !!opts.redact, ...(opts.subagent ? { subagent: opts.subagent } : {}) })
  if (!opts.quiet) tracker.flush()
  return { events, reader, tracker, feed: (...lines: object[]) => lines.forEach((l) => reader.line(JSON.stringify(l))) }
}

const prompt = (s: number, text: string, extra: object = {}) => ({ type: 'user', timestamp: at(s), uuid: `u${s}`, cwd: '/Users/me/code/shop', gitBranch: 'feat/cart', message: { role: 'user', content: text }, ...extra })
const toolUse = (s: number, name: string, input: object, id = `toolu_${s}`) => ({ type: 'assistant', timestamp: at(s), message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } })
const toolResult = (s: number, id: string, content = 'ok') => ({ type: 'user', timestamp: at(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const reply = (s: number, text = 'Done.') => ({ type: 'assistant', timestamp: at(s), message: { model: 'claude-opus-5-5', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })

describe('names', () => {
  test('model ids read as names', () => {
    assert.equal(modelName('claude-opus-5-5'), 'Opus 5.5')
    assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5')
    assert.equal(modelName('claude-3-5-sonnet-20241022'), 'Sonnet 3.5')
    assert.equal(modelName('gpt-6-astra'), 'GPT-6 Astra')
    assert.equal(modelName('gpt-5.1-codex'), 'GPT-5.1 Codex')
    assert.equal(modelName('<synthetic>'), undefined)
    assert.equal(modelName('haiku'), 'Haiku')
  })

  test('commands show their program, never their arguments', () => {
    assert.equal(programOf('/bin/zsh -lc cat /etc/secret'), 'cat')
    assert.equal(programOf('git status --short; cat AGENTS.md'), 'git status')
    assert.equal(programOf('PASCAL_BLENDER=/x bun run --cwd packages/core build'), 'bun run')
    assert.equal(programOf('npm test'), 'npm test')
  })

  test('titles are the first line, without markup, paths shortened', () => {
    assert.equal(titleOf('Read /Users/me/notes/plan.md and do it.\nmore'), 'Read plan.md and do it.')
    assert.equal(titleOf('<command-name>/review</command-name><command-args></command-args>'), '/review')
    assert.equal(titleOf('x'.repeat(200))!.length, 80)
    assert.equal(titleOf('# Brief: projects on a map\n\nYou are…'), 'Brief: projects on a map')
  })
})

describe('Claude Code transcripts', () => {
  test('a turn: prompt, tools, a question, the answer, the end', () => {
    const { events, feed } = claude()
    feed(
      { type: 'agent-name', agentName: 'Cart checkout' },
      prompt(0, 'Add a checkout button to the cart'),
      toolUse(2, 'Read', { file_path: '/Users/me/code/shop/src/cart.tsx' }),
      toolUse(4, 'Bash', { command: 'npm test -- --grep secret', description: 'Run the cart tests' }),
      toolUse(6, 'AskUserQuestion', { questions: [{ question: 'Which payment provider?' }] }, 'toolu_ask'),
      toolResult(30, 'toolu_ask', 'Stripe'),
      toolUse(31, 'Edit', { file_path: '/Users/me/code/shop/src/cart.tsx' }),
      reply(40),
    )
    // the model is known from the first reply, so the worker is announced again then
    const types = events.map((e) => e.type)
    assert.deepEqual(types, ['worker.upsert', 'task.start', 'worker.upsert', 'task.state', 'task.state', 'task.state', 'task.state', 'human.ping', 'task.state', 'task.state', 'task.end'])
    const upsert = events[2] as Extract<EventInput, { type: 'worker.upsert' }>
    assert.equal(upsert.worker.name, 'Cart checkout')
    assert.deepEqual(upsert.worker.profile, { host: 'claude-code', role: 'builder', model: 'Opus 5.5', vendor: 'anthropic' })
    const start = events[1] as Extract<EventInput, { type: 'task.start' }> & { ts: number }
    assert.equal(start.task.title, 'Add a checkout button to the cart')
    assert.equal(start.task.branch, 'feat/cart')
    assert.equal(start.ts, T0)
    const tools = events.filter((e): e is Extract<EventInput, { type: 'task.state' }> & { ts: number } => e.type === 'task.state' && !!e.tool).map((e) => `${e.tool!.name} ${e.tool!.summary ?? ''}`.trim())
    assert.deepEqual(tools, ['Read cart.tsx', 'Bash Run the cart tests', 'AskUserQuestion', 'Edit cart.tsx'])
    const ping = events.find((e) => e.type === 'human.ping') as Extract<EventInput, { type: 'human.ping' }>
    assert.equal(ping.summary, 'Which payment provider?')
    assert.equal((events.at(-1) as Extract<EventInput, { type: 'task.end' }>).outcome, 'done')
    // folded, the office agrees
    const s = emptyState()
    events.forEach((e, i) => apply(s, { v: 1, seq: i + 1, ...e } as OfficeEvent))
    assert.equal(s.workers.get('cc:s')!.status, 'idle')
    assert.equal(s.stats.all.done, 1)
  })

  test('redacted: no title, branch, file names, commands or questions', () => {
    const { events, feed } = claude({ redact: true })
    feed(prompt(0, 'Rotate the production keys'), toolUse(1, 'Bash', { command: 'vault write', description: 'Rotate keys' }), toolUse(2, 'AskUserQuestion', { questions: [{ question: 'Rotate prod too?' }] }))
    const text = JSON.stringify(events)
    for (const secret of ['Rotate the production', 'feat/cart', 'vault', 'Rotate keys', 'prod too', 'shop']) assert.ok(!text.includes(secret), secret)
  })

  test('an interrupt cancels; a message mid-turn steers the same task', () => {
    const { events, feed } = claude()
    feed(prompt(0, 'Refactor'), toolUse(1, 'Grep', { pattern: 'foo' }), prompt(2, 'also rename bar'), toolUse(3, 'Edit', { file_path: 'a.ts' }), toolResult(4, 'toolu_3', '[Request interrupted by user for tool use]'))
    assert.equal(events.filter((e) => e.type === 'task.start').length, 1)
    assert.equal((events.at(-1) as Extract<EventInput, { type: 'task.end' }>).outcome, 'cancelled')
  })

  test('catching up replays nothing: an idle session is announced idle, a busy one with its task', () => {
    const idle = claude({ quiet: true })
    idle.feed(prompt(0, 'One'), toolUse(1, 'Read', { file_path: 'a' }), reply(2), prompt(3, 'Two'), reply(4))
    idle.tracker.flush()
    assert.deepEqual(idle.events.map((e) => e.type), ['worker.upsert'])
    assert.equal((idle.events[0] as Extract<EventInput, { type: 'worker.upsert' }>).worker.status, 'idle')

    const busy = claude({ quiet: true })
    busy.feed(prompt(0, 'One'), reply(1), prompt(2, 'Two'), toolUse(3, 'Read', { file_path: 'b.ts' }))
    busy.tracker.flush()
    assert.deepEqual(busy.events.map((e) => e.type), ['worker.upsert', 'task.start', 'task.state'])
    assert.equal((busy.events[1] as Extract<EventInput, { type: 'task.start' }>).task.title, 'Two')

    // a name line without a time doesn't make an old session look fresh
    const named = claude({ quiet: true })
    named.feed({ type: 'agent-name', agentName: 'Old work' }, prompt(0, 'Old'), reply(1), { type: 'custom-title', customTitle: 'Old work' })
    named.tracker.flush()
    assert.equal(named.events[0]!.ts, T0 + 1000)

    // a log touched today (a fork, a title) by a session last active weeks ago: not shown
    const stale = claude({ quiet: true })
    stale.feed(prompt(0, 'Old'), reply(1), { type: 'derived-from', sessionId: 's' })
    stale.tracker.flush(T0 + 3_600_000)
    assert.equal(stale.events.length, 0)
    // until it works again
    stale.feed(prompt(4000, 'New'))
    assert.deepEqual(stale.events.map((e) => e.type), ['worker.upsert', 'task.start'])
  })

  test('a subagent: named by its description, seated by its type, gone when its turn ends', () => {
    const { events, feed, tracker } = claude({ subagent: { agentType: 'Explore', description: 'Find the cart code' } })
    feed(prompt(0, 'Find where the cart is rendered'), toolUse(1, 'Glob', { pattern: '**/cart*' }), reply(5))
    const upsert = events[0] as Extract<EventInput, { type: 'worker.upsert' }>
    assert.equal(upsert.worker.name, 'Find the cart code')
    assert.equal(upsert.worker.profile.role, 'research')
    assert.deepEqual(events.slice(-2).map((e) => e.type), ['task.end', 'worker.end'])
    assert.ok(tracker.ended)
  })

  test('a background subagent ends on its hand-back, and its replies name the model, not the meta alias', () => {
    const { events, feed, reader } = claude({ subagent: { agentType: 'Explore', description: 'List files' } })
    reader.meta({ agentType: 'Explore', description: 'List files', model: 'haiku' }, T0)
    feed(prompt(0, 'List the files'), { ...toolUse(1, 'Bash', { command: 'ls' }), message: { model: 'claude-haiku-4-5-20251001', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })
    reader.meta({ agentType: 'Explore', description: 'List files', model: 'haiku' }, T0 + 2000)
    const last = events.filter((e) => e.type === 'worker.upsert').at(-1) as Extract<EventInput, { type: 'worker.upsert' }>
    assert.equal(last.worker.profile.model, 'Haiku 4.5')
    feed(toolUse(3, 'SubagentHandback', { report: 'done' }))
    assert.deepEqual(events.slice(-2).map((e) => e.type), ['task.end', 'worker.end'])
  })

  test('a finished subagent whose log ends mid-turn ends when its meta says so', () => {
    const { events, feed, reader } = claude({ subagent: { agentType: 'general-purpose', description: 'Fix it' } })
    feed(prompt(0, 'Fix it'), toolUse(1, 'Edit', { file_path: 'a.ts' }))
    reader.meta({ agentType: 'general-purpose', description: 'Fix it', finished: true }, T0 + 5000)
    assert.deepEqual(events.slice(-2).map((e) => e.type), ['task.end', 'worker.end'])
  })

  test('hooks add what transcripts lack: a permission prompt, the session closing', () => {
    const { events, feed, reader } = claude()
    feed(prompt(0, 'Deploy'), toolUse(1, 'Bash', { command: 'fly deploy', description: 'Deploy' }))
    applyHook(reader, { hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' }, false, T0 + 2000)
    assert.equal(events.at(-1)!.type, 'human.ping')
    feed(toolResult(9, 'toolu_1'))
    assert.equal((events.at(-1) as Extract<EventInput, { type: 'task.state' }>).state, 'working')
    applyHook(reader, { hook_event_name: 'Notification', message: 'Claude is waiting for your input', notification_type: 'idle_prompt' }, false, T0 + 10_000)
    assert.notEqual(events.at(-1)!.type, 'human.ping')
    applyHook(reader, { hook_event_name: 'SessionEnd' }, false, T0 + 20_000)
    assert.equal(events.at(-1)!.type, 'worker.end')
  })
})

describe('Codex sessions', () => {
  const line = (s: number, type: string, payload: object) => JSON.stringify({ timestamp: at(s), type, payload })

  test('a turn from task_started to task_complete, titled by the user message', () => {
    const { events, sink } = collect()
    const tracker = new Tracker('cx:1', { host: 'codex', subagent: false }, sink, roleRules())
    const reader = new CodexReader(tracker, { redact: false })
    tracker.flush()
    for (const l of [
      line(0, 'session_meta', { id: '1', cwd: '/Users/me/code/editor', git: { branch: 'feat/x' } }),
      line(0, 'turn_context', { model: 'gpt-6-astra' }),
      line(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      line(1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /x\n<INSTRUCTIONS>' }] }),
      line(1, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fix the flaky test' }] } }),
      line(2, 'response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(await tools.exec_command({cmd:"cat a"}))' }),
      line(3, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'bun test packages/core'] } }),
      line(4, 'event_msg', { type: 'item_completed', item: { type: 'FileChange', changes: { '/Users/me/code/editor/src/a.ts': {} } } }),
      line(9, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ]) reader.line(l)
    assert.deepEqual(events.map((e) => e.type), ['worker.upsert', 'task.start', 'task.state', 'task.state', 'task.end'])
    const upsert = events[0] as Extract<EventInput, { type: 'worker.upsert' }>
    assert.equal(upsert.worker.name, 'editor')
    assert.equal(upsert.worker.profile.model, 'GPT-6 Astra')
    assert.equal(upsert.worker.profile.vendor, 'openai')
    assert.equal((events[1] as Extract<EventInput, { type: 'task.start' }>).task.title, 'Fix the flaky test')
    const tools = events.filter((e) => e.type === 'task.state').map((e) => (e as Extract<EventInput, { type: 'task.state' }>).tool)
    assert.deepEqual(tools, [{ name: 'shell', kind: 'shell', summary: 'bun test' }, { name: 'apply_patch', kind: 'edit', summary: 'a.ts' }])
  })

  test('a codex exec run leaves when its job is done', () => {
    const { events, sink } = collect()
    const tracker = new Tracker('cx:2', { host: 'codex', subagent: false }, sink, roleRules())
    const reader = new CodexReader(tracker, { redact: false })
    tracker.flush()
    for (const l of [
      line(0, 'session_meta', { id: '2', cwd: '/x/editor', originator: 'codex_exec', source: 'exec' }),
      line(1, 'event_msg', { type: 'task_started', turn_id: 't1' }),
      line(2, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', command: ['ls'] } }),
      line(3, 'event_msg', { type: 'task_complete', turn_id: 't1' }),
    ]) reader.line(l)
    assert.deepEqual(events.slice(-2).map((e) => e.type), ['task.end', 'worker.end'])
  })
})

describe('the hub', () => {
  test('a late viewer gets everyone as they are, with time, counts and last tools', () => {
    const hub = new Hub()
    const tracker = new Tracker('cc:s', { host: 'claude-code', subagent: false }, (e, ts) => hub.publish(e, ts), roleRules())
    const reader = new ClaudeCodeReader(tracker, { redact: false })
    tracker.flush()
    for (const l of [prompt(0, 'One'), reply(5), prompt(10, 'Two'), toolUse(12, 'Read', { file_path: 'x.ts' })]) reader.line(JSON.stringify(l))
    const snap = hub.snapshot(T0 + 20_000)
    assert.equal(snap.type, 'snapshot')
    const s = apply(emptyState(), snap)
    const w = s.workers.get('cc:s')!
    assert.equal(w.status, 'working')
    assert.equal(w.done, 1)
    assert.equal(w.since, T0 + 10_000)
    assert.equal(w.tools.at(-1)!.summary, 'x.ts')
    assert.equal(w.task!.title, 'Two')
    assert.equal(w.task!.state, 'tool')
    assert.equal(s.stats.all.done, 1)
  })

  test('role rules: the first match wins, defaults after', () => {
    const roleOf = roleRules([{ match: { folder: 'infra-*' }, role: 'infra' }, { match: { host: 'codex' }, role: 'reviewer' }])
    assert.equal(roleOf({ host: 'claude-code', folder: 'infra-tools', subagent: false }), 'infra')
    assert.equal(roleOf({ host: 'codex', folder: 'shop', subagent: false }), 'reviewer')
    assert.equal(roleOf({ host: 'claude-code', folder: 'shop', subagent: false }), 'builder')
    assert.equal(roleOf({ host: 'claude-code', agentType: 'code-reviewer', subagent: true }), 'reviewer')
    assert.equal(roleOf({ host: 'claude-code', agentType: 'general-purpose', subagent: true }), 'helper')
  })
})

describe('the server', async () => {
  const hub = new Hub()
  const hooks: unknown[] = []
  const server = await startServer(hub, { port: 0, host: '127.0.0.1', allowOrigins: ['https://office.example.com'], onHook: (h) => hooks.push(h) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  after(() => server.close())

  test('the stream starts with a snapshot, then events as they come', async () => {
    const res = await fetch(`${base}/events`, { headers: { Origin: 'http://localhost:5173' } })
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173')
    const reader = res.body!.getReader()
    const read = async () => new TextDecoder().decode((await reader.read()).value)
    let text = await read()
    while (!text.includes('snapshot')) text += await read()
    const post = await fetch(`${base}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'worker.upsert', worker: { id: 'w', name: 'Script', profile: {}, status: 'idle' } }) })
    assert.equal(post.status, 200)
    let more = await read()
    while (!more.includes('worker.upsert')) more += await read()
    await reader.cancel()
    assert.equal(hub.size, 1)
  })

  test('other web pages, other hosts and form posts are refused', async () => {
    assert.equal((await fetch(`${base}/events`, { headers: { Origin: 'https://evil.example' } })).status, 403)
    // fetch won't set Host: ask as a rebound DNS name would
    const rebound = await new Promise<number>((resolve, reject) => {
      request(`${base}/`, { headers: { Host: 'rebound.example:4747' } }, (res) => resolve(res.statusCode ?? 0)).on('error', reject).end()
    })
    assert.equal(rebound, 403)
    assert.equal((await fetch(`${base}/events`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"type":"worker.end","workerId":"w"}' })).status, 415)
    assert.equal((await fetch(`${base}/`, { headers: { Origin: 'https://office.example.com' } })).status, 200)
    assert.equal((await fetch(`${base}/`, { headers: { Origin: 'https://my-office.pascal-viewer.app' } })).status, 200)
  })

  test('Claude Code hooks are handed on', async () => {
    const res = await fetch(`${base}/hooks/claude-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'x' }) })
    assert.equal(res.status, 204)
    assert.deepEqual(hooks, [{ hook_event_name: 'SessionEnd', session_id: 'x' }])
  })
})

describe('the watcher', () => {
  test('follows a session as it is written, ends it when it goes quiet', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-bridge-'))
    try {
      const project = join(root, 'projects', '-Users-me-code-shop')
      mkdirSync(project, { recursive: true })
      const file = join(project, '0d1c6fd8-2fcc-4cfe-980b-94cb23322838.jsonl')
      writeFileSync(file, `${JSON.stringify({ type: 'agent-name', agentName: 'Shop' })}\n`)
      const hub = new Hub()
      const watcher = new Watcher(hub, { claudeDir: join(root, 'projects'), codexDir: null, sinceMs: 60_000, idleEndMs: 120_000, redact: false, roleOf: roleRules() })
      watcher.scan()
      assert.equal(watcher.count, 1)
      const now = Date.now()
      const live = (s: number) => new Date(now + s * 1000).toISOString()
      appendFileSync(file, `${JSON.stringify({ ...prompt(0, 'Add search'), timestamp: live(0) })}\n${JSON.stringify({ ...toolUse(1, 'Grep', { pattern: 'search' }), timestamp: live(1) })}`)
      watcher.poll(now + 1000)
      // the last line has no newline yet: not read until it does
      assert.equal(hub.state.workers.get('cc:0d1c6fd8-2fcc')?.status, 'working')
      assert.equal(hub.state.workers.get('cc:0d1c6fd8-2fcc')?.tools.length, 0)
      appendFileSync(file, '\n')
      watcher.poll(now + 2000)
      assert.equal(hub.state.workers.get('cc:0d1c6fd8-2fcc')?.tools.at(-1)?.summary, 'search')
      watcher.poll(now + 200_000)
      assert.equal(watcher.count, 0)
      assert.notEqual(hub.state.workers.get('cc:0d1c6fd8-2fcc')?.endedAt, null)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Antigravity conversations', () => {
  /** A protobuf-ish payload: the strings, each behind a tag byte and its length. */
  const proto = (...parts: string[]) => Buffer.concat(parts.flatMap((p, i) => {
    const b = Buffer.from(p, 'utf8')
    return [Buffer.from([0x0a + i * 8, b.length]), b]
  }))

  function fakeRoot() {
    const root = mkdtempSync(join(tmpdir(), 'agy-'))
    mkdirSync(join(root, 'conversations'))
    mkdirSync(join(root, 'presence'))
    const summaries = new DatabaseSync(join(root, 'conversation_summaries.db'))
    summaries.exec(`create table conversation_summaries (conversation_id text primary key, title text not null default '', preview text not null default '', status text not null default '', workspace_uris text not null default '[]', parent_conversation_id text not null default '')`)
    summaries.close()
    return root
  }

  function conversation(root: string, id: string, workspace: string) {
    const s = new DatabaseSync(join(root, 'conversation_summaries.db'))
    s.prepare('insert into conversation_summaries (conversation_id, preview, status, workspace_uris) values (?, ?, ?, ?)').run(id, 'Review the save flow', 'CASCADE_RUN_STATUS_RUNNING', JSON.stringify([`file:///Users/me/.claude/projects/x/lanes`, `file:///Users/me/code/${workspace}`]))
    s.close()
    writeFileSync(join(root, 'presence', `${id}.lock`), '')
    const db = new DatabaseSync(join(root, 'conversations', `${id}.db`))
    db.exec('create table steps (idx integer primary key, step_type integer, status integer, step_payload blob); create table gen_metadata (idx integer primary key, data blob)')
    db.prepare('insert into gen_metadata values (0, ?)').run(proto('used_non_gemini_model', 'gemini-4-neon'))
    const step = (idx: number, type: number, status: number, payload: Buffer) => db.prepare('insert or replace into steps values (?, ?, ?, ?)').run(idx, type, status, payload)
    return { step, close: () => db.close() }
  }

  test('a run: seated while its lock is held, its tools shown, gone when it lets go', async () => {
    const root = fakeRoot()
    try {
      const id = '80de040c-0836-4676-8996-d1e2114b8f8e'
      const c = conversation(root, id, 'private-editor')
      c.step(0, 14, 3, proto('$5c5a70a6-be35-4481-99d3-9b0c3cb5b169', '/plan Review /Users/me/lanes/S5C-4-review.md and report'))
      c.step(1, 15, 3, proto('sessionID'))
      c.step(2, 132, 3, proto('call_1', 'read_file', '{"Path":"/Users/me/code/private-editor/src/save.ts"}'))
      const hub = new Hub()
      let open = true
      const watcher = new AntigravityWatcher(hub, { roots: [root], sinceMs: 600_000, idleEndMs: 600_000, redact: false, roleOf: roleRules(), heldLocks: async (paths) => new Set(open ? paths : []) })
      await watcher.poll()
      const w = () => hub.state.workers.get('ag:80de040c-0836')
      assert.equal(w()?.name, 'private-editor')
      assert.equal(w()?.profile.model, 'Gemini 4 Neon')
      assert.equal(w()?.profile.vendor, 'google')
      assert.equal(w()?.profile.role, 'reviewer')
      assert.equal(w()?.status, 'working')
      assert.equal(w()?.task?.title, 'Review S5C-4-review.md and report')
      assert.equal(w()?.tools.at(-1)?.summary, 'save.ts')

      // a command waiting for approval raises its hand
      c.step(3, 132, 7, proto('call_2', 'run_command', '{"CommandLine":"bun test --secret","toolSummary":"Run the save tests"}'))
      await watcher.poll(Date.now() + 1000)
      assert.equal(w()?.status, 'waiting_human')
      assert.equal(w()?.tools.at(-1)?.summary, 'Run the save tests')
      c.step(3, 132, 3, proto('call_2', 'run_command', '{"CommandLine":"bun test --secret","toolSummary":"Run the save tests"}'))
      c.step(4, 15, 8, proto('sessionID'))
      await watcher.poll(Date.now() + 2000)
      assert.equal(w()?.status, 'working')

      // the process exits: the task is done and the agent leaves
      c.close()
      open = false
      await watcher.poll(Date.now() + 3000)
      assert.notEqual(w()?.endedAt, null)
      assert.equal(hub.state.stats.all.done, 1)
      assert.equal(watcher.count, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('runs that finished before the bridge started are not shown', async () => {
    const root = fakeRoot()
    try {
      const c = conversation(root, 'b51aaf9e-5af4-4228-9ad1-ffb8b2817e1f', 'agent-office')
      c.step(0, 14, 3, proto('List the files'))
      c.close()
      const hub = new Hub()
      const watcher = new AntigravityWatcher(hub, { roots: [root], sinceMs: 600_000, idleEndMs: 600_000, redact: false, roleOf: roleRules(), heldLocks: async () => new Set() })
      await watcher.poll()
      assert.equal(hub.size, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
