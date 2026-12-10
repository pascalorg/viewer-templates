/* TV-specific control card for Home Assistant `media_player` entities with `device_class: "tv"`
   or running on the LG `webostv` integration. Keeps power on the shared optimistic toggle (long
   Wake-on-LAN timeout), offers a recognisable app/input switcher from `source_list`, a tactile
   D-pad + channel remote, volume & playback, and a collapsed secondary section for sound output,
   TV toast messages, and opening URLs on webOS. */

import {
  mdiApple,
  mdiApps,
  mdiArrowLeft,
  mdiCheck,
  mdiChevronDown,
  mdiChevronLeft,
  mdiChevronRight,
  mdiChevronUp,
  mdiCog,
  mdiGamepadVariant,
  mdiHome,
  mdiImageFrame,
  mdiMenu,
  mdiMessageTextOutline,
  mdiMovieOpen,
  mdiMusicNote,
  mdiNetflix,
  mdiOpenInNew,
  mdiPause,
  mdiPlay,
  mdiPlayPause,
  mdiPlex,
  mdiPower,
  mdiSend,
  mdiSkipNext,
  mdiSkipPrevious,
  mdiSpeaker,
  mdiSpotify,
  mdiStop,
  mdiTelevision,
  mdiTelevisionClassic,
  mdiTelevisionPlay,
  mdiTwitch,
  mdiVideoInputHdmi,
  mdiVolumeHigh,
  mdiVolumeMinus,
  mdiVolumeOff,
  mdiVolumePlus,
  mdiWeb,
  mdiYoutube,
} from '@mdi/js'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isOn as isEntityOn, type HassEntities, type HassEntity } from '../entities'
import { useHass } from '../hass/connection'
import type { EntityFormatters } from '../hass/names'
import { triggerEntityPower, useOptimisticToggle } from '../optimisticToggle'
import { ControlSlider } from './ControlSlider'
import {
  cleanupMediaTitle,
  computeMediaDescription,
  handleMediaControlClick,
  MediaPlayerEntityFeature,
} from './mediaPlayer'
import { MdiIcon } from './MdiIcon'
import { createDebounce } from './pendingSync'
import { HA_COLORS, type ServiceCallFn, supportsFeature, UNAVAILABLE } from './stateColors'
import { useRemoteFor } from './TvRemotePad'

/** True when `entity` is a TV media player (either by `device_class` or by `webostv` integration). */
export function isTvMediaPlayer(entity: HassEntity, platform?: string): boolean {
  return (
    entity.attributes.device_class === 'tv' ||
    platform === 'webostv' ||
    'sound_output' in entity.attributes
  )
}

type SourceVisual = { icon: string; accent: string }

/** Sorts active source, HDMI/Live TV inputs, and top streaming apps ahead of secondary/bloatware apps. */
function sourcePriority(name: string, active: boolean): number {
  if (active) return 0
  const n = name.toLowerCase()
  if (/^hdmi\b/.test(n) || n === 'live tv') return 1
  if (/(netflix|youtube|prime video|disney\+|apple tv|spotify)/.test(n)) return 2
  if (/(hbo|max|plex|hulu|peacock|crunchyroll|twitch|web browser)/.test(n)) return 3
  return 4
}

/** Recognisable built-in icon and accent colour for common TV apps and inputs (no external fetches). */
function sourceVisual(name: string): SourceVisual {
  const n = name.toLowerCase()
  if (n.includes('netflix')) return { icon: mdiNetflix, accent: '#e50914' }
  if (n.includes('youtube')) return { icon: mdiYoutube, accent: '#ff0000' }
  if (n.includes('prime') || n.includes('amazon')) return { icon: mdiTelevisionPlay, accent: '#00a8e1' }
  if (n.includes('disney')) return { icon: mdiMovieOpen, accent: '#1a56db' }
  if (n.includes('apple') || n.includes('airplay')) return { icon: mdiApple, accent: '#71717a' }
  if (n.includes('spotify')) return { icon: mdiSpotify, accent: '#1db954' }
  if (n.includes('plex')) return { icon: mdiPlex, accent: '#e5a00d' }
  if (n.includes('twitch')) return { icon: mdiTwitch, accent: '#9146ff' }
  if (/\b(hbo|max|hulu|paramount|peacock|crunchyroll|jellyfin|kodi|stremio|cinema|movie)\b/.test(n)) {
    return { icon: mdiMovieOpen, accent: '#7c3aed' }
  }
  if (/\b(hdmi|av|component|displayport|pc|dvi|vga)\b/.test(n)) {
    return { icon: mdiVideoInputHdmi, accent: '#0284c7' }
  }
  if (n.includes('live tv') || n.includes('channel') || n.includes('antenna') || n.includes('tuner')) {
    return { icon: mdiTelevisionClassic, accent: '#059669' }
  }
  if (n.includes('browser') || n.includes('internet') || n.includes('web')) {
    return { icon: mdiWeb, accent: '#4f46e5' }
  }
  if (/\b(ps4|ps5|playstation|xbox|nintendo|switch|game|geforce|steam)\b/.test(n)) {
    return { icon: mdiGamepadVariant, accent: '#8b5cf6' }
  }
  if (n.includes('music') || n.includes('radio') || n.includes('tidal') || n.includes('deezer')) {
    return { icon: mdiMusicNote, accent: '#ec4899' }
  }
  if (n.includes('gallery') || n.includes('art') || n.includes('photo')) {
    return { icon: mdiImageFrame, accent: '#d97706' }
  }
  if (n.includes('home') || n.includes('dashboard')) return { icon: mdiHome, accent: '#0891b2' }
  if (n.includes('setting')) return { icon: mdiCog, accent: '#64748b' }
  return { icon: mdiApps, accent: '#64748b' }
}

