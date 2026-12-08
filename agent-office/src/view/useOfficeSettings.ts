import { useMemo, useState } from 'react'
import { PASCAL_BASE_URL } from '../config'
import type { SceneResponse } from '../pascal'
import { useViewerSettings, type ViewerSettingsHandle } from '../pascal-react'
import { DEFAULT_SETTINGS, type OfficeSettings, parseOfficeSettings } from '../settings'

/* The office's viewer settings: Pascal's, saved by the project's managers (the Customize tab shows
   only for them). On `npm run dev`, `?customize` opens a preview instead: the same panel, for
   anyone, saved in this browser only, so the template can be worked on without a registered
   viewer. A built viewer never has it. */

const PREVIEW_KEY = 'agent-office:customize-preview'

export function useOfficeSettings(scene: SceneResponse, token: string | undefined): ViewerSettingsHandle<OfficeSettings> & { preview: boolean } {
  const real = useViewerSettings({
    settings: scene.settings, token, baseUrl: PASCAL_BASE_URL, projectId: scene.project.id,
    parse: parseOfficeSettings, defaults: DEFAULT_SETTINGS,
  })
  const preview = import.meta.env.DEV && new URLSearchParams(location.search).has('customize')
  const local = usePreview(scene.project.id, preview)
  return preview ? { ...local, preview: true } : { ...real, preview: false }
}

function usePreview(projectId: string, enabled: boolean): ViewerSettingsHandle<OfficeSettings> {
  const key = `${PREVIEW_KEY}:${projectId}`
  const read = () => {
    try {
      return parseOfficeSettings(JSON.parse(localStorage.getItem(key) || 'null'))
    } catch {
      return DEFAULT_SETTINGS
    }
  }
  const [saved, setSaved] = useState<OfficeSettings>(read)
  const [draft, setDraft] = useState<OfficeSettings>(saved)
  const [status, setStatus] = useState<ViewerSettingsHandle<OfficeSettings>['status']>('idle')
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved)
  return useMemo(() => ({
    value: draft,
    saved,
    canConfigure: enabled,
    requested: enabled,
    available: enabled,
    reopenNeeded: false,
    enter: async () => {},
    entering: false,
    enterError: null,
    dirty,
    status: dirty && status === 'saved' ? 'idle' : status,
    error: null,
    set: (update) => {
      setDraft((current) => (typeof update === 'function' ? update(current) : update))
      setStatus('idle')
    },
    save: async () => {
      localStorage.setItem(key, JSON.stringify(draft))
      setSaved(draft)
      setStatus('saved')
    },
    discard: () => setDraft(saved),
    reloadLatest: () => setDraft(read()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [draft, saved, status, dirty, enabled, key])
}
