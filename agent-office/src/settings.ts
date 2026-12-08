import { z } from 'zod/mini'
import type { FurnitureKind } from './office/classify.ts'
import type { Office, OfficeOverrides, RoomRole } from './office/office.ts'

/* This template's viewer settings, saved per project by its managers in Customize (see the
   README): what each room is for and who sits there first, an item's kind (or off), and desks used
   from their other side. `{ v: 1, rooms: { [roomId]: { role?, seats? } }, items: { [itemId]:
   { kind?, flip? } } }`. Ids of rooms or items that no longer exist are kept but do nothing; a bad
   entry falls back on its own. Anything else saved under `data` is kept as it is. */

export const ROOM_ROLES: { value: RoomRole; label: string }[] = [
  { value: 'lead', label: "Lead's office" },
  { value: 'work', label: 'Work' },
  { value: 'research', label: 'Research' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'hub', label: 'Hub' },
  { value: 'infra', label: 'Server room' },
  { value: 'lounge', label: 'Lounge' },
  { value: 'play', label: 'Play' },
  { value: 'restroom', label: 'Restroom' },
  { value: 'other', label: 'Other' },
]

/** Worker roles the bridge and the simulator use; any other role string works too. */
export const WORKER_ROLES: { value: string; label: string }[] = [
  { value: 'orchestrator', label: 'Lead' },
  { value: 'builder', label: 'Builders' },
  { value: 'helper', label: 'Helpers' },
  { value: 'research', label: 'Research' },
  { value: 'reviewer', label: 'Reviewers' },
  { value: 'qa', label: 'QA' },
  { value: 'infra', label: 'Infra' },
]

export const ITEM_KINDS: FurnitureKind[] = [
  'desk', 'chair', 'sofa', 'armchair', 'conference-table', 'table', 'coffee-table', 'game-table',
  'coffee', 'server', 'display', 'treadmill', 'fitness', 'plant', 'storage', 'rug', 'other',
]

const RoomRoleSchema = z.enum(ROOM_ROLES.map((r) => r.value) as [RoomRole, ...RoomRole[]])
const KindSchema = z.enum(['off', ...ITEM_KINDS] as [FurnitureKind | 'off', ...(FurnitureKind | 'off')[]])

const RoomSchema = z.object({
  role: z.catch(z.optional(RoomRoleSchema), undefined),
  /** Worker roles that sit here first. */
  seats: z.catch(z.optional(z.array(z.string().check(z.maxLength(40))).check(z.maxLength(20))), undefined),
})
const ItemSchema = z.object({
  kind: z.catch(z.optional(KindSchema), undefined),
  flip: z.catch(z.optional(z.boolean()), undefined),
})

/** Drops entries that didn't parse (each falls back on its own) and empty ones. */
const cleanRecord = <T extends object>(schema: z.ZodMiniType<T>) => z.catch(
  z.optional(z.pipe(z.record(z.string(), z.unknown()), z.transform((r) => {
    const out: Record<string, T> = {}
    for (const [id, value] of Object.entries(r)) {
      const parsed = schema.safeParse(value)
      if (!parsed.success) continue
      const entry = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))) as T
      if (Object.keys(entry).length) out[id] = entry
    }
    return out
  }))),
  undefined,
)

const OfficeSettingsSchema = z.looseObject({
  v: z.literal(1),
  rooms: cleanRecord(RoomSchema),
  items: cleanRecord(ItemSchema),
})

export type RoomSetting = { role?: RoomRole; seats?: string[] }
export type ItemSetting = { kind?: FurnitureKind | 'off'; flip?: boolean }
export type OfficeSettings = { v: 1; rooms?: Record<string, RoomSetting>; items?: Record<string, ItemSetting>; [key: string]: unknown }

export const DEFAULT_SETTINGS: OfficeSettings = { v: 1 }

/** Saved data as this template's settings; anything unreadable is the defaults (as `parseSettings` in src/pascal). */
export function parseOfficeSettings(data: unknown): OfficeSettings {
  if (data === null || data === undefined) return DEFAULT_SETTINGS
  const parsed = OfficeSettingsSchema.safeParse(data)
  return parsed.success ? (parsed.data as OfficeSettings) : DEFAULT_SETTINGS
}

