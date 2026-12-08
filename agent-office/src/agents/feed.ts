import { create } from 'zustand'
import { type OfficeEvent, parseTrace } from './events'
import { Simulator } from './simulator'
import { apply, emptyState, type OfficeState, sweep } from './state'

/* Where the office's events come from and the clock that plays them: the built-in simulator
   (endless), a recorded trace (an NDJSON file, with a scrubber), or a bridge to real agents (the
   bridge in `bridge/`, read as Server-Sent Events, on the wall clock). One store for the
   interface; the 3D scene reads `feed.state` directly every frame. */

export type FeedMode = 'simulator' | 'replay' | 'live'
/** The bridge connection: trying, streaming, or given up on (the browser retries until then). */
export type LinkState = 'connecting' | 'open' | 'unreachable'

export const DEFAULT_BRIDGE = 'http://127.0.0.1:4747'
const BRIDGE_KEY = 'agent-office:bridge'

type FeedStore = {
  mode: FeedMode
  playing: boolean
  speed: number
  /** The clock (ms): simulated time, or the trace's own. */
  now: number
  /** Replay only: the trace's first and last event times, and its name. */
  span: [number, number] | null
  traceName: string | null
  /** Bumped (a few times a second at most) when the state changed: the interface re-reads then. */
  version: number
  selected: string | null
  error: string | null
  /** Live only: the bridge's address and how the connection is doing. */
  bridge: string | null
  link: LinkState | null
}

export const useFeed = create<FeedStore>(() => ({
  mode: 'simulator', playing: true, speed: 1, now: 0, span: null, traceName: null, version: 0, selected: null, error: null, bridge: null, link: null,
}))

class Feed {
  state: OfficeState = emptyState()
  private sim: Simulator | null = new Simulator({ seed: seedFromLocation() })
  private trace: OfficeEvent[] = []
  private cursor = 0
  private lastPublish = 0
  private source: EventSource | null = null
  /** Bumped when the state is rebuilt from scratch (a seek, a new source): the scene resets then. */
  epoch = 0

  /** Advances the clock by `dtMs` of real time and folds in what happened. */
  tick(dtMs: number) {
    const store = useFeed.getState()
    if (store.mode === 'live') {
      // real agents: the wall clock, never paused
      this.state.now = Math.max(this.state.now, Date.now())
      sweep(this.state)
      return this.publish(this.state.now, false)
    }
    if (!store.playing) return this.publish(store.now, false)
    let now = store.now + dtMs * store.speed
    if (this.sim) {
      for (const e of this.sim.advance(now)) apply(this.state, e)
    } else {
      const end = this.trace.at(-1)?.ts ?? now
      if (now >= end) {
        now = end
        useFeed.setState({ playing: false })
      }
      while (this.cursor < this.trace.length && this.trace[this.cursor]!.ts <= now) apply(this.state, this.trace[this.cursor++]!)
    }
    this.state.now = now
    sweep(this.state)
    this.publish(now, false)
  }

  /** Replay only: jumps to `ts`, folding the trace from its start. */
  seek(ts: number) {
    if (this.sim || this.source) return
    this.state = emptyState()
    this.cursor = 0
    while (this.cursor < this.trace.length && this.trace[this.cursor]!.ts <= ts) apply(this.state, this.trace[this.cursor++]!)
    this.state.now = ts
    sweep(this.state)
    this.epoch++
    this.publish(ts, true)
  }

  loadTrace(name: string, text: string) {
    const events = parseTrace(text)
    if (!events.length) {
      useFeed.setState({ error: `${name} has no events this viewer reads (one JSON event per line, "v": 1).` })
      return
    }
    this.close()
    this.sim = null
    this.trace = events
    useFeed.setState({ mode: 'replay', span: [events[0]!.ts, events.at(-1)!.ts], traceName: name, playing: true, error: null, selected: null })
    this.seek(events[0]!.ts)
  }

  useSimulator() {
    this.close()
    this.sim = new Simulator({ seed: seedFromLocation() })
    this.trace = []
    this.state = emptyState()
    this.epoch++
    useFeed.setState({ mode: 'simulator', span: null, traceName: null, playing: true, now: 0, error: null, selected: null, bridge: null, link: null })
    this.publish(0, true)
  }

  /** Follows a bridge: a snapshot of who is here, then each event as it happens. The browser
      reconnects by itself, and every reconnect starts with a fresh snapshot. */
  connect(url: string) {
    const base = url.trim().replace(/\/+$/, '').replace(/\/events$/, '') || DEFAULT_BRIDGE
    let stream: URL
    try {
      stream = new URL(`${base}/events`)
    } catch {
      useFeed.setState({ error: `${url} is not an address.` })
      return
    }
    this.close()
    this.sim = null
    this.trace = []
    this.state = emptyState()
    this.state.now = Date.now()
    this.epoch++
    try {
      sessionStorage.setItem(BRIDGE_KEY, base)
    } catch {
      // storage off: it just won't reconnect on reload
    }
    useFeed.setState({ mode: 'live', bridge: base, link: 'connecting', span: null, traceName: null, playing: true, speed: 1, error: null, selected: null })
    const source = new EventSource(stream)
    this.source = source
    let opened = false
    source.onopen = () => {
      opened = true
      useFeed.setState({ link: 'open', error: null })
    }
    source.onerror = () => {
      if (this.source !== source) return
      useFeed.setState({
        link: opened ? 'connecting' : 'unreachable',
        error: opened ? null : `Can't reach the bridge at ${base}. Is it running (npm run bridge)?`,
      })
    }
    source.onmessage = (m) => {
      if (this.source !== source) return
      let e: OfficeEvent
      try {
        e = JSON.parse(m.data)
      } catch {
        return
      }
      if (!e || e.v !== 1 || typeof e.type !== 'string') return
      if (e.type === 'snapshot') {
        // a fresh start (first connect or a reconnect): everyone appears in place
        this.state = emptyState()
        this.epoch++
      }
      apply(this.state, e)
      this.state.now = Math.max(this.state.now, Date.now())
      this.publish(this.state.now, e.type === 'snapshot')
    }
  }

  /** Stops following the bridge and goes back to the simulated team. */
  disconnect() {
    try {
      sessionStorage.removeItem(BRIDGE_KEY)
    } catch {
      // nothing to forget
    }
    this.useSimulator()
  }

  private close() {
    this.source?.close()
    this.source = null
  }

  /** The simulator's first `minutes` as an NDJSON trace: a sample to replay, or to start a bridge from. */
  sampleTrace(minutes = 30): string {
    const sim = new Simulator({ seed: seedFromLocation() })
    return sim.advance(minutes * 60_000).map((e) => JSON.stringify(e)).join('\n') + '\n'
  }

  private publish(now: number, force: boolean) {
    const t = performance.now()
    if (!force && t - this.lastPublish < 250) return
    this.lastPublish = t
    useFeed.setState((s) => ({ now, version: s.version + 1 }))
  }
}

function seedFromLocation() {
  const seed = Number(new URLSearchParams(location.search).get('seed'))
  return Number.isFinite(seed) && seed > 0 ? seed : 7
}

/** `?bridge=<url>` on the address, or the bridge this tab used last. */
function bridgeFromLocation(): string | null {
  const param = new URLSearchParams(location.search).get('bridge')
  if (param !== null) return param || DEFAULT_BRIDGE
  try {
    return sessionStorage.getItem(BRIDGE_KEY)
  } catch {
    return null
  }
}

export const feed = new Feed()
const initialBridge = bridgeFromLocation()
if (initialBridge) feed.connect(initialBridge)
