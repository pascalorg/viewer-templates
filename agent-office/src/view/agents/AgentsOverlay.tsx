import { ArrowRight, GitBranch, Pause, Play, Plug, Radio, Search, Unplug, Upload, X } from 'lucide-react'
import { useRef, useState } from 'react'
import type { Choreographer } from '../../agents/choreo'
import { DEFAULT_BRIDGE, feed, useFeed } from '../../agents/feed'
import type { WorkerView } from '../../agents/state'
import type { Office } from '../../office/office'
import type { LabelRefs } from './AgentsScene'
import { elapsed } from './look'
import { Portrait, StatusIcon, VendorMark } from './Portrait'
import { type Filter, GROUP, type Group, groupOf, GROUPS, matches, noteOf, useView } from './ui'
import './agents.css'

/* Over the canvas: a label riding on every agent (a face from afar, a pill nearer, a card up close
   or when picked; a room's agents fold into one chip from far away; someone who needs you and is
   off the screen gets a pointer at the edge), the team panel on the left (who is here, grouped by
   what they are doing, with a filter and a search), and the picked agent's details on the right. */

const SPEEDS = [1, 5, 20, 60]
/** Floating cards over the office on a narrow screen; columns beside it from 1024 px. */
const DOCK_LEFT = 'pointer-events-auto absolute top-4 bottom-4 left-4 z-30 rounded-2xl lg:static lg:z-auto lg:h-full lg:shrink-0 lg:rounded-none lg:border-y-0 lg:border-l-0 lg:shadow-none'
const DOCK_RIGHT = 'pointer-events-auto absolute top-4 right-4 z-30 rounded-2xl lg:static lg:z-auto lg:h-full lg:shrink-0 lg:rounded-none lg:border-y-0 lg:border-r-0 lg:shadow-none'

/** Which room an agent is in (or headed for), by name. */
function useRoomOf(office: Office, choreo: Choreographer) {
  return (id: string) => {
    const roomId = choreo.walkers.get(id)?.spot?.roomId
    return office.rooms.find((r) => r.id === roomId)?.name ?? null
  }
}

/** Over the canvas: the labels, the folded rooms, the off-screen pointers, and the caption. */
export function AgentLabels({ refs, office, choreo }: { refs: LabelRefs; office: Office; choreo: Choreographer }) {
  // re-read the state a few times a second (the feed bumps `version`)
  useFeed((s) => s.version)
  const selected = useFeed((s) => s.selected)
  const { filter, query, hovered } = useView()
  const all = [...feed.state.workers.values()]
  const workers = all.filter((w) => w.endedAt === null)
  const pick = selected ? feed.state.workers.get(selected) : undefined
  // the rooms that may fold their agents into one chip from afar (the scene decides when)
  const byRoom = new Map<string, WorkerView[]>()
  for (const w of workers) {
    const roomId = choreo.walkers.get(w.id)?.spot?.roomId
    if (!roomId || w.status === 'waiting_human' || w.id === selected) continue
    byRoom.set(roomId, [...(byRoom.get(roomId) ?? []), w])
  }
  return (
    <>
      <div ref={(el) => { refs.current.layer = el }} data-hovering={hovered ? '' : undefined}
        className="ao-layer pointer-events-none absolute inset-0 z-20 overflow-hidden">
        {[...byRoom].filter(([, ws]) => ws.length >= 2).map(([roomId, ws]) => (
          <Cluster key={roomId} roomId={roomId} name={office.rooms.find((r) => r.id === roomId)?.name ?? 'Room'} workers={ws} refs={refs} />
        ))}
        {all.map((w) => (
          <Label key={w.id} worker={w} refs={refs} selected={w.id === selected} hovered={w.id === hovered} dim={!matches(w, filter, query)} />
        ))}
        {workers.filter((w) => w.status === 'waiting_human').map((w) => <Edge key={w.id} worker={w} refs={refs} />)}
      </div>
      <Caption worker={pick ?? null} />
    </>
  )
}