/** Standard LG webOS `select_sound_output` values and plain-English labels. */
const WEBOSTV_SOUND_OUTPUTS: { value: string; label: string }[] = [
  { value: 'tv_speaker', label: 'TV Speaker' },
  { value: 'external_arc', label: 'HDMI ARC / eARC' },
  { value: 'external_optical', label: 'Optical' },
  { value: 'bt_soundbar', label: 'Bluetooth / Soundbar' },
  { value: 'external_speaker', label: 'External Speaker' },
  { value: 'headphone', label: 'Headphones' },
  { value: 'lineout', label: 'Line Out' },
  { value: 'tv_external_speaker', label: 'TV + Optical' },
  { value: 'tv_speaker_headphone', label: 'TV + Headphones' },
  { value: 'wisa_speaker', label: 'WiSA Speakers' },
]

function formatSoundOutput(value: string): string {
  const known = WEBOSTV_SOUND_OUTPUTS.find((o) => o.value === value)
  if (known) return known.label
  return value.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

type RemoteAction =
  | 'UP'
  | 'DOWN'
  | 'LEFT'
  | 'RIGHT'
  | 'ENTER'
  | 'BACK'
  | 'HOME'
  | 'MENU'
  | 'CHANNELUP'
  | 'CHANNELDOWN'

const ANDROID_KEY_MAP: Record<RemoteAction, string> = {
  UP: 'DPAD_UP',
  DOWN: 'DPAD_DOWN',
  LEFT: 'DPAD_LEFT',
  RIGHT: 'DPAD_RIGHT',
  ENTER: 'DPAD_CENTER',
  BACK: 'BACK',
  HOME: 'HOME',
  MENU: 'MENU',
  CHANNELUP: 'CHANNEL_UP',
  CHANNELDOWN: 'CHANNEL_DOWN',
}

const VOLUME_STEP_PCT = 2

export type MoreInfoTvProps = {
  entity: HassEntity
  entities?: HassEntities
  call: ServiceCallFn
  formatters: EntityFormatters
}

export function MoreInfoTv({ entity, entities, call, formatters }: MoreInfoTvProps) {
  const platform = useHass((s) => s.registryOf[entity.entity_id]?.platform)
  const isWebOs = platform === 'webostv' || 'sound_output' in entity.attributes
  const siblingRemote = useRemoteFor(entity, entities)
  const siblingPlatform = useHass((s) => (siblingRemote ? s.registryOf[siblingRemote.entity_id]?.platform : undefined))

  const actualOn = isEntityOn(entity)
  const unavailable = entity.state === UNAVAILABLE
  const optimistic = useOptimisticToggle(entity.entity_id, actualOn)

  const a = entity.attributes
  const currentSource = typeof a.source === 'string' && a.source.trim() ? a.source : null
  const sourceList = useMemo(() => {
    const raw = Array.isArray(a.source_list)
      ? a.source_list.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : []
    return [...raw].sort((x, y) => {
      const px = sourcePriority(x, x === currentSource)
      const py = sourcePriority(y, y === currentSource)
      return px - py || x.localeCompare(y)
    })
  }, [a.source_list, currentSource])
  const mediaTitle = cleanupMediaTitle(typeof a.media_title === 'string' ? a.media_title : undefined)
  const mediaDesc = computeMediaDescription(entity)
  const isPlaying = entity.state === 'playing'
  const isPaused = entity.state === 'paused'

  // Brief optimistic source highlight while the TV switches apps/inputs.
  const [switchingSource, setSwitchingSource] = useState<string | null>(null)
  const switchTimerRef = useRef<number | null>(null)
  useEffect(() => {
    if (switchingSource && currentSource === switchingSource) {
      setSwitchingSource(null)
    }
  }, [currentSource, switchingSource])
  useEffect(() => () => {
    if (switchTimerRef.current !== null) window.clearTimeout(switchTimerRef.current)
  }, [])

  // Instant visual press feedback for fire-and-forget remote & step keys.
  const [pressedKey, setPressedKey] = useState<string | null>(null)
  const [lastFeedback, setLastFeedback] = useState<string | null>(null)
  const pressTimerRef = useRef<number | null>(null)
  const feedbackTimerRef = useRef<number | null>(null)

  const flashPress = useCallback((key: string, label: string) => {
    setPressedKey(key)
    setLastFeedback(label)
    if (pressTimerRef.current !== null) window.clearTimeout(pressTimerRef.current)
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
    pressTimerRef.current = window.setTimeout(() => setPressedKey(null), 180)
    feedbackTimerRef.current = window.setTimeout(() => setLastFeedback(null), 1600)
  }, [])

  useEffect(() => () => {
    if (pressTimerRef.current !== null) window.clearTimeout(pressTimerRef.current)
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current)
  }, [])

  // Volume slider (debounced like MoreInfoMediaPlayer).
  const entityRef = useRef(entity)
  entityRef.current = entity
  const sendVolume = useCallback(
    (pct: number) => {
      void call('media_player', 'volume_set', {
        entity_id: entityRef.current.entity_id,
        volume_level: Math.min(1, Math.max(0, pct / 100)),
      })
    },
    [call],
  )
  const debouncedVolumeSet = useMemo(() => createDebounce(sendVolume, 350), [sendVolume])
  useEffect(() => () => debouncedVolumeSet.cancel(), [debouncedVolumeSet])

  // Secondary section (collapsed by default).
  const [moreOpen, setMoreOpen] = useState(false)
  const [toastMsg, setToastMsg] = useState('')
  const [toastStatus, setToastStatus] = useState<'idle' | 'sent' | 'error'>('idle')
  const [urlInput, setUrlInput] = useState('')
  const [urlStatus, setUrlStatus] = useState<'idle' | 'sent' | 'error'>('idle')

  const canRemote = isWebOs || (Boolean(siblingRemote) && siblingRemote?.state !== UNAVAILABLE)

  const sendRemote = useCallback(
    (action: RemoteAction, label: string) => {
      flashPress(action, label)
      if (isWebOs) {
        void call('webostv', 'button', {
          entity_id: entityRef.current.entity_id,
          button: action,
        })
        return
      }
      if (siblingRemote) {
        const key = ANDROID_KEY_MAP[action]
        const command = siblingPlatform === 'androidtv' ? `input keyevent KEYCODE_${key}` : key
        void call('remote', 'send_command', {
          entity_id: siblingRemote.entity_id,
          command,
        })
      }
    },
    [call, flashPress, isWebOs, siblingPlatform, siblingRemote],
  )

  const selectSource = (source: string) => {
    setSwitchingSource(source)
    if (switchTimerRef.current !== null) window.clearTimeout(switchTimerRef.current)
    switchTimerRef.current = window.setTimeout(() => setSwitchingSource(null), 2500)
    void call('media_player', 'select_source', {
      entity_id: entity.entity_id,
      source,
    })
  }

  const handleSendToast = async () => {
    const message = toastMsg.trim()
    if (!message) return
    setToastStatus('idle')
    // Uses webOS's native SSAP toast endpoint (identical to HA's webostv notify platform) keyed
    // by `entity_id`, so it works even when the entity was renamed away from the config entry title.
    const ok = await call('webostv', 'command', {
      entity_id: entity.entity_id,
      command: 'system.notifications/createToast',
      payload: { message, iconData: '', iconExtension: '' },
    })
    if (ok === false) {
      setToastStatus('error')
      return
    }
    setToastMsg('')
    setToastStatus('sent')
    window.setTimeout(() => setToastStatus('idle'), 2000)
  }

  const handleOpenUrl = async () => {
    const raw = urlInput.trim()
    if (!raw) return
    const target = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    setUrlStatus('idle')
    const ok = await call('webostv', 'command', {
      entity_id: entity.entity_id,
      command: 'system.launcher/open',
      payload: { target },
    })
    if (ok === false) {
      setUrlStatus('error')
      return
    }
    setUrlInput('')
    setUrlStatus('sent')
    window.setTimeout(() => setUrlStatus('idle'), 2000)
  }

  const supportsMute = supportsFeature(entity, MediaPlayerEntityFeature.VOLUME_MUTE)
  const supportsVolumeSet = supportsFeature(entity, MediaPlayerEntityFeature.VOLUME_SET)
  const supportsVolumeStep = supportsFeature(entity, MediaPlayerEntityFeature.VOLUME_STEP)
  const showVolume = supportsVolumeSet || supportsVolumeStep || supportsMute
  const isMuted = a.is_volume_muted === true
  const volumePct = typeof a.volume_level === 'number' ? Math.round(a.volume_level * 100) : 0

  const showTransport =
    (isPlaying || isPaused || Boolean(mediaTitle)) &&
    (supportsFeature(entity, MediaPlayerEntityFeature.PLAY) ||
      supportsFeature(entity, MediaPlayerEntityFeature.PAUSE) ||
      supportsFeature(entity, MediaPlayerEntityFeature.PREVIOUS_TRACK) ||
      supportsFeature(entity, MediaPlayerEntityFeature.NEXT_TRACK))

  const currentSoundOutput = typeof a.sound_output === 'string' ? a.sound_output : ''
  const soundOutputOptions = useMemo(() => {
    if (isWebOs) {
      const list = [...WEBOSTV_SOUND_OUTPUTS]
      if (currentSoundOutput && !list.some((o) => o.value === currentSoundOutput)) {
        list.unshift({ value: currentSoundOutput, label: formatSoundOutput(currentSoundOutput) })
      }
      return list
    }
    if (Array.isArray(a.sound_mode_list)) {
      return a.sound_mode_list
        .filter((s): s is string => typeof s === 'string')
        .map((value) => ({ value, label: formatters.formatEntityAttributeValue(entity, 'sound_mode', value) }))
    }
    return []
  }, [a.sound_mode_list, currentSoundOutput, entity, formatters, isWebOs])

  const hasSecondary = isWebOs || soundOutputOptions.length > 0

  const headerVisual = actualOn && currentSource ? sourceVisual(currentSource) : null
  const headerPrimary = optimistic.pendingLabel
    ? optimistic.pendingLabel
    : unavailable
      ? 'Unavailable'
      : !actualOn
        ? 'TV is off'
        : currentSource ?? formatters.formatEntityState(entity)
  const headerSecondary = !actualOn
    ? (optimistic.pending && optimistic.on ? 'Waking TV over network…' : null)
    : mediaTitle || (mediaDesc && mediaDesc !== currentSource ? mediaDesc : currentSoundOutput ? formatSoundOutput(currentSoundOutput) : null)

  const canPower = !unavailable && (
    optimistic.on
      ? (supportsFeature(entity, MediaPlayerEntityFeature.TURN_OFF) || isWebOs)
      : (supportsFeature(entity, MediaPlayerEntityFeature.TURN_ON) || isWebOs)
  )

  // `inline` keys (Back / Home / Menu) lay their icon and label out side by side; the rest centre one glyph.
  const remoteBtnClass = (key: string, primary = false, inline = false) =>
    `${inline ? 'flex items-center justify-center gap-1.5' : 'grid place-items-center'} cursor-pointer transition-[transform,background-color,color,box-shadow] duration-100 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 ${
      pressedKey === key
        ? 'scale-95 bg-foreground text-background shadow-sm'
        : primary
          ? 'bg-foreground text-background hover:opacity-90'
          : 'bg-foreground/8 text-foreground hover:bg-foreground/15'
    }`

  return (
    <div className="flex flex-col gap-4">
      {/* 1. Header: current source/title + optimistic power button */}
      <div className="flex items-center gap-3 rounded-xl bg-foreground/5 px-3 py-2.5">
        <span
          className="grid size-10 shrink-0 place-items-center rounded-xl transition-colors"
          style={
            headerVisual
              ? { backgroundColor: `color-mix(in srgb, ${headerVisual.accent} 16%, transparent)`, color: headerVisual.accent }
              : undefined
          }
        >
          <MdiIcon
            path={headerVisual ? headerVisual.icon : mdiTelevision}
            size={22}
            className={headerVisual ? undefined : 'text-muted-foreground'}
          />
        </span>
        <div className="grid min-w-0 flex-1 gap-0.5">
          <b className="truncate font-semibold text-sm leading-tight">{headerPrimary}</b>
          {headerSecondary && (
            <span className="truncate text-muted-foreground text-xs leading-tight">{headerSecondary}</span>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={optimistic.on}
          aria-busy={optimistic.pending || undefined}
          aria-label={optimistic.on ? 'Turn TV off' : 'Turn TV on'}
          title={
            optimistic.failed
              ? (optimistic.error ?? 'Failed to update')
              : (optimistic.pendingLabel ?? (optimistic.on ? 'Turn TV off' : 'Turn TV on'))
          }
          disabled={!canPower}
          onClick={() => triggerEntityPower(call, entity, !optimistic.on)}
          className={`grid size-10 shrink-0 cursor-pointer place-items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40 ${
            optimistic.failed
              ? 'ha-switch-shake bg-red-500/20 text-red-600 ring-2 ring-red-500/75 dark:text-red-400'
              : optimistic.on
                ? optimistic.pending
                  ? 'bg-foreground/75 text-background'
                  : 'bg-foreground text-background hover:opacity-90'
                : 'bg-foreground/10 text-foreground hover:bg-foreground/18'
          }`}
        >
          {optimistic.pending ? (
            <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-current/30 border-t-current" />
          ) : (
            <MdiIcon path={mdiPower} size={20} />
          )}
        </button>
      </div>

      {/* Off / unavailable compact state — no wall of disabled controls */}
      {!actualOn ? (
        <div className="flex flex-col items-center gap-2.5 rounded-xl border border-border/50 bg-foreground/[0.03] px-4 py-5 text-center">
          <MdiIcon path={mdiTelevision} size={28} className="text-muted-foreground/70" />
          <p className="m-0 text-muted-foreground text-xs leading-relaxed">
            {unavailable
              ? 'This TV is currently unavailable in Home Assistant.'
              : optimistic.pending && optimistic.on
                ? 'Turning on… LG webOS TVs can take up to 30 seconds to wake up.'
                : 'TV is off. Turn it on to switch inputs, adjust volume, or use the remote.'}
          </p>
          {!unavailable && !optimistic.pending && canPower && (
            <button
              type="button"
              onClick={() => triggerEntityPower(call, entity, true)}
              className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-foreground px-4 py-1.5 font-medium text-background text-xs transition-opacity hover:opacity-90"
            >
              <MdiIcon path={mdiPower} size={15} />
              Turn on TV
            </button>
          )}
        </div>
      ) : (
        <>
          {/* 2. What's on: apps & inputs grid from source_list */}
          {sourceList.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="font-medium text-muted-foreground text-xs">What&apos;s on</span>
                {currentSource && (
                  <span className="max-w-[60%] truncate text-muted-foreground text-[11px]">{currentSource}</span>
                )}
              </div>
              <div className="ui-scroll grid max-h-44 grid-cols-2 gap-1.5 overflow-y-auto pr-0.5">
                {sourceList.map((src) => {
                  const visual = sourceVisual(src)
                  const active = (switchingSource ?? currentSource) === src
                  const switching = switchingSource === src && currentSource !== src
                  return (
                    <button
                      key={src}
                      type="button"
                      aria-pressed={active}
                      title={src}
                      onClick={() => selectSource(src)}
                      className={`flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition-[background-color,color,transform] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                        active
                          ? 'bg-foreground font-medium text-background shadow-sm'
                          : 'bg-foreground/[0.05] text-foreground hover:bg-foreground/10'
                      }`}
                    >
                      <span
                        className="grid size-6 shrink-0 place-items-center rounded-lg"
                        style={
                          active
                            ? { backgroundColor: 'color-mix(in srgb, var(--background) 18%, transparent)' }
                            : { backgroundColor: `color-mix(in srgb, ${visual.accent} 16%, transparent)`, color: visual.accent }
                        }
                      >
                        <MdiIcon path={visual.icon} size={15} />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{src}</span>
                      {switching && (
                        <span aria-hidden="true" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current/30 border-t-current" />
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* 3. Remote: D-pad + OK + Channel rocker + Back / Home / Menu */}
          {canRemote && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between px-0.5">
                <span className="font-medium text-muted-foreground text-xs">Remote</span>
                <span className="text-muted-foreground text-[11px]" aria-live="polite">
                  {lastFeedback ? `Sent ${lastFeedback}` : ''}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3" dir="ltr">
                {/* Compact D-pad */}
                <div className="grid flex-1 grid-cols-3 gap-1.5">
                  <span aria-hidden="true" />
                  <button
                    type="button"
                    aria-label="Up"
                    title="Up"
                    onClick={() => sendRemote('UP', 'Up')}
                    className={`${remoteBtnClass('UP')} h-10 rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronUp} size={22} />
                  </button>
                  <span aria-hidden="true" />

                  <button
                    type="button"
                    aria-label="Left"
                    title="Left"
                    onClick={() => sendRemote('LEFT', 'Left')}
                    className={`${remoteBtnClass('LEFT')} h-10 rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronLeft} size={22} />
                  </button>
                  <button
                    type="button"
                    aria-label="OK"
                    title="OK"
                    onClick={() => sendRemote('ENTER', 'OK')}
                    className={`${remoteBtnClass('ENTER', true)} h-10 rounded-xl font-semibold text-xs`}
                  >
                    OK
                  </button>
                  <button
                    type="button"
                    aria-label="Right"
                    title="Right"
                    onClick={() => sendRemote('RIGHT', 'Right')}
                    className={`${remoteBtnClass('RIGHT')} h-10 rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronRight} size={22} />
                  </button>

                  <span aria-hidden="true" />
                  <button
                    type="button"
                    aria-label="Down"
                    title="Down"
                    onClick={() => sendRemote('DOWN', 'Down')}
                    className={`${remoteBtnClass('DOWN')} h-10 rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronDown} size={22} />
                  </button>
                  <span aria-hidden="true" />
                </div>

                {/* Channel Up / Down rocker */}
                <div className="flex w-14 flex-col items-center gap-1 rounded-2xl bg-foreground/[0.04] p-1">
                  <button
                    type="button"
                    aria-label="Channel up"
                    title="Channel up"
                    onClick={() => sendRemote('CHANNELUP', 'Channel +')}
                    className={`${remoteBtnClass('CHANNELUP')} h-11 w-full rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronUp} size={20} />
                  </button>
                  <span className="select-none font-medium text-[10px] text-muted-foreground tracking-wide">CH</span>
                  <button
                    type="button"
                    aria-label="Channel down"
                    title="Channel down"
                    onClick={() => sendRemote('CHANNELDOWN', 'Channel −')}
                    className={`${remoteBtnClass('CHANNELDOWN')} h-11 w-full rounded-xl`}
                  >
                    <MdiIcon path={mdiChevronDown} size={20} />
                  </button>
                </div>
              </div>

              {/* Navigation row: Back, Home, Menu */}
              <div className="grid grid-cols-3 gap-1.5" dir="ltr">
                <button
                  type="button"
                  aria-label="Back"
                  title="Back"
                  onClick={() => sendRemote('BACK', 'Back')}
                  className={`${remoteBtnClass('BACK', false, true)} h-10 rounded-xl font-medium text-xs`}
                >
                  <MdiIcon path={mdiArrowLeft} size={16} />
                  <span>Back</span>
                </button>
                <button
                  type="button"
                  aria-label="Home"
                  title="Home"
                  onClick={() => sendRemote('HOME', 'Home')}
                  className={`${remoteBtnClass('HOME', false, true)} h-10 rounded-xl font-medium text-xs`}
                >
                  <MdiIcon path={mdiHome} size={16} />
                  <span>Home</span>
                </button>
                <button
                  type="button"
                  aria-label="Menu"
                  title="Menu / Settings"
                  onClick={() => sendRemote('MENU', 'Menu')}
                  className={`${remoteBtnClass('MENU', false, true)} h-10 rounded-xl font-medium text-xs`}
                >
                  <MdiIcon path={mdiMenu} size={16} />
                  <span>Menu</span>
                </button>
              </div>
            </div>
          )}

          {/* 4. Volume & Playback */}
          {(showVolume || showTransport) && (
            <div className="flex flex-col gap-2.5">
              {showVolume && (
                <div className="flex items-center gap-2" dir="ltr">
                  {supportsMute && (
                    <button
                      type="button"
                      aria-label={isMuted ? 'Unmute' : 'Mute'}
                      title={isMuted ? 'Unmute' : 'Mute'}
                      aria-pressed={isMuted}
                      onClick={() => {
                        flashPress('MUTE', isMuted ? 'Unmute' : 'Mute')
                        void call('media_player', 'volume_mute', {
                          entity_id: entity.entity_id,
                          is_volume_muted: !isMuted,
                        })
                      }}
                      className={`grid size-9 shrink-0 cursor-pointer place-items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-ring active:scale-95 ${
                        isMuted
                          ? 'bg-foreground text-background'
                          : 'bg-foreground/8 text-foreground hover:bg-foreground/15'
                      }`}
                    >
                      <MdiIcon path={isMuted ? mdiVolumeOff : mdiVolumeHigh} size={18} />
                    </button>
                  )}

                  {supportsVolumeSet ? (
                    <>
                      <div className="min-w-0 flex-1">
                        <ControlSlider
                          value={volumePct}
                          min={0}
                          max={100}
                          step={1}
                          roundValue
                          thickness={10}
                          borderRadius={9999}
                          showHandle
                          unit="%"
                          formatters={formatters}
                          color={HA_COLORS.primary}
                          label="Volume"
                          onSliderMoved={(v) => {
                            if (v !== undefined) debouncedVolumeSet(v)
                          }}
                          onValueChanged={(v) => {
                            debouncedVolumeSet.cancel()
                            sendVolume(v)
                          }}
                        />
                      </div>
                      <span className="w-8 shrink-0 text-right font-mono text-muted-foreground text-xs">
                        {isMuted ? 'Mute' : `${volumePct}%`}
                      </span>
                    </>
                  ) : supportsVolumeStep ? (
                    <div className="grid flex-1 grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        aria-label="Volume down"
                        title="Volume down"
                        onClick={() => {
                          flashPress('VOL_DOWN', 'Volume −')
                          if (supportsVolumeSet) sendVolume(Math.max(0, volumePct - VOLUME_STEP_PCT))
                          else void call('media_player', 'volume_down', { entity_id: entity.entity_id })
                        }}
                        className={`${remoteBtnClass('VOL_DOWN')} h-9 rounded-xl`}
                      >
                        <MdiIcon path={mdiVolumeMinus} size={18} />
                      </button>
                      <button
                        type="button"
                        aria-label="Volume up"
                        title="Volume up"
                        onClick={() => {
                          flashPress('VOL_UP', 'Volume +')
                          if (supportsVolumeSet) sendVolume(Math.min(100, volumePct + VOLUME_STEP_PCT))
                          else void call('media_player', 'volume_up', { entity_id: entity.entity_id })
                        }}
                        className={`${remoteBtnClass('VOL_UP')} h-9 rounded-xl`}
                      >
                        <MdiIcon path={mdiVolumePlus} size={18} />
                      </button>
                    </div>
                  ) : null}
                </div>
              )}

              {showTransport && (
                <div className="flex items-center justify-center gap-2 rounded-xl bg-foreground/[0.04] px-2 py-1.5" dir="ltr">
                  {supportsFeature(entity, MediaPlayerEntityFeature.PREVIOUS_TRACK) && (
                    <button
                      type="button"
                      aria-label="Previous"
                      title="Previous"
                      onClick={() => {
                        flashPress('PREV', 'Previous')
                        void handleMediaControlClick(call, entity, 'media_previous_track')
                      }}
                      className={`${remoteBtnClass('PREV')} size-9 rounded-full`}
                    >
                      <MdiIcon path={mdiSkipPrevious} size={20} />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={isPlaying ? 'Pause' : 'Play'}
                    title={isPlaying ? 'Pause' : 'Play'}
                    onClick={() => {
                      const action = isPlaying ? 'media_pause' : isPaused ? 'media_play' : 'media_play_pause'
                      flashPress('PLAY_PAUSE', isPlaying ? 'Pause' : 'Play')
                      void handleMediaControlClick(call, entity, action)
                    }}
                    className={`${remoteBtnClass('PLAY_PAUSE', true)} size-10 rounded-full`}
                  >
                    <MdiIcon path={isPlaying ? mdiPause : isPaused ? mdiPlay : mdiPlayPause} size={22} />
                  </button>
                  {supportsFeature(entity, MediaPlayerEntityFeature.STOP) && (
                    <button
                      type="button"
                      aria-label="Stop"
                      title="Stop"
                      onClick={() => {
                        flashPress('STOP', 'Stop')
                        void handleMediaControlClick(call, entity, 'media_stop')
                      }}
                      className={`${remoteBtnClass('STOP')} size-9 rounded-full`}
                    >
                      <MdiIcon path={mdiStop} size={18} />
                    </button>
                  )}
                  {supportsFeature(entity, MediaPlayerEntityFeature.NEXT_TRACK) && (
                    <button
                      type="button"
                      aria-label="Next"
                      title="Next"
                      onClick={() => {
                        flashPress('NEXT', 'Next')
                        void handleMediaControlClick(call, entity, 'media_next_track')
                      }}
                      className={`${remoteBtnClass('NEXT')} size-9 rounded-full`}
                    >
                      <MdiIcon path={mdiSkipNext} size={20} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 5. Secondary section (collapsed by default): sound output, toast message, open URL */}
          {hasSecondary && (
            <div className="border-border/50 border-t pt-2.5">
              <button
                type="button"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((v) => !v)}
                className="flex w-full cursor-pointer items-center justify-between rounded-lg px-1 py-1 text-left font-medium text-muted-foreground text-xs transition-colors hover:text-foreground"
              >
                <span>Sound &amp; TV actions</span>
                <MdiIcon
                  path={mdiChevronDown}
                  size={16}
                  className={`transition-transform ${moreOpen ? 'rotate-180' : ''}`}
                />
              </button>

              {moreOpen && (
                <div className="mt-2.5 flex flex-col gap-3">
                  {/* Sound output picker */}
                  {soundOutputOptions.length > 0 && (
                    <label className="grid gap-1">
                      <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                        <MdiIcon path={mdiSpeaker} size={14} />
                        Sound output
                      </span>
                      <select
                        aria-label="Sound output"
                        value={isWebOs ? currentSoundOutput : (typeof a.sound_mode === 'string' ? a.sound_mode : '')}
                        onChange={(ev) => {
                          const next = ev.target.value
                          if (!next) return
                          if (isWebOs) {
                            void call('webostv', 'select_sound_output', {
                              entity_id: entity.entity_id,
                              sound_output: next,
                            })
                          } else {
                            void call('media_player', 'select_sound_mode', {
                              entity_id: entity.entity_id,
                              sound_mode: next,
                            })
                          }
                        }}
                        className="w-full rounded-xl border border-border/60 bg-background/80 px-2.5 py-1.5 text-foreground text-xs outline-none focus:border-foreground/40"
                      >
                        {!currentSoundOutput && isWebOs && <option value="">Select output…</option>}
                        {soundOutputOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {/* Send a toast message to the TV */}
                  {isWebOs && (
                    <form
                      className="grid gap-1"
                      onSubmit={(ev) => {
                        ev.preventDefault()
                        void handleSendToast()
                      }}
                    >
                      <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                        <MdiIcon path={mdiMessageTextOutline} size={14} />
                        Send a message to the TV
                      </span>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={toastMsg}
                          onChange={(ev) => setToastMsg(ev.target.value)}
                          placeholder="Dinner is ready…"
                          aria-label="Message for TV"
                          className="min-w-0 flex-1 rounded-xl border border-border/60 bg-background/80 px-2.5 py-1.5 text-xs outline-none focus:border-foreground/40"
                        />
                        <button
                          type="submit"
                          disabled={!toastMsg.trim()}
                          aria-label="Send message to TV"
                          className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-xl bg-foreground text-background transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <MdiIcon path={toastStatus === 'sent' ? mdiCheck : mdiSend} size={15} />
                        </button>
                      </div>
                      {toastStatus === 'sent' && <span className="text-emerald-600 text-[11px] dark:text-emerald-400">Message sent to TV</span>}
                      {toastStatus === 'error' && <span className="text-red-500 text-[11px]">Could not send message</span>}
                    </form>
                  )}

                  {/* Open a web page on the TV */}
                  {isWebOs && (
                    <form
                      className="grid gap-1"
                      onSubmit={(ev) => {
                        ev.preventDefault()
                        void handleOpenUrl()
                      }}
                    >
                      <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                        <MdiIcon path={mdiOpenInNew} size={14} />
                        Open a web page on the TV
                      </span>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={urlInput}
                          onChange={(ev) => setUrlInput(ev.target.value)}
                          placeholder="https://example.com"
                          aria-label="Web page URL for TV"
                          className="min-w-0 flex-1 rounded-xl border border-border/60 bg-background/80 px-2.5 py-1.5 text-xs outline-none focus:border-foreground/40"
                        />
                        <button
                          type="submit"
                          disabled={!urlInput.trim()}
                          aria-label="Open web page on TV"
                          className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-xl bg-foreground text-background transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <MdiIcon path={urlStatus === 'sent' ? mdiCheck : mdiOpenInNew} size={15} />
                        </button>
                      </div>
                      {urlStatus === 'sent' && <span className="text-emerald-600 text-[11px] dark:text-emerald-400">Opened in TV browser</span>}
                      {urlStatus === 'error' && <span className="text-red-500 text-[11px]">Could not open page</span>}
                    </form>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
