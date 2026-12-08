import { useState } from 'react'
import type { FurnitureKind } from '../office/classify'
import type { Issue, Office, Room, RoomRole } from '../office/office'
import { SettingsPanel, SettingsSection, type ViewerSettingsHandle } from '../pascal-react'
import {
  ITEM_KINDS, type OfficeSettings, parseOfficeSettings, ROOM_ROLES, setupPrompt, withItem, withRoom, WORKER_ROLES,
} from '../settings'

/* Customize: how the project's managers tell the office what it got wrong. The layout issues the
   reader found (and a one-click fix for each), what each room is for and who sits there first,
   each item's kind, and a prompt to have an agent do it all. Changes show in the office at once
   (a draft); Save makes them what every visitor gets. */

type Handle = ViewerSettingsHandle<OfficeSettings> & { preview: boolean }

const SELECT = 'h-7 rounded-md border border-[var(--pascal-settings-border)] bg-[var(--pascal-settings-bg)] px-1.5 text-[12px] text-[var(--pascal-settings-text)] disabled:opacity-50'
const CHIP = 'h-6 rounded-full border px-2 text-[11px] font-medium transition-colors'

export function Customize({ settings, office, projectName }: { settings: Handle; office: Office; projectName: string }) {
  const value = settings.value
  const set = settings.set
  const can = settings.canConfigure
  return (
    <SettingsPanel settings={settings} description={`How agents use ${projectName}: what each room is for, who sits where, and what the office got wrong.`}>
      {settings.preview && (
        <p className="pascal-settings-hint rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-800 dark:text-amber-300">
          Preview (npm run dev): Save keeps these in this browser only. On a published viewer, Pascal saves them for every visitor.
        </p>
      )}
      <Issues office={office} settings={value} disabled={!can} onChange={set} />
      <SettingsSection title="Rooms" description="What a room is for decides who works there and where agents rest. Roles ticked under a room sit there first.">
        <ul className="grid gap-2.5">
          {[...office.rooms].sort((a, b) => a.name.localeCompare(b.name)).map((room) => (
            <RoomRow key={room.id} room={room} settings={value} disabled={!can} onChange={set} />
          ))}
        </ul>
      </SettingsSection>
      <Furniture office={office} settings={value} disabled={!can} onChange={set} />
      <Assistant office={office} settings={value} projectName={projectName} disabled={!can} onChange={set} />
    </SettingsPanel>
  )
}

type Change = (update: (current: OfficeSettings) => OfficeSettings) => void

/* ---------------- layout issues ---------------- */