/** The team panel: docked on the left of a wide screen, floating over the office on a narrow one. */
export function Roster({ title, office, choreo }: { title: string; office: Office; choreo: Choreographer }) {
  useFeed((s) => s.version)
  const workers = [...feed.state.workers.values()].filter((w) => w.endedAt === null)
  const roomOf = useRoomOf(office, choreo)
  return useView((s) => s.collapsed) ? <Strip workers={workers} /> : <TeamPanel title={title} workers={workers} roomOf={roomOf} />
}

/** The picked agent's details: docked on the right of a wide screen, floating on a narrow one. */
export function Inspector({ office, choreo }: { office: Office; choreo: Choreographer }) {
  useFeed((s) => s.version)
  const selected = useFeed((s) => s.selected)
  const pick = selected ? feed.state.workers.get(selected) : undefined
  const roomOf = useRoomOf(office, choreo)
  return pick ? <Details worker={pick} room={roomOf(pick.id)} /> : null
}

const timeOf = (w: WorkerView) => (w.status === 'waiting_human' ? `waiting ${elapsed(feed.state.now - w.since)}` : elapsed(feed.state.now - w.since))
const select = (id: string) => useFeed.setState({ selected: useFeed.getState().selected === id ? null : id })
const hover = (id: string | null) => useView.setState({ hovered: id })

/* ---------------- the label on each agent ---------------- */

function Label({ worker, refs, selected, hovered, dim }: { worker: WorkerView; refs: LabelRefs; selected: boolean; hovered: boolean; dim: boolean }) {
  const group = groupOf(worker.status)
  const kicker = group === 'needs' ? 'Waiting on you' : group === 'working' ? 'Now' : group === 'stuck' ? 'Stuck on' : 'Last'
  return (
    <div ref={(el) => { refs.current.labels[worker.id] = el }} className="ao-label" data-group={group} data-lod="pill"
      data-sel={selected ? '' : undefined} data-hover={hovered ? '' : undefined} data-dim={dim ? '' : undefined}
      style={{ visibility: 'hidden' }}>
      <span className="ao-stem" />
      <span className="ao-dot" />
      <div className="ao-box">
        <button type="button" className="ao-main" onClick={() => select(worker.id)} aria-pressed={selected}
          onPointerEnter={() => hover(worker.id)} onPointerLeave={() => hover(null)}
          aria-label={`${worker.name}, ${worker.profile.model ?? ''}, ${GROUP[group].label}, ${timeOf(worker)}`}>
          <Portrait id={worker.id} vendor={worker.profile.vendor} size={28} status={worker.status} />
          <span className="ao-body">
            <span className="ao-title">{worker.name}</span>
            <span className="ao-model"><VendorMark vendor={worker.profile.vendor} size={13} />{worker.profile.model}</span>
            <span className="ao-status">
              <b><StatusIcon group={group} size={12} />{GROUP[group].label}</b>
              <span className="font-mono tabular-nums">{timeOf(worker)}</span>
            </span>
          </span>
          <span className="ao-logo" title={worker.profile.model}><VendorMark vendor={worker.profile.vendor} size={13} /></span>
        </button>
        <div className="ao-extra">
          <p className={`ao-note ${group === 'needs' ? '' : 'ao-clamp-2'}`}>
            <span className="ao-kicker">{kicker}</span>
            {group === 'needs' ? worker.ask ?? worker.task?.title : worker.task?.title ?? noteOf(worker)}
          </p>
          {group === 'working' && worker.tools.length > 0 && (
            <ul className="ao-monitor" aria-label="Last steps">
              {worker.tools.slice(-3).map((t, i) => <li key={i}>{t.name} {t.summary}</li>)}
            </ul>
          )}
          {worker.task?.branch && (
            <span className="flex items-center gap-1 truncate font-mono text-[11px] text-[var(--ao-ink-3)]"><GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />{worker.task.branch}</span>
          )}
        </div>
      </div>
    </div>
  )
}

