import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { EventInput } from '../src/agents/events.ts'
import type { HookPayload } from './claude-code.ts'
import type { Hub } from './hub.ts'

/* What the viewer talks to. It listens on loopback only.

   GET  /events               the stream (Server-Sent Events): a snapshot, then each event as it happens
   GET  /                     a status line: how many agents, how many viewers
   POST /events               any program can add events: one JSON event, or an array
   POST /hooks/claude-code    Claude Code hooks (permission prompts, session end), sent with curl

   Who may read it: a page from localhost, from a Pascal viewer (`*.pascal-viewer.app`), or from an
   origin given with --allow-origin. Other web pages can't read the stream (no CORS for them) and
   can't post (a JSON body needs a preflight, which they fail). A request whose Host isn't loopback
   is refused, so a rebound DNS name can't reach it either. */

export type ServerOptions = {
  port: number
  host: string
  allowOrigins: string[]
  onHook: (hook: HookPayload) => void
}

const DEFAULT_ORIGINS = [/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/, /^https:\/\/([a-z0-9-]+\.)*pascal-viewer\.app$/]
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/
const MAX_BODY = 1 << 20

export function startServer(hub: Hub, opts: ServerOptions): Promise<Server> {
  const allowed = (origin: string) => DEFAULT_ORIGINS.some((re) => re.test(origin)) || opts.allowOrigins.includes(origin)
  let viewers = 0

  const server = createServer((req, res) => {
    const origin = req.headers.origin
    if (!LOOPBACK_HOST.test(req.headers.host ?? '')) return end(res, 403, 'Only loopback hosts.')
    if (origin) {
      if (!allowed(origin)) return end(res, 403, `Origin ${origin} is not allowed. Start the bridge with --allow-origin ${origin}.`)
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      // Chrome's Private/Local Network Access preflight, for a page on https reaching loopback
      if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true')
      res.setHeader('Access-Control-Max-Age', '600')
      return end(res, 204)
    }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname

    if (req.method === 'GET' && path === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' })
      res.write('retry: 2000\n\n')
      res.write(`data: ${JSON.stringify(hub.snapshot())}\n\n`)
      const off = hub.subscribe((e) => res.write(`data: ${JSON.stringify(e)}\n\n`))
      const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
      viewers++
      req.on('close', () => {
        off()
        clearInterval(ping)
        viewers--
      })
      return
    }
    if (req.method === 'GET' && path === '/') {
      return json(res, 200, { bridge: 'agent-office', agents: hub.size, viewers, stream: '/events' })
    }
    if (req.method === 'POST' && (path === '/events' || path === '/hooks/claude-code')) {
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return end(res, 415, 'Send Content-Type: application/json.')
      return body(req)
        .then((text) => {
          const data = JSON.parse(text) as unknown
          if (path === '/hooks/claude-code') {
            opts.onHook(data as HookPayload)
            return end(res, 204)
          }
          const list = (Array.isArray(data) ? data : [data]) as (EventInput & { ts?: number })[]
          for (const { ts, ...e } of list) {
            if (!e || typeof e.type !== 'string') throw new Error('Each event needs a "type".')
            hub.publish(e as EventInput, typeof ts === 'number' ? ts : Date.now())
          }
          json(res, 200, { accepted: list.length })
        })
        .catch((err: Error) => end(res, 400, err.message))
    }
    end(res, 404, 'Not found.')
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => resolve(server))
  })
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('Body too large.'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function end(res: ServerResponse, status: number, text?: string) {
  res.writeHead(status, text ? { 'Content-Type': 'text/plain' } : {})
  res.end(text)
}