/** What the office reader takes from the settings. */
export function overridesOf(settings: OfficeSettings): OfficeOverrides {
  return { rooms: settings.rooms, items: settings.items }
}

/** Room id → the worker roles that sit there first. */
export function seatsOf(settings: OfficeSettings): Record<string, string[]> {
  return Object.fromEntries(Object.entries(settings.rooms ?? {}).filter(([, r]) => r.seats?.length).map(([id, r]) => [id, r.seats!]))
}

/** Sets or clears one room's field, dropping the room when nothing is left. */
export function withRoom(settings: OfficeSettings, id: string, patch: Partial<RoomSetting>): OfficeSettings {
  return { ...settings, rooms: patchRecord(settings.rooms, id, patch) }
}

export function withItem(settings: OfficeSettings, id: string, patch: Partial<ItemSetting>): OfficeSettings {
  return { ...settings, items: patchRecord(settings.items, id, patch) }
}

function patchRecord<T extends object>(record: Record<string, T> | undefined, id: string, patch: Partial<T>): Record<string, T> | undefined {
  const next = { ...record }
  const entry = Object.fromEntries(Object.entries({ ...next[id], ...patch }).filter(([, v]) => v !== undefined && v !== false && !(Array.isArray(v) && !v.length))) as T
  if (Object.keys(entry).length) next[id] = entry
  else delete next[id]
  return Object.keys(next).length ? next : undefined
}

/** A prompt any agent can answer with settings JSON: the building, what the viewer guessed, the
    issues, and the shape to answer in. The manager pastes the answer back as a draft. */
export function setupPrompt(office: Office, current: OfficeSettings, projectName: string): string {
  const rooms = office.rooms.map((r) => {
    const kinds = new Map<string, number>()
    for (const f of office.furniture) if (f.roomId === r.id && f.kind !== 'other') kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1)
    const contents = [...kinds].map(([k, n]) => `${n} ${k}`).join(', ') || 'nothing seated'
    return `- ${r.id} "${r.name}" (${Math.round(r.area)} m²): guessed role "${r.role}" from ${r.roleFrom}; contains ${contents}`
  }).join('\n')
  const items = office.furniture
    .filter((f) => f.kind !== 'other' || f.off)
    .map((f) => `- ${f.id} "${f.name}" in ${office.rooms.find((r) => r.id === f.roomId)?.name ?? 'no room'}: ${f.off ? 'off' : f.kind}${f.kind === 'desk' && f.useSide ? `, used from its ${f.useSide > 0 ? 'front' : 'back'}` : ''}`)
    .join('\n')
  const issues = office.issues.map((i) => `- ${i.message}${i.kind === 'seat-behind-desk' ? ` (desk ${i.deskId}, chair ${i.chairId})` : ''}`).join('\n') || '- none'
  return `You are setting up "${projectName}", a 3D office in a Pascal viewer that shows AI agents at work: they sit at desks while they work, rest in lounges when idle, and sit by role.

Reply with only a JSON object (the viewer's settings), in this shape:
{
  "v": 1,
  "rooms": { "<roomId>": { "role": "<room role>", "seats": ["<worker role>", ...] } },
  "items": { "<itemId>": { "kind": "<item kind>" | "off", "flip": true } }
}
Room roles: ${ROOM_ROLES.map((r) => r.value).join(', ')}.
Worker roles: ${WORKER_ROLES.map((r) => r.value).join(', ')} (any other string is allowed).
Item kinds: ${ITEM_KINDS.join(', ')}; "off" means no one sits or stands there.
"seats" lists the worker roles that sit in that room first. "flip": true says a desk is used from the
side opposite its keyboard (fixes a seat that sits behind its desk). Leave out anything already
right. Keep the lead's office for one orchestrator, and restrooms for no one.

Rooms:
${rooms}

Seats and furniture:
${items}

Issues found:
${issues}

Current settings:
${JSON.stringify(current)}
`
}
