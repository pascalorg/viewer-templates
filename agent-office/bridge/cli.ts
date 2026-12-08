import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { AntigravityWatcher } from './antigravity.ts'
import { Hub, type RoleRule, roleRules } from './hub.ts'
import { startServer } from './server.ts'
import { Watcher } from './watch.ts'

/* The agent office bridge: run it on the computer your agents run on, then open the viewer with
   ?bridge=http://127.0.0.1:4747 (or press "Connect" in its panel).

     npm run bridge                      Claude Code and Codex, from their usual folders
     npm run bridge -- --redact          no task titles, branches, file names or commands
     npm run bridge -- --hooks           prints the Claude Code hooks that add permission prompts
     npm run bridge -- --record day.ndjson  also writes every event to a file you can replay */

const HELP = `Usage: npm run bridge -- [options]

  --port <n>            Port to listen on (default 4747)
  --since <minutes>     Show sessions active in the last N minutes (default 20)
  --idle-end <minutes>  A session silent this long walks out (default 20)
  --redact              Leave out task titles, branches, file names, commands and questions
  --config <file>       Role rules and allowed origins (default: agent-bridge.json if present)
  --allow-origin <url>  Another page origin that may connect (repeatable)
  --record <file>       Also append every event to an NDJSON file (replay it in the viewer)
  --no-claude           Don't read Claude Code sessions (~/.claude/projects)
  --no-codex            Don't read Codex sessions (~/.codex/sessions)
  --no-antigravity      Don't read Antigravity conversations (~/.gemini/antigravity-cli, ~/.gemini/antigravity)
  --hooks               Print the Claude Code hooks to add to ~/.claude/settings.json, and exit
  --help                This text
`

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4747' },
    host: { type: 'string', default: '127.0.0.1' },
    since: { type: 'string', default: '20' },
    'idle-end': { type: 'string', default: '20' },
    redact: { type: 'boolean', default: false },
    config: { type: 'string' },
    'allow-origin': { type: 'string', multiple: true, default: [] },
    record: { type: 'string' },
    'no-claude': { type: 'boolean', default: false },
    'no-codex': { type: 'boolean', default: false },
    'no-antigravity': { type: 'boolean', default: false },
    'claude-dir': { type: 'string', default: join(homedir(), '.claude', 'projects') },
    'codex-dir': { type: 'string', default: join(homedir(), '.codex', 'sessions') },
    'antigravity-dir': { type: 'string', multiple: true, default: [join(homedir(), '.gemini', 'antigravity-cli'), join(homedir(), '.gemini', 'antigravity')] },
    hooks: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})

const port = Number(values.port)

if (values.help) {
  process.stdout.write(HELP)
  process.exit(0)
}

if (values.hooks) {
  const command = `curl -s -m 2 -X POST -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${port}/hooks/claude-code >/dev/null 2>&1 || true`
  const hook = [{ hooks: [{ type: 'command', command }] }]
  const events = ['Notification', 'PermissionRequest', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']
  process.stdout.write(`Add this "hooks" block to ~/.claude/settings.json (merge it with any hooks you have).
The bridge works without it; the hooks add permission prompts (an agent waiting for you) and
sessions closing. Each hook is a curl to the bridge that gives up after 2 seconds and never fails.

${JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, hook])) }, null, 2)}
`)
  process.exit(0)
}

type Config = { roles?: RoleRule[]; allowOrigins?: string[] }
const configPath = values.config ?? (existsSync('agent-bridge.json') ? 'agent-bridge.json' : null)
const config: Config = configPath ? JSON.parse(readFileSync(configPath, 'utf8')) : {}

const hub = new Hub()
if (values.record) {
  const out = createWriteStream(values.record, { flags: 'a' })
  hub.subscribe((e) => out.write(`${JSON.stringify(e)}\n`))
}

const watcher = new Watcher(hub, {
  claudeDir: values['no-claude'] ? null : values['claude-dir']!,
  codexDir: values['no-codex'] ? null : values['codex-dir']!,
  sinceMs: Number(values.since) * 60_000,
  idleEndMs: Number(values['idle-end']) * 60_000,
  redact: values.redact!,
  roleOf: roleRules(config.roles),
})

const server = await startServer(hub, {
  port,
  host: values.host!,
  allowOrigins: [...(config.allowOrigins ?? []), ...values['allow-origin']!],
  onHook: (hook) => watcher.hook(hook),
}).catch((err: NodeJS.ErrnoException) => {
  process.stderr.write(err.code === 'EADDRINUSE' ? `Port ${port} is taken: is a bridge already running? Try --port ${port + 1}.\n` : `${err.message}\n`)
  process.exit(1)
})

watcher.start()
const antigravity = values['no-antigravity'] ? null : new AntigravityWatcher(hub, {
  roots: values['antigravity-dir']!,
  sinceMs: Number(values.since) * 60_000,
  idleEndMs: Number(values['idle-end']) * 60_000,
  redact: values.redact!,
  roleOf: roleRules(config.roles),
})
antigravity?.start()
setInterval(() => hub.tick(), 5000)

const url = `http://127.0.0.1:${port}`
const sources = [values['no-claude'] ? null : 'Claude Code', values['no-codex'] ? null : 'Codex', values['no-antigravity'] ? null : 'Antigravity'].filter(Boolean).join(', ')
process.stdout.write(`Agent office bridge on ${url}
Reading ${sources} sessions active in the last ${values.since} minutes${values.redact ? ', redacted' : ''}${configPath ? `, rules from ${configPath}` : ''}.
${hub.size} agent${hub.size === 1 ? '' : 's'} here now. In the viewer, press Connect, or open it with ?bridge=${url}
`)

let last = ''
setInterval(() => {
  const line = `${hub.size} agent${hub.size === 1 ? '' : 's'} here`
  if (line !== last) process.stdout.write(`${new Date().toLocaleTimeString()}  ${line}\n`)
  last = line
}, 2000)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    watcher.stop()
    antigravity?.stop()
    server.close()
    process.exit(0)
  })
}