function Issues({ office, settings, disabled, onChange }: { office: Office; settings: OfficeSettings; disabled: boolean; onChange: Change }) {
  const fixed = Object.values(settings.items ?? {}).filter((i) => i.flip || i.kind === 'off').length
  return (
    <SettingsSection title={`Layout issues${office.issues.length ? ` (${office.issues.length})` : ''}`}
      description={office.issues.length ? 'What the office reader found wrong in the building. Fix it here, or in the editor.' : undefined}>
      {office.issues.length === 0 ? (
        <p className="pascal-settings-hint">No layout issues{fixed ? `: ${fixed} fixed by these settings` : ''}.</p>
      ) : (
        <ul className="grid gap-2">
          {office.issues.map((issue, i) => (
            <li key={i} className="grid gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/8 p-2">
              <span className="text-[12px] text-[var(--pascal-settings-text)] leading-snug">{issue.message}</span>
              <IssueFix issue={issue} office={office} disabled={disabled} onChange={onChange} />
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  )
}

function IssueFix({ issue, office, disabled, onChange }: { issue: Issue; office: Office; disabled: boolean; onChange: Change }) {
  const button = 'pascal-settings-button'
  switch (issue.kind) {
    case 'seat-behind-desk':
      return (
        <span className="flex flex-wrap gap-1.5">
          <button type="button" className={`${button} pascal-settings-primary`} disabled={disabled}
            onClick={() => onChange((s) => withItem(s, issue.deskId, { flip: true }))}>Use the desk from the chair's side</button>
          <button type="button" className={button} disabled={disabled}
            onClick={() => onChange((s) => withItem(s, issue.chairId, { kind: 'off' }))}>Turn the seat off</button>
        </span>
      )
    case 'unreachable-spot': {
      const spot = office.spots.find((s) => s.id === issue.spotId)
      return spot?.itemId ? (
        <span className="flex gap-1.5">
          <button type="button" className={button} disabled={disabled}
            onClick={() => onChange((s) => withItem(s, spot.itemId!, { kind: 'off' }))}>Turn it off</button>
        </span>
      ) : null
    }
    case 'no-entrance':
      return <span className="pascal-settings-hint">Add a door in an outside wall in the editor.</span>
  }
}

/* ---------------- rooms ---------------- */

function RoomRow({ room, settings, disabled, onChange }: { room: Room; settings: OfficeSettings; disabled: boolean; onChange: Change }) {
  const own = settings.rooms?.[room.id]
  const seats = own?.seats ?? []
  const auto = room.roleFrom === 'settings' ? null : room.role
  return (
    <li className="grid gap-1.5 border-[var(--pascal-settings-border)] border-b pb-2.5 last:border-0">
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium text-[12.5px] text-[var(--pascal-settings-text)]">{room.name}</span>
        <select aria-label={`What ${room.name} is for`} className={SELECT} disabled={disabled} value={own?.role ?? ''}
          onChange={(e) => onChange((s) => withRoom(s, room.id, { role: (e.target.value || undefined) as RoomRole | undefined }))}>
          <option value="">{`Auto: ${labelOf(auto ?? room.role)}`}</option>
          {ROOM_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </span>
      <span className="flex flex-wrap gap-1" role="group" aria-label={`Who sits in ${room.name} first`}>
        {WORKER_ROLES.map((r) => {
          const on = seats.includes(r.value)
          return (
            <button key={r.value} type="button" aria-pressed={on} disabled={disabled}
              className={`${CHIP} ${on ? 'border-transparent bg-[var(--pascal-settings-accent)] text-[var(--pascal-settings-accent-text)]' : 'border-[var(--pascal-settings-border)] text-[var(--pascal-settings-muted)] hover:text-[var(--pascal-settings-text)]'}`}
              onClick={() => onChange((s) => withRoom(s, room.id, { seats: on ? seats.filter((x) => x !== r.value) : [...seats, r.value] }))}>
              {r.label}
            </button>
          )
        })}
      </span>
    </li>
  )
}

const labelOf = (role: RoomRole) => ROOM_ROLES.find((r) => r.value === role)?.label ?? role

/* ---------------- furniture ---------------- */

function Furniture({ office, settings, disabled, onChange }: { office: Office; settings: OfficeSettings; disabled: boolean; onChange: Change }) {
  const byRoom = new Map<string, Office['furniture']>()
  for (const f of office.furniture) {
    const key = f.roomId ?? ''
    byRoom.set(key, [...(byRoom.get(key) ?? []), f])
  }
  const roomName = (id: string) => office.rooms.find((r) => r.id === id)?.name ?? 'Outside the rooms'
  const changed = Object.keys(settings.items ?? {}).length
  return (
    <SettingsSection title="Furniture" description={`What each item is, as the office reads it. Off: nobody sits or stands there.${changed ? ` ${changed} changed.` : ''}`}>
      <div className="grid gap-1">
        {[...byRoom].sort(([a], [b]) => roomName(a).localeCompare(roomName(b))).map(([roomId, items]) => (
          <details key={roomId} className="group rounded-md border border-[var(--pascal-settings-border)]">
            <summary className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[12px] text-[var(--pascal-settings-text)]">
              <span className="min-w-0 flex-1 truncate">{roomName(roomId)}</span>
              <span className="text-[11px] text-[var(--pascal-settings-muted)]">{items.length}</span>
            </summary>
            <ul className="grid gap-1 px-2 pb-2">
              {items.sort((a, b) => a.name.localeCompare(b.name)).map((f) => {
                const own = settings.items?.[f.id]
                return (
                  <li key={f.id} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[11.5px]" title={f.name}>{f.name}</span>
                    {f.useSide && (f.kind === 'desk' || own?.flip) && (
                      <label className="flex items-center gap-1 text-[11px]" title="The desk is used from the side opposite its keyboard">
                        <input type="checkbox" disabled={disabled} checked={!!own?.flip}
                          onChange={(e) => onChange((s) => withItem(s, f.id, { flip: e.target.checked }))} />
                        Flip
                      </label>
                    )}
                    <select aria-label={`What ${f.name} is`} className={SELECT} disabled={disabled} value={own?.kind ?? ''}
                      onChange={(e) => onChange((s) => withItem(s, f.id, { kind: (e.target.value || undefined) as FurnitureKind | 'off' | undefined }))}>
                      <option value="">{`Auto: ${own?.kind ? '' : f.off ? 'off' : f.kind}`.replace(/: $/, '')}</option>
                      {ITEM_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                      <option value="off">off</option>
                    </select>
                  </li>
                )
              })}
            </ul>
          </details>
        ))}
      </div>
    </SettingsSection>
  )
}

/* ---------------- setup by an agent ---------------- */

function Assistant({ office, settings, projectName, disabled, onChange }: { office: Office; settings: OfficeSettings; projectName: string; disabled: boolean; onChange: Change }) {
  const [copied, setCopied] = useState(false)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  return (
    <SettingsSection title="Set up with an agent"
      description="Copy a prompt that describes this office, give it to any coding agent, and paste its JSON answer here. It loads as a draft: check it in the office, then Save.">
      <span className="flex gap-1.5">
        <button type="button" className="pascal-settings-button" onClick={async () => {
          await navigator.clipboard.writeText(setupPrompt(office, settings, projectName))
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        }}>{copied ? 'Copied' : 'Copy setup prompt'}</button>
      </span>
      <textarea aria-label="Settings JSON from an agent" value={text} disabled={disabled} rows={3} spellCheck={false}
        placeholder='{ "v": 1, "rooms": { … }, "items": { … } }'
        onChange={(e) => { setText(e.target.value); setError(null) }}
        className="w-full resize-y rounded-md border border-[var(--pascal-settings-border)] bg-[var(--pascal-settings-bg)] p-2 font-mono text-[11px] text-[var(--pascal-settings-text)]" />
      <span className="flex items-center gap-2">
        <button type="button" className="pascal-settings-button pascal-settings-primary" disabled={disabled || !text.trim()} onClick={() => {
          const json = /\{[\s\S]*\}/.exec(text)?.[0]
          try {
            const parsed = parseOfficeSettings(JSON.parse(json ?? ''))
            if (!parsed.rooms && !parsed.items) throw new Error('empty')
            onChange(() => parsed)
            setText('')
          } catch {
            setError('That is not settings JSON with "v": 1 and rooms or items.')
          }
        }}>Load as draft</button>
        {error && <span role="alert" className="text-[11px] text-red-600">{error}</span>}
      </span>
    </SettingsSection>
  )
}