function Cluster({ roomId, name, workers, refs }: { roomId: string; name: string; workers: WorkerView[]; refs: LabelRefs }) {
  const counts = GROUPS.map((g) => [g, workers.filter((w) => groupOf(w.status) === g).length] as const).filter(([, n]) => n)
  const summary = counts.map(([g, n]) => `${n} ${GROUP[g].label.toLowerCase()}`).join(' · ')
  return (
    <div ref={(el) => { refs.current.clusters[roomId] = el }} className="ao-label ao-cluster" data-group="idle" data-lod="pill" style={{ visibility: 'hidden' }}>
      <span className="ao-stem" />
      <div className="ao-box">
        <button type="button" className="ao-main" aria-label={`${name}: ${summary}. Zoom in to see each agent`}
          onClick={() => refs.current.zoomTo?.(roomId)}>
          <span className="ao-cluster-faces">
            {workers.slice(0, 3).map((w) => <Portrait key={w.id} id={w.id} vendor={w.profile.vendor} size={22} />)}
          </span>
          <span className="ao-cluster-text">{name} <span>· {summary}</span></span>
        </button>
      </div>
    </div>
  )
}

function Edge({ worker, refs }: { worker: WorkerView; refs: LabelRefs }) {
  return (
    <button ref={(el) => { refs.current.edges[worker.id] = el }} type="button" className="ao-edge" style={{ visibility: 'hidden' }}
      onClick={() => useFeed.setState({ selected: worker.id })} aria-label={`${worker.name} needs you. Go to it`}>
      <Portrait id={worker.id} vendor={worker.profile.vendor} size={24} />
      <span className="ao-edge-name">{worker.name}</span>
      <span className="shrink-0">· Needs you</span>
      <ArrowRight data-arrow="" className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </button>
  )
}

/* ---------------- the team panel ---------------- */

