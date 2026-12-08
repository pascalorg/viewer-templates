import { create } from 'zustand'
import type { WorkerStatus } from '../../agents/events'
import type { WorkerView } from '../../agents/state'
import anthropic from './logos/anthropic.svg'
import google from './logos/google.svg'
import openai from './logos/openai.svg'

/* What the interface shows, apart from the agents themselves: the status filter and search of the
   team panel, the agent pointed at (lit in the panel and in the office at once), how much the
   labels over the agents say, and whether rooms are named. Kept for this visit only. */

/** The four ways the interface groups agents: someone who needs you first. */
export type Group = 'needs' | 'working' | 'idle' | 'stuck'
export type Filter = 'all' | Group
/** How much the labels say: by the camera's distance, or always the same. */
export type Density = 'auto' | 'pins' | 'pills'
import type { Daylight } from '../../agents/night'
export { type Daylight, isNight, NIGHT_AFTER_S } from '../../agents/night'

type ViewStore = {
  filter: Filter
  query: string
  /** The agent pointed at in the panel or the office. */
  hovered: string | null
  density: Density
  rooms: boolean
  /** The team panel folded into a column of faces. */
  collapsed: boolean
  daylight: Daylight
  /** Whether it is night now (from `daylight` and the quiet). */
  night: boolean
}

export const useView = create<ViewStore>(() => ({ filter: 'all', query: '', hovered: null, density: 'auto', rooms: false, collapsed: false, daylight: 'auto', night: false }))

export const groupOf = (status: WorkerStatus): Group =>
  status === 'waiting_human' ? 'needs' : status === 'working' ? 'working' : status === 'blocked' ? 'stuck' : 'idle'

/** Each group's label and colours: solid (rings, badges), ink (text on light), tint (fills). */
export const GROUP: Record<Group, { label: string; solid: string; ink: string; tint: string }> = {
  needs: { label: 'Needs you', solid: '#f0a015', ink: '#854000', tint: '#fff3d4' },
  working: { label: 'Working', solid: '#2563eb', ink: '#1d4fc4', tint: '#e7effe' },
  idle: { label: 'Idle', solid: '#7b8494', ink: '#434a57', tint: '#eef0f3' },
  stuck: { label: 'Stuck', solid: '#c62f26', ink: '#a8261e', tint: '#fde8e6' },
}
export const GROUPS: Group[] = ['needs', 'working', 'stuck', 'idle']

/** Whether a worker passes the panel's filter and search. */
export function matches(w: WorkerView, filter: Filter, query: string) {
  if (filter !== 'all' && groupOf(w.status) !== filter) return false
  const q = query.trim().toLowerCase()
  return !q || [w.name, w.profile.model, w.task?.title, w.profile.host].some((s) => s?.toLowerCase().includes(q))
}

/** A vendor's logo file (bundled), when there is one. Credits in ./logos/CREDITS.md. */
export const LOGOS: Record<string, string> = { anthropic, openai, google }
export const logoOf = (vendor?: string) => LOGOS[vendor?.toLowerCase() ?? '']

/** What an agent is doing, in a line: its question, its last step, or its task. */
export function noteOf(w: WorkerView): string {
  if (w.status === 'waiting_human') return w.ask ?? w.task?.title ?? 'Waiting for you'
  if (w.status === 'working') {
    const t = w.tools.at(-1)
    return t ? `${t.name} ${t.summary ?? ''}`.trim() : w.task?.title ?? 'Working'
  }
  if (w.status === 'blocked') return w.task?.title ?? 'Stuck'
  return w.done ? 'Finished its last task' : 'Waiting for work'
}
