import { useEffect } from 'react'
import { create } from 'zustand'
import { domainOf, type HassEntity, isOn, nameOf } from './entities'
import { useHass } from './hass/connection'

/* Shared optimistic state for Home Assistant device toggles, keyed by entity_id (or
   `<entity_id>:<subkey>` for attribute switches such as camera motion detection).

   Clicking any toggle in the app (left device list, 3D pins, Easy Access grid, or a device's
   control card) flips the displayed switch immediately and marks it pending until Home Assistant's
   `state_changed` confirms the new state. Timeout depends on the entity: media players (TVs waking
   over Wake-on-LAN) get a longer window for turn_on than lights or switches. If the service call
   fails or HA still reports the old state after the timeout, the switch reverts to the real state
   and records a brief failure — cleared immediately if HA's real state arrives afterwards. */

/** Default wait for Home Assistant to confirm a toggled state before reverting (ms). */
export const OPTIMISTIC_TIMEOUT_MS = 10_000
/** Media players (e.g. LG WebOS TVs waking over Wake-on-LAN) can take 25-45 s to report "on". */
export const MEDIA_PLAYER_TURN_ON_TIMEOUT_MS = 60_000
/** Turning a media player off is much faster than Wake-on-LAN boot, though still slower than a light. */
export const MEDIA_PLAYER_TURN_OFF_TIMEOUT_MS = 15_000
/** How long a failed toggle shows its red tint and error tooltip (ms). */
export const FAILURE_DISPLAY_MS = 3_500

/** How long to wait for Home Assistant to confirm a toggle on `key` toward `targetOn`. */
export function timeoutForToggle(key: string, targetOn: boolean): number {
  const entityId = key.split(':')[0] ?? key
  if (domainOf(entityId) === 'media_player') {
    return targetOn ? MEDIA_PLAYER_TURN_ON_TIMEOUT_MS : MEDIA_PLAYER_TURN_OFF_TIMEOUT_MS
  }
  return OPTIMISTIC_TIMEOUT_MS
}

/** Plain-English label shown in tooltips and status rows while a toggle is waiting on HA. */
export function pendingToggleLabel(targetOn: boolean): string {
  return targetOn ? 'Turning on…' : 'Turning off…'
}

export type PendingToggle = {
  targetOn: boolean
  seq: number
  timer: number
  label: string
}

export type FailedToggle = {
  targetOn: boolean
  message: string
  at: number
  timer: number
}

export type ToggleFailureNotice = {
  key: string
  targetOn: boolean
  label: string
  message: string
  at: number
}

type OptimisticToggleState = {
  pending: Record<string, PendingToggle>
  failed: Record<string, FailedToggle>
  lastFailure: ToggleFailureNotice | null
  trigger: (
    key: string,
    targetOn: boolean,
    run: () => Promise<boolean> | void,
    label?: string,
  ) => void
  confirm: (key: string, actualOn: boolean) => void
  clearFailure: (key: string) => void
  reset: () => void
}

let nextSeq = 0

function failEntry(
  set: (fn: (s: OptimisticToggleState) => Partial<OptimisticToggleState>) => void,
  get: () => OptimisticToggleState,
  key: string,
  targetOn: boolean,
  label: string,
  message: string,
) {
  const prevFail = get().failed[key]
  if (prevFail) window.clearTimeout(prevFail.timer)
  const at = Date.now()
  const timer = window.setTimeout(() => {
    set((s) => {
      const cur = s.failed[key]
      if (!cur || cur.at !== at) return {}
      const next = { ...s.failed }
      delete next[key]
      return { failed: next }
    })
  }, FAILURE_DISPLAY_MS)
  set((s) => ({
    failed: { ...s.failed, [key]: { targetOn, message, at, timer } },
    lastFailure: { key, targetOn, label, message, at },
  }))
}

export const useOptimisticToggles = create<OptimisticToggleState>((set, get) => ({
  pending: {},
  failed: {},
  lastFailure: null,

  trigger: (key, targetOn, run, label = key) => {
    const seq = ++nextSeq
    const prevPending = get().pending[key]
    if (prevPending) window.clearTimeout(prevPending.timer)
    const prevFailed = get().failed[key]
    if (prevFailed) window.clearTimeout(prevFailed.timer)

    const timeoutMs = timeoutForToggle(key, targetOn)
    const timer = window.setTimeout(() => {
      const cur = get().pending[key]
      if (!cur || cur.seq !== seq) return
      set((s) => {
        const next = { ...s.pending }
        delete next[key]
        return { pending: next }
      })
      failEntry(set, get, key, targetOn, label, 'Timed out waiting for Home Assistant')
    }, timeoutMs)

    set((s) => {
      const nextFailed = { ...s.failed }
      delete nextFailed[key]
      return {
        pending: { ...s.pending, [key]: { targetOn, seq, timer, label } },
        failed: nextFailed,
        ...(s.lastFailure?.key === key ? { lastFailure: null } : {}),
      }
    })

    const errorBefore = useHass.getState().error
    void Promise.resolve()
      .then<boolean | void>(() => run())
      .then(
        (ok) => {
          if (ok !== false) return
          const cur = get().pending[key]
          if (!cur || cur.seq !== seq) return
          window.clearTimeout(cur.timer)
          set((s) => {
            const next = { ...s.pending }
            delete next[key]
            return { pending: next }
          })
          const latestError = useHass.getState().error
          const message = latestError && latestError !== errorBefore
            ? latestError
            : 'Could not reach Home Assistant'
          failEntry(set, get, key, targetOn, label, message)
        },
        (err: unknown) => {
          const cur = get().pending[key]
          if (!cur || cur.seq !== seq) return
          window.clearTimeout(cur.timer)
          set((s) => {
            const next = { ...s.pending }
            delete next[key]
            return { pending: next }
          })
          const message = err instanceof Error && err.message
            ? err.message
            : 'Service call failed'
          failEntry(set, get, key, targetOn, label, message)
        },
      )
  },

  confirm: (key, actualOn) => {
    const cur = get().pending[key]
    if (!cur || cur.targetOn !== actualOn) return
    window.clearTimeout(cur.timer)
    set((s) => {
      const now = s.pending[key]
      if (!now || now.seq !== cur.seq) return {}
      const next = { ...s.pending }
      delete next[key]
      return { pending: next }
    })
  },

  clearFailure: (key) => {
    const prevFail = get().failed[key]
    const hadNotice = get().lastFailure?.key === key
    if (!prevFail && !hadNotice) return
    if (prevFail) window.clearTimeout(prevFail.timer)
    set((s) => {
      const nextFailed = { ...s.failed }
      delete nextFailed[key]
      return {
        failed: nextFailed,
        ...(s.lastFailure?.key === key ? { lastFailure: null } : {}),
      }
    })
  },

  reset: () => {
    const { pending, failed } = get()
    for (const p of Object.values(pending)) window.clearTimeout(p.timer)
    for (const f of Object.values(failed)) window.clearTimeout(f.timer)
    set({ pending: {}, failed: {}, lastFailure: null })
  },
}))