function TeamPanel({ title, workers, roomOf }: { title: string; workers: WorkerView[]; roomOf: (id: string) => string | null }) {
  const { mode, playing, speed, now, span, traceName, error, selected, bridge, link } = useFeed()
  const { filter, query, hovered } = useView()
  const file = useRef<HTMLInputElement>(null)
  const [connecting, setConnecting] = useState(false)
  const live = mode === 'live'
  const stats = feed.state.stats.all
  const count = (g: Group) => workers.filter((w) => groupOf(w.status) === g).length
  const shown = workers.filter((w) => matches(w, filter, query))
  const chip = (key: Filter, label: string, n: number) => (
    <button key={key} type="button" className="ao-chip" data-group={key === 'all' ? undefined : key} data-has={n > 0}
      aria-pressed={filter === key} onClick={() => useView.setState({ filter: filter === key && key !== 'all' ? 'all' : key })}>
      {key !== 'all' && <StatusIcon group={key} size={13} />}
      <span>{label}</span><span className="ao-count">{n}</span>
    </button>
  )
  return (
    <aside aria-label="Agents" className={`ao-panel ${DOCK_LEFT} flex w-[min(22rem,calc(100vw-2rem))] flex-col overflow-hidden max-sm:bottom-auto max-sm:max-h-[45%] lg:w-[340px]`}>
      <header className="grid grid-cols-1 gap-3 border-[var(--ao-line-2)] border-b px-4 pt-3.5 pb-3">
        <div className="flex items-center gap-3">
          <button type="button" className="shrink-0 rounded-lg" aria-label="Fold the panel into faces" title="Fold the panel"
            onClick={() => useView.setState({ collapsed: true })}><BrandMark /></button>
          <div className="min-w-0 flex-1">
            <b className="block truncate font-semibold text-[15px] leading-tight">{title}</b>
            <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--ao-ink-3)]">
              {live ? <LinkDot link={link} /> : <Radio className="h-3 w-3" aria-hidden="true" />}
              <span className="truncate">
                {live
                  ? <>{link === 'open' ? 'Live' : link === 'connecting' ? 'Reconnecting' : 'Not connected'} · <span className="font-mono">{hostOf(bridge)}</span></>
                  : `${mode === 'simulator' ? 'Simulated team' : `Replay · ${traceName}`} · ${clock(now - (span?.[0] ?? 0))}`}
              </span>
            </span>
          </div>
          <div className="text-right leading-tight" title={stats.done + stats.failed ? `${Math.round((stats.done / (stats.done + stats.failed)) * 100)}% succeeded` : undefined}>
            <span className="block font-medium font-mono text-[16px] tabular-nums">{stats.done}</span>
            <span className="block whitespace-nowrap text-[11px] text-[var(--ao-ink-3)]">Tasks done</span>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {live ? (
            <button type="button" className="ao-btn" onClick={() => feed.disconnect()} title="Disconnect and show the simulated team">
              <Unplug className="h-3.5 w-3.5" aria-hidden="true" /> Disconnect
            </button>
          ) : (
            <>
              <button type="button" className="ao-btn ao-btn-primary w-[30px] px-0" aria-label={playing ? 'Pause' : 'Play'} onClick={() => useFeed.setState({ playing: !playing })}>
                {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </button>
              <div className="ao-seg" role="radiogroup" aria-label="Speed">
                {SPEEDS.map((x) => (
                  <button key={x} type="button" role="radio" aria-checked={speed === x} onClick={() => useFeed.setState({ speed: x })}>{x}×</button>
                ))}
              </div>
              <span className="flex-1" />
              <button type="button" className="ao-btn" aria-expanded={connecting} onClick={() => setConnecting(!connecting)} title="Show your real agents">
                <Plug className="h-3.5 w-3.5" aria-hidden="true" /> Connect
              </button>
              <button type="button" className="ao-btn w-[30px] px-0" onClick={() => file.current?.click()} title="Replay a trace" aria-label="Replay a trace">
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <input ref={file} type="file" accept=".ndjson,.jsonl,.json,.txt" className="hidden" onChange={async (e) => {
                const f = e.target.files?.[0]
                if (f) feed.loadTrace(f.name, await f.text())
                e.target.value = ''
              }} />
            </>
          )}
        </div>
        {!live && connecting && <ConnectForm onDone={() => setConnecting(false)} />}
        {span && (
          <div className="flex items-center gap-2">
            <input type="range" aria-label="Replay position" min={span[0]} max={span[1]} step={1000} value={now} className="flex-1 accent-[var(--ao-ink)]"
              onChange={(e) => { feed.seek(Number(e.target.value)); useFeed.setState({ now: Number(e.target.value) }) }} />
            <button type="button" className="ao-btn min-h-[26px]" onClick={() => feed.useSimulator()}>Simulator</button>
          </div>
        )}
        {error && <p role="alert" className="text-[11.5px] text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show agents by status">
          {chip('all', 'All', workers.length)}
          {chip('needs', 'Needs you', count('needs'))}
          {chip('working', 'Working', count('working'))}
          {count('stuck') > 0 && chip('stuck', 'Stuck', count('stuck'))}
          {chip('idle', 'Idle', count('idle'))}
        </div>
        <label className="flex h-9 items-center gap-2 rounded-lg border border-[var(--ao-line)] px-3 text-[var(--ao-ink-3)] focus-within:outline-2 focus-within:outline-[var(--ao-focus)]">
          <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">Search agents</span>
          <input value={query} onChange={(e) => useView.setState({ query: e.target.value })} placeholder="Search agents, models, tasks"
            spellCheck={false} className="min-w-0 flex-1 bg-transparent text-[13.5px] text-[var(--ao-ink)] outline-none placeholder:text-[var(--ao-ink-3)]" />
          {query && <button type="button" aria-label="Clear the search" onClick={() => useView.setState({ query: '' })}><X className="h-3.5 w-3.5" /></button>}
        </label>
      </header>
      <div className="ui-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {GROUPS.map((g) => {
          const list = shown.filter((w) => groupOf(w.status) === g).sort((a, b) => a.since - b.since)
          if (!list.length) return null
          return (
            <section key={g} data-group={g} aria-label={GROUP[g].label}>
              <div className="ao-group-head"><span>{GROUP[g].label}</span><span className="ao-count">{list.length}</span></div>
              <ul>
                {list.map((w) => (
                  <li key={w.id}>
                    <button type="button" className="ao-row" data-group={g} aria-pressed={selected === w.id} data-hover={hovered === w.id ? '' : undefined}
                      onClick={() => select(w.id)} onPointerEnter={() => hover(w.id)} onPointerLeave={() => hover(null)}
                      onFocus={() => hover(w.id)} onBlur={() => hover(null)}>
                      <span className="mt-0.5"><Portrait id={w.id} vendor={w.profile.vendor} size={34} status={w.status} /></span>
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="ao-row-title ao-clamp-2">{w.name}</span>
                        <span className="ao-row-meta flex flex-wrap items-center gap-x-1.5">
                          <span className="inline-flex items-center gap-1"><VendorMark vendor={w.profile.vendor} size={12} />{w.profile.model ?? w.profile.vendor}</span>
                          {roomOf(w.id) && <span className="ao-room">{roomOf(w.id)}</span>}
                          <span className="whitespace-nowrap font-mono tabular-nums">{timeOf(w)}</span>
                        </span>
                        <span className="ao-row-note ao-clamp-2">{noteOf(w)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
        {!shown.length && (
          <div className="grid justify-items-center gap-2 px-4 py-8 text-center text-[13px] text-[var(--ao-ink-2)]">
            {workers.length ? (
              <>
                <b className="text-[15px] text-[var(--ao-ink)]">No agents match</b>
                <span>Nothing fits the search or the status picked.</span>
                <button type="button" className="ao-btn" onClick={() => useView.setState({ filter: 'all', query: '' })}>Show everyone</button>
              </>
            ) : live && link === 'open'
              ? 'No agent has been active lately. Start a Claude Code, Codex or Antigravity session and it walks in.'
              : live ? 'Waiting for the bridge…' : 'Nobody is here yet.'}
          </div>
        )}
      </div>
    </aside>
  )
}

/** The panel folded: a column of faces, someone who needs you first; a click picks one. */
function Strip({ workers }: { workers: WorkerView[] }) {
  const selected = useFeed((s) => s.selected)
  const hovered = useView((s) => s.hovered)
  const sorted = GROUPS.flatMap((g) => workers.filter((w) => groupOf(w.status) === g).sort((a, b) => a.since - b.since))
  return (
    <aside aria-label="Agents" className={`ao-panel ${DOCK_LEFT.replace('bottom-4 ', '')} flex max-h-[calc(100%-2rem)] w-[64px] flex-col items-center overflow-hidden lg:max-h-none`}>
      <button type="button" className="mt-3 mb-2 shrink-0 rounded-lg" aria-label="Open the panel" title="Open the panel"
        onClick={() => useView.setState({ collapsed: false })}><BrandMark /></button>
      <ul className="ui-scroll grid min-h-0 justify-items-center gap-2.5 overflow-y-auto px-2 pt-2 pb-4">
        {sorted.map((w) => (
          <li key={w.id}>
            <button type="button" title={`${w.name} · ${GROUP[groupOf(w.status)].label}`} aria-pressed={selected === w.id}
              aria-label={`${w.name}, ${GROUP[groupOf(w.status)].label}`}
              className={`rounded-full p-1 ${selected === w.id || hovered === w.id ? 'bg-[var(--ao-surface-2)]' : ''}`}
              onClick={() => select(w.id)} onPointerEnter={() => hover(w.id)} onPointerLeave={() => hover(null)}>
              <Portrait id={w.id} vendor={w.profile.vendor} size={34} status={w.status} />
            </button>
          </li>
        ))}
      </ul>
    </aside>
  )
}

/** The office's mark: three floors, stacked. */
function BrandMark() {
  return (
    <svg viewBox="0 0 32 32" width={32} height={32} aria-hidden="true" className="shrink-0">
      <rect width="32" height="32" rx="8" fill="var(--ao-ink)" />
      <path d="M16 7l9 5-9 5-9-5z" fill="var(--ao-surface)" />
      <path d="M7 16l9 5 9-5M7 20l9 5 9-5" fill="none" stroke="var(--ao-surface)" strokeWidth="1.75" strokeLinejoin="round" opacity=".6" />
    </svg>
  )
}

/** Where the bridge is, and how to start it. */
function ConnectForm({ onDone }: { onDone: () => void }) {
  const [url, setUrl] = useState(DEFAULT_BRIDGE)
  return (
    <form className="grid gap-1.5 rounded-xl bg-[var(--ao-surface-2)] p-2.5 text-[11.5px]" onSubmit={(e) => {
      e.preventDefault()
      feed.connect(url)
      onDone()
    }}>
      <span className="text-[var(--ao-ink-2)] leading-snug">
        Run <code className="rounded bg-[var(--ao-line-2)] px-1 font-mono">npm run bridge</code> on the computer your agents run on
        (Claude Code, Codex, Antigravity), then connect to it.
      </span>
      <span className="flex gap-1">
        <input aria-label="Bridge address" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false}
          className="h-[30px] min-w-0 flex-1 rounded-lg border border-[var(--ao-line)] bg-[var(--ao-surface)] px-2 font-mono text-[11.5px]" />
        <button type="submit" className="ao-btn ao-btn-primary">Connect</button>
      </span>
    </form>
  )
}

function LinkDot({ link }: { link: string | null }) {
  const color = link === 'open' ? '#1e8a4c' : link === 'connecting' ? '#f0a015' : '#c62f26'
  return <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} aria-hidden="true" />
}

function hostOf(url: string | null) {
  try {
    return url ? new URL(url).host : ''
  } catch {
    return url ?? ''
  }
}

function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`
}

/* ---------------- the picked agent ---------------- */

function Details({ worker, room }: { worker: WorkerView; room: string | null }) {
  const group = groupOf(worker.status)
  const parent = worker.parentId ? feed.state.workers.get(worker.parentId) : undefined
  const helpers = [...feed.state.workers.values()].filter((w) => w.parentId === worker.id && w.endedAt === null)
  const section = 'grid gap-2.5 border-[var(--ao-line-2)] border-b p-4 last:border-0'
  const h3 = 'font-semibold text-[11px] text-[var(--ao-ink-3)] uppercase tracking-[0.05em]'
  return (
    <aside aria-label="Agent details" data-group={group}
      className={`ao-panel ui-scroll ${DOCK_RIGHT} max-h-[calc(100%-2rem)] w-[min(21rem,calc(100vw-2rem))] overflow-y-auto lg:max-h-none lg:w-[360px]`}>
      <header className="flex items-start gap-3 border-[var(--ao-line-2)] border-b p-4">
        <span className="m-1"><Portrait id={worker.id} vendor={worker.profile.vendor} size={46} status={worker.status} /></span>
        <div className="grid min-w-0 flex-1 gap-0.5">
          <h2 className="font-semibold text-[16px] leading-snug [overflow-wrap:anywhere]">{worker.name}</h2>
          <span className="flex flex-wrap items-center gap-x-1.5 text-[12.5px] text-[var(--ao-ink-3)]">
            <span className="inline-flex items-center gap-1"><VendorMark vendor={worker.profile.vendor} size={13} />{worker.profile.model ?? worker.profile.vendor}</span>
            {room && <span className="ao-room">{room}</span>}
            {worker.profile.host && <span>· {worker.profile.host}</span>}
          </span>
        </div>
        <button type="button" className="ao-btn w-[30px] shrink-0 px-0" aria-label="Close details" onClick={() => useFeed.setState({ selected: null })}><X className="h-4 w-4" /></button>
      </header>
      <section className={section}>
        <span className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1 rounded-full py-0.5 pr-2 pl-1.5 font-semibold text-[12px]"
            style={{ background: group === 'needs' ? GROUP.needs.solid : 'var(--st)', color: group === 'needs' ? '#14171c' : 'var(--si)' }}>
            <StatusIcon group={group} size={13} />{GROUP[group].label}
          </span>
          <span className="font-mono text-[12.5px] text-[var(--ao-ink-2)] tabular-nums">{timeOf(worker)}</span>
          {worker.profile.role && <span className="ml-auto text-[12px] text-[var(--ao-ink-3)]">{worker.profile.role}</span>}
        </span>
        {worker.task?.branch && <span className="flex items-center gap-1 font-mono text-[11.5px] text-[var(--ao-ink-3)]"><GitBranch className="h-3 w-3" />{worker.task.branch}</span>}
      </section>
      {group === 'needs' ? (
        <section className={section}>
          <h3 className={h3}>Waiting on you</h3>
          <p className="rounded-xl border-[1.5px] border-[var(--sc)] bg-[var(--st)] px-3.5 py-2.5 text-[14px] leading-relaxed">{worker.ask ?? worker.task?.title ?? 'It needs your answer.'}</p>
          <p className="text-[12px] text-[var(--ao-ink-3)]">Answer it where it runs{worker.profile.host ? ` (${hostName(worker.profile.host)})` : ''}: the viewer only watches.</p>
        </section>
      ) : (
        <section className={section}>
          <h3 className={h3}>{group === 'working' ? 'Now' : 'Last task'}</h3>
          <p className="text-[14.5px] leading-snug">{worker.task?.title ?? (worker.done ? 'Finished its last task' : 'No task yet')}</p>
        </section>
      )}
      {worker.tools.length > 0 && (
        <section className={section}>
          <h3 className={h3}>Recent steps</h3>
          <ol className="ao-monitor" data-group={group}>
            {worker.tools.slice(-6).map((t, i) => <li key={i}><span className="text-[var(--si)]">{t.name}</span> {t.summary}</li>)}
          </ol>
        </section>
      )}
      <section className={`${section} grid-cols-2`}>
        <Stat label="Tasks done" value={worker.done} />
        <Stat label="Failed" value={worker.failed} />
      </section>
      {(parent || helpers.length > 0) && (
        <section className={section}>
          <h3 className={h3}>{parent ? 'Working for' : 'Helpers'}</h3>
          <div className="flex flex-wrap gap-1.5">
            {[...(parent ? [parent] : []), ...helpers].map((w) => (
              <button key={w.id} type="button" className="ao-chip" onClick={() => useFeed.setState({ selected: w.id })}>
                <Portrait id={w.id} vendor={w.profile.vendor} size={18} />{w.name}
              </button>
            ))}
          </div>
        </section>
      )}
    </aside>
  )
}

const hostName = (host: string) => ({ 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' })[host] ?? host

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl bg-[var(--ao-surface-2)] px-3 py-2">
      <div className="font-medium font-mono text-[16px] tabular-nums">{value}</div>
      <div className="text-[11.5px] text-[var(--ao-ink-3)]">{label}</div>
    </div>
  )
}

/* ---------------- the caption ---------------- */

function Caption({ worker }: { worker: WorkerView | null }) {
  if (!worker) return null
  // its own tasks: done, failed, and the one in hand
  const count = worker.done + worker.failed + (worker.task ? 1 : 0)
  return (
    // the docked details panel says it all on a wide screen
    <div className="pointer-events-none absolute bottom-6 left-1/2 z-20 max-w-[calc(100%-2rem)] -translate-x-1/2 lg:hidden">
      <div className="flex items-center gap-3 whitespace-nowrap rounded-2xl bg-black/55 px-5 py-3 font-semibold text-white text-xl shadow-lg backdrop-blur">
        <Portrait id={worker.id} vendor={worker.profile.vendor} size={34} />
        <span className="min-w-0 truncate">{worker.name}</span>
        {worker.profile.model && <><span className="text-white/60">·</span><span>{worker.profile.model}</span></>}
        <span className="text-white/60">·</span>
        <span className="tabular-nums">{count} {count === 1 ? 'task' : 'tasks'}</span>
      </div>
    </div>
  )
}
