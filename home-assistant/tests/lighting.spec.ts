import { expect, type Page, type Route, test } from '@playwright/test'
import { liveScene, mockPascal, PROJECT } from './pascal-mocks'

test.setTimeout(90_000)

const HASS = 'https://ha.test'

/** Signs in to a mocked Home Assistant so the sign-in splash clears and the 3D view + settings are live. */
async function connectMockHass(page: Page) {
  const context = page.context()
  const fakeHass = async (route: Route) => {
    const url = new URL(route.request().url())
    const cors = { 'access-control-allow-origin': '*' }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return route.fulfill({ json: { code_challenge_methods_supported: ['S256'] }, headers: cors })
    }
    if (url.pathname === '/auth/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!)
      back.searchParams.set('code', 'the-code')
      back.searchParams.set('state', url.searchParams.get('state')!)
      return route.fulfill({
        contentType: 'text/html',
        body: `<button onclick="location.href=${JSON.stringify(back.href).replace(/"/g, '&quot;')}">Log in</button>`,
      })
    }
    if (url.pathname === '/auth/token') {
      return route.fulfill({
        json: { access_token: 'access', refresh_token: 'refresh', expires_in: 1800, token_type: 'Bearer' },
        headers: cors,
      })
    }
    return route.fulfill({ status: 404, headers: cors })
  }
  await context.route(`${HASS}/**`, fakeHass)
  await page.route(`${HASS}/**`, fakeHass)
  await context.routeWebSocket('wss://ha.test/api/websocket', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.11.0' }))
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as { id?: number; type: string }
      if (message.type === 'auth') return ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.11.0' }))
      const results: Record<string, unknown> = {
        get_config: { language: 'en', latitude: 48.85, longitude: 2.35, time_zone: 'Europe/Paris', unit_system: { temperature: '°C' } },
        'config/area_registry/list': [{ area_id: 'live_room', name: 'Live room' }],
        'config/device_registry/list': [],
        'config/entity_registry/list': [{ entity_id: 'light.live_lamp', area_id: 'live_room', device_id: null }],
        'frontend/get_translations': { resources: {} },
        'frontend/get_icons': { resources: {} },
      }
      ws.send(JSON.stringify({ id: message.id, type: 'result', success: true, result: results[message.type] ?? null }))
      if (message.type === 'subscribe_entities') {
        ws.send(JSON.stringify({
          id: message.id,
          type: 'event',
          event: {
            a: {
              'weather.home': { s: 'sunny', lc: 1700000000, a: { friendly_name: 'Home weather', temperature: 22 } },
              'sun.sun': { s: 'above_horizon', lc: 1700000000, a: { azimuth: 165, elevation: 42 } },
              'light.live_lamp': { s: 'on', lc: 1700000000, a: { friendly_name: 'Live lamp', brightness: 180, color_mode: 'hs', rgb_color: [255, 100, 50] } },
            },
          },
        }))
      }
    })
  })
}

async function signInHass(page: Page) {
  await page.getByLabel('Home Assistant address').fill(HASS)
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Connect' }).click(),
  ])
  await popup.getByRole('button', { name: 'Log in' }).click()
  await popup.waitForEvent('close')
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible({ timeout: 15_000 })
  // Wait for the sign-in splash fade-out to finish.
  await expect(page.locator('.splash-frame')).toHaveCount(0, { timeout: 10_000 })
}

/** Settings picks Pascal lighting (default) or the lighter Fast rig, persists it, and switches cleanly at runtime. */
test('lighting defaults to Pascal, switches to Fast and back with room cutaway, and persists across reload', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  await page.setViewportSize({ width: 960, height: 640 })
  await mockPascal(page, () => ({ body: liveScene() }))
  await connectMockHass(page)
  await page.goto(`/?project=${PROJECT}`)
  await expect(page.locator('main[data-state=ready]')).toBeVisible({ timeout: 60_000 })
  await signInHass(page)

  // Default is Pascal
  await page.getByRole('button', { name: 'Settings' }).click()
  const lighting = page.getByRole('group', { name: /Lighting/ })
  await expect(lighting.getByRole('button', { name: 'Pascal' })).toHaveAttribute('aria-pressed', 'true')
  await expect(lighting.getByRole('button', { name: 'Fast' })).toHaveAttribute('aria-pressed', 'false')

  // Pick a room (triggers room cutaway + cyan outline in Pascal mode), then switch modes while cut
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Live room/ }).first().click()
  await expect(page.getByRole('button', { name: 'Deselect Live room' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Close Live room' }).first()).toBeVisible()

  await page.getByRole('button', { name: 'Settings' }).click()
  const lightingCut = page.getByRole('group', { name: /Lighting/ })
  await lightingCut.getByRole('button', { name: 'Fast' }).click()
  await expect(lightingCut.getByRole('button', { name: 'Fast' })).toHaveAttribute('aria-pressed', 'true')
  const storedFast = await page.evaluate(() => JSON.parse(localStorage.getItem('pascal-ha') ?? 'null')?.preferences?.lighting)
  expect(storedFast).toBe('fast')

  // Switch back to Pascal while still cut, then close the room from its card/pill ×
  await lightingCut.getByRole('button', { name: 'Pascal' }).click()
  await expect(lightingCut.getByRole('button', { name: 'Pascal' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Close Live room' }).first().click()
  await expect(page.getByRole('button', { name: 'Close Live room' })).toHaveCount(0)

  // Switch to Fast and verify persistence across reload
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('group', { name: /Lighting/ }).getByRole('button', { name: 'Fast' }).click()
  await expect(page.getByRole('group', { name: /Lighting/ }).getByRole('button', { name: 'Fast' })).toHaveAttribute('aria-pressed', 'true')

  await page.reload()
  await expect(page.locator('main[data-state=ready]')).toBeVisible({ timeout: 60_000 })
  // Stored preference stays Fast after reload (even before signing in again)
  const storedAfterReload = await page.evaluate(() => JSON.parse(localStorage.getItem('pascal-ha') ?? 'null')?.preferences?.lighting)
  expect(storedAfterReload).toBe('fast')
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible({ timeout: 15_000 }).catch(async () => {
    await signInHass(page)
  })
  await expect(page.locator('.splash-frame')).toHaveCount(0, { timeout: 10_000 })
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByRole('group', { name: /Lighting/ }).getByRole('button', { name: 'Fast' })).toHaveAttribute('aria-pressed', 'true')

  // Switch back to Pascal after reload
  await page.getByRole('group', { name: /Lighting/ }).getByRole('button', { name: 'Pascal' }).click()
  await expect(page.getByRole('group', { name: /Lighting/ }).getByRole('button', { name: 'Pascal' })).toHaveAttribute('aria-pressed', 'true')
  expect(errors).toEqual([])
})