// Automatically settle pending toggles — and clear any lingering failure if HA reports the new
// state late — even if the component that started the toggle has since closed (e.g. RoomGrid).
useHass.subscribe((state, prev) => {
  if (prev.status === 'connected' && state.status !== 'connected') {
    useOptimisticToggles.getState().reset()
    return
  }
  if (state.entities === prev.entities) return
  const store = useOptimisticToggles.getState()
  for (const [key, entry] of Object.entries(store.pending)) {
    const entity = state.entities[key]
    if (!entity) continue
    const actualOn = isOn(entity)
    if (actualOn === entry.targetOn) store.confirm(key, actualOn)
  }
  for (const [key, fail] of Object.entries(store.failed)) {
    const entityId = key.split(':')[0] ?? key
    const nextEntity = state.entities[entityId]
    if (!nextEntity) continue
    const prevEntity = prev.entities[entityId]
    const changed = prevEntity !== undefined && prevEntity.state !== nextEntity.state
    if (changed || (key === entityId && isOn(nextEntity) === fail.targetOn)) {
      store.clearFailure(key)
    }
  }
  const notice = store.lastFailure
  if (notice) {
    const entityId = notice.key.split(':')[0] ?? notice.key
    const nextEntity = state.entities[entityId]
    const prevEntity = prev.entities[entityId]
    if (nextEntity && ((prevEntity !== undefined && prevEntity.state !== nextEntity.state) || (notice.key === entityId && isOn(nextEntity) === notice.targetOn))) {
      store.clearFailure(notice.key)
    }
  }
})

/** Resolves the displayed on/off state for `entity`, taking any in-flight optimistic toggle into account. */
export function effectiveIsOn(entity: HassEntity | undefined, pending?: Record<string, PendingToggle>): boolean {
  if (!entity) return false
  const pend = (pending ?? useOptimisticToggles.getState().pending)[entity.entity_id]
  return pend ? pend.targetOn : isOn(entity)
}

/**
 * Shared hook for any toggle UI element: returns the optimistic `on` state, whether it is waiting
 * on Home Assistant (`pending`, `pendingLabel`), and any recent failure state (`failed`, `error`, `failedAt`).
 */
export function useOptimisticToggle(key: string, actualOn: boolean) {
  const pend = useOptimisticToggles((s) => s.pending[key])
  const fail = useOptimisticToggles((s) => s.failed[key])

  useEffect(() => {
    if (pend && pend.targetOn === actualOn) {
      useOptimisticToggles.getState().confirm(key, actualOn)
    }
    if (fail && fail.targetOn === actualOn) {
      useOptimisticToggles.getState().clearFailure(key)
    }
  }, [key, actualOn, pend, fail])

  return {
    on: pend ? pend.targetOn : actualOn,
    pending: Boolean(pend),
    pendingLabel: pend ? pendingToggleLabel(pend.targetOn) : null,
    failed: Boolean(fail),
    failedAt: fail?.at ?? 0,
    error: fail?.message ?? null,
  }
}

export type ToggleCallFn = (
  domain: string,
  service: string,
  data: Record<string, unknown> & { entity_id: string },
) => Promise<boolean> | void

/**
 * Sends an explicit `turn_on` / `turn_off` for `entity` and flips its optimistic toggle state
 * immediately. Using explicit `turn_on`/`turn_off` (instead of blind `toggle`) keeps rapid
 * double-clicks aligned with what the user sees on screen.
 */
export function triggerEntityPower(
  call: ToggleCallFn,
  entity: HassEntity,
  targetOn: boolean,
) {
  const domain = domainOf(entity.entity_id)
  const serviceDomain = domain === 'group' ? 'homeassistant' : domain
  const service = targetOn ? 'turn_on' : 'turn_off'
  useOptimisticToggles.getState().trigger(
    entity.entity_id,
    targetOn,
    () => call(serviceDomain, service, { entity_id: entity.entity_id }),
    nameOf(entity),
  )
}

/** Flips `entity` from its currently displayed (possibly optimistic) on/off state. */
export function toggleEntityOptimistic(call: ToggleCallFn, entity: HassEntity) {
  const currentOn = effectiveIsOn(entity)
  triggerEntityPower(call, entity, !currentOn)
}
