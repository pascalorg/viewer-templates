import type { WorkerStatus } from '../../agents/events'
import { personOf, vendorColor } from './look'
import { GROUP, type Group, groupOf, logoOf } from './ui'

/* An agent's face, as its avatar in the office has it (skin, hair, hair style, shirt in its
   vendor's colour), ringed in its status colour, with the status as a small badge at the bottom
   right. Its eyes say the status too: closed when idle, wide when it needs you. The vendor's logo
   goes next to the model's name (`VendorMark`), and on the avatar's shirt in 3D. */

/** The status badges' icons, drawn on a 24-unit grid. */
const ICON: Record<Group, string> = {
  needs: 'M12 5v9M12 19h.01',
  working: 'M3 12h4l3-7 4 14 3-7h4',
  idle: 'M9 5v14M15 5v14',
  stuck: 'M6 6l12 12M18 6 6 18',
}

export function StatusIcon({ group, size = 14, className }: { group: Group; size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={group === 'needs' ? 3 : 2.2}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d={ICON[group]} />
    </svg>
  )
}

/** A vendor's logo, or its initial on its colour when there is no logo for it. */
export function VendorMark({ vendor, size = 14, className }: { vendor?: string; size?: number; className?: string }) {
  const src = logoOf(vendor)
  if (src) return <img src={src} width={size} height={size} alt="" className={`inline-block shrink-0 ${className ?? ''}`} />
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-full font-bold text-white ${className ?? ''}`}
      style={{ width: size, height: size, background: vendorColor(vendor), fontSize: size * 0.55 }} aria-hidden="true">
      {(vendor?.[0] ?? '?').toUpperCase()}
    </span>
  )
}

/** An agent's face, ringed and badged with its status when `status` is given. */
export function Portrait({ id, vendor, size = 32, status }: { id: string; vendor?: string; size?: number; status?: WorkerStatus }) {
  const p = personOf(id)
  const shirt = vendorColor(vendor)
  const group = status ? groupOf(status) : null
  const g = group ? GROUP[group] : null
  const badge = Math.max(14, Math.round(size * 0.42))
  return (
    <span className="relative inline-block shrink-0 rounded-full" style={{
      width: size, height: size,
      boxShadow: g ? `0 0 0 2px var(--ao-surface), 0 0 0 ${size >= 40 ? 4 : 3.5}px ${g.solid}` : undefined,
    }}>
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" className="block rounded-full">
        <rect width="48" height="48" fill={shirt} opacity="0.16" />
        <rect width="48" height="48" fill="var(--ao-surface)" opacity="0.5" />
        {p.style === 2 && <rect x="11.5" y="13" width="25" height="25" rx="10" fill={p.hair} />}
        <path d="M5 50Q5 35 24 35Q43 35 43 50Z" fill={shirt} />
        <path d="M19.5 35.4Q24 39 28.5 35.4" fill="none" stroke="#000" strokeOpacity="0.15" strokeWidth="1.2" />
        <rect x="20.5" y="28" width="7" height="8" rx="3" fill={p.skin} />
        {p.style === 1 && <circle cx="24" cy="8.6" r="4.6" fill={p.hair} />}
        {p.style === 3 && <ellipse cx="34.5" cy="13" rx="4" ry="6.5" transform="rotate(28 34.5 13)" fill={p.hair} />}
        <circle cx="24" cy="21.5" r="11" fill={p.skin} />
        <path d="M12.8 21.5Q12.6 9.6 24 9.8Q35.4 9.6 35.2 21.5Q32 15.6 24 16Q16 15.6 12.8 21.5Z" fill={p.hair} />
        {p.style === 0 && <path d="M24 10.5Q31 10 33 16Q28 13.6 22.5 14.6Z" fill={p.hair} />}
        {p.style === 4 && <><circle cx="15" cy="14" r="4.6" fill={p.hair} /><circle cx="33" cy="14" r="4.6" fill={p.hair} /><circle cx="24" cy="10" r="5.4" fill={p.hair} /></>}
        <ellipse cx="17.6" cy="26" rx="2.4" ry="1.3" fill={p.blush} opacity="0.7" />
        <ellipse cx="30.4" cy="26" rx="2.4" ry="1.3" fill={p.blush} opacity="0.7" />
        <Eyes group={group} />
        {p.glasses && (
          <g fill="none" stroke="#27272a" strokeWidth="1">
            <circle cx="20" cy="22.6" r="3.3" /><circle cx="28" cy="22.6" r="3.3" /><path d="M23.3 22.4h1.4" />
          </g>
        )}
        <path d="M21.6 27Q24 28.6 26.4 27" fill="none" stroke="#1f2937" strokeOpacity="0.55" strokeWidth="1" strokeLinecap="round" />
      </svg>
      {g && group && (
        <span className="absolute -right-1 -bottom-1 flex items-center justify-center rounded-full"
          style={{ width: badge, height: badge, background: g.solid, color: group === 'needs' ? '#14171c' : '#fff', boxShadow: '0 0 0 2px var(--ao-surface)' }}>
          <StatusIcon group={group} size={Math.round(badge * 0.62)} />
        </span>
      )}
    </span>
  )
}

function Eyes({ group }: { group: Group | null }) {
  if (group === 'idle') {
    return <path d="M18.4 22.8q1.6 1.5 3.2 0M26.4 22.8q1.6 1.5 3.2 0" fill="none" stroke="#1f2937" strokeWidth="1.3" strokeLinecap="round" />
  }
  const r = group === 'needs' ? 1.9 : 1.45
  return (
    <>
      <circle cx="20" cy="22.6" r={r} fill="#1f2937" />
      <circle cx="28" cy="22.6" r={r} fill="#1f2937" />
    </>
  )
}
