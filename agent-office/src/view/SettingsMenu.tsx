import { Moon, Settings, Sparkles, Square, Sun, Volume2, VolumeX } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type RenderQualityChoice, useViewer } from '@pascal-app/viewer'
import { type Daylight, type Density, NIGHT_AFTER_S, useView } from './agents/ui'
import { useSoundsOn } from './sound'
import { chooseTheme, chooseUiStyle, isDark, type UiStyle, uiStyle } from '../theme'

/** The theme and the interface's style as they are now, following every change. */
function useLook() {
  const read = () => ({ dark: isDark(), style: uiStyle() })
  const [look, setLook] = useState(read)
  useEffect(() => {
    const sync = () => setLook(read())
    addEventListener('pascal-theme', sync)
    const system = matchMedia('(prefers-color-scheme: dark)')
    system.addEventListener('change', sync)
    return () => {
      removeEventListener('pascal-theme', sync)
      system.removeEventListener('change', sync)
    }
  }, [])
  return look
}

/**
 * A round settings button, and over it the settings panel: the agents' labels, the office lights,
 * light or dark interface, the interface's style (solid or glass), Pascal's render quality and sounds. The choices are
 * kept in this browser (`theme.ts`).
 */
export function SettingsMenu({ className = '' }: { className?: string }) {
  const [open, setOpen] = useState(false)
  const { dark, style } = useLook()
  const [sounds, setSounds] = useSoundsOn()
  // Pascal's own quality tiers, as the immersive viewer offers them: Auto follows the device
  const quality = useViewer((s) => s.renderQuality)
  const qualityChoice = useViewer((s) => s.renderQualityChoice)
  const root = useRef<HTMLDivElement>(null)
  const density = useView((s) => s.density)
  const daylight = useView((s) => s.daylight)

  // a click elsewhere or Escape closes the panel
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    addEventListener('pointerdown', onDown, true)
    addEventListener('keydown', onKey, true)
    return () => {
      removeEventListener('pointerdown', onDown, true)
      removeEventListener('keydown', onKey, true)
    }
  }, [open])

  return (
    <div className={`pointer-events-auto relative ${className}`} ref={root}>
      {open && (
        <div
          aria-label="Settings"
          className="absolute right-0 bottom-12 w-64 rounded-3xl border border-border/60 bg-background/95 p-4 text-foreground shadow-elevation-4 backdrop-blur-xl"
          role="dialog"
        >
          <p className="mb-3 font-semibold text-sm">Settings</p>
          <Choice columns={3} label="Agent labels">
            {DENSITIES.map((d) => (
              <Option active={density === d.id} key={d.id} label={d.label} onClick={() => useView.setState({ density: d.id })} />
            ))}
          </Choice>
          <Choice columns={3} detail={daylight === 'auto' ? `Night after ${NIGHT_AFTER_S} s quiet` : undefined} label="Office lights">
            {DAYLIGHTS.map((d) => (
              <Option active={daylight === d.id} key={d.id} label={d.label} onClick={() => useView.setState({ daylight: d.id })} />
            ))}
          </Choice>
          <Choice label="Appearance">
            <Option active={!dark} icon={<Sun className="h-3.5 w-3.5" />} label="Light" onClick={() => chooseTheme(false)} />
            <Option active={dark} icon={<Moon className="h-3.5 w-3.5" />} label="Dark" onClick={() => chooseTheme(true)} />
          </Choice>
          <Choice label="Interface">
            <Option active={style === 'solid'} icon={<Square className="h-3.5 w-3.5" />} label="Solid" onClick={() => pick('solid')} />
            <Option active={style === 'glass'} icon={<Sparkles className="h-3.5 w-3.5" />} label="Glass" onClick={() => pick('glass')} />
          </Choice>
          <Choice columns={4} detail={qualityChoice === 'auto' ? `Auto (${quality})` : quality} label="Quality">
            {QUALITIES.map((q) => (
              <Option active={qualityChoice === q.id} key={q.id} label={q.label} onClick={() => useViewer.getState().setRenderQuality(q.id)} />
            ))}
          </Choice>
          <Choice label="Sounds">
            <Option active={sounds} icon={<Volume2 className="h-3.5 w-3.5" />} label="On" onClick={() => setSounds(true)} />
            <Option active={!sounds} icon={<VolumeX className="h-3.5 w-3.5" />} label="Off" onClick={() => setSounds(false)} />
          </Choice>
        </div>
      )}
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Settings"
        className="corner-smooth flex h-10 w-10 items-center justify-center rounded-full border border-border/60 bg-background/95 text-foreground shadow-elevation-4 backdrop-blur-xl transition-colors hover:bg-background focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        onClick={() => setOpen((o) => !o)}
        type="button"
      >
        <Settings aria-hidden="true" className={`h-4 w-4 transition-transform duration-300 ${open ? 'rotate-90' : ''}`} />
      </button>
    </div>
  )
}

const pick = (style: UiStyle) => chooseUiStyle(style)

/** How much the labels over the agents say: by the camera's distance, or always faces, or pills. */
const DENSITIES: readonly { id: Density; label: string }[] = [
  { id: 'auto', label: 'By zoom' },
  { id: 'pins', label: 'Faces' },
  { id: 'pills', label: 'Names' },
]

/** Day and night in the office: by the agents' activity, or always one. */
const DAYLIGHTS: readonly { id: Daylight; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'day', label: 'Day' },
  { id: 'night', label: 'Night' },
]

const QUALITIES: readonly { id: RenderQualityChoice; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
]

function Choice({ label, detail, columns = 2, children }: { label: string; detail?: string; columns?: 2 | 3 | 4; children: ReactNode }) {
  return (
    <fieldset className="mt-3 first-of-type:mt-0">
      <legend className="mb-1.5 flex w-full justify-between text-muted-foreground text-xs">
        {label}
        {detail && <span className="font-mono text-[10px] capitalize">{detail}</span>}
      </legend>
      <div className={`grid ${columns === 4 ? 'grid-cols-4' : columns === 3 ? 'grid-cols-3' : 'grid-cols-2'} gap-1 rounded-full bg-accent p-1`}>{children}</div>
    </fieldset>
  )
}

function Option({ active, icon, label, onClick }: { active: boolean; icon?: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      aria-pressed={active}
      className={`flex h-8 items-center justify-center gap-1.5 rounded-full font-medium text-xs transition-colors ${
        active ? 'bg-foreground text-background shadow' : 'text-muted-foreground hover:text-foreground'
      }`}
      onClick={onClick}
      type="button"
    >
      {icon && <span aria-hidden="true">{icon}</span>}
      {label}
    </button>
  )
}
