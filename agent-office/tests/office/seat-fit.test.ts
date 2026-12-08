import assert from 'node:assert/strict'
import { test } from 'node:test'
import { alongAt, fitBody, type SeatFit } from '../../src/view/agents/seatFit.ts'

/* Fitting an agent to a seat as measured (the measures are the ones read in the browser from AI
   Agent HQ's office chairs, studio sofa and teak sun loungers). The body: thighs 6 cm thick, its
   back 14 cm behind its middle, its thighs 14 cm long. */

const body = [0.06, 0.14, 0.14, 0.46] as const

/** A cushion `top` high from `from` to `to` metres along, and `rise` above it behind `from`. */
function profile(top: number, from: number, to: number, rise?: (along: number) => number) {
  const p = new Float32Array(61).fill(Number.NaN)
  for (let i = 0; i < p.length; i++) {
    const a = alongAt(i)
    if (a >= from - 1e-6 && a <= to + 1e-6) p[i] = top
    else if (rise && a < from) p[i] = rise(a)
  }
  return p
}

test('an office chair: on its cushion, the back just meeting the backrest', () => {
  const fit: SeatFit = { profile: profile(0.5, -0.2, 0.24), back: { along: -0.17, height: 0.96, tilt: 0 } }
  const s = fitBody(fit, ...body)
  assert.ok(Math.abs(s.along - (-0.17 + 0.14)) < 1e-6)
  assert.ok(Math.abs(s.hip - 0.56) < 1e-6)
  assert.equal(s.tilt, 0)
  // the legs bend over the cushion's edge
  assert.equal(s.legsOn, false)
})

test("a sectional's deep seat: back from the front edge to the backrest, legs out along the cushion", () => {
  // AI Agent HQ's outdoor sectional: its seats at the cushion's front edge, the backrest 0.78 m behind
  const fit: SeatFit = { profile: profile(0.62, -0.76, 0, () => 0.86), back: { along: -0.78, height: 0.98, tilt: 0 } }
  const s = fitBody(fit, ...body)
  assert.ok(Math.abs(s.along - (-0.78 + 0.14)) < 1e-6)
  assert.ok(Math.abs(s.hip - 0.68) < 1e-6)
  assert.equal(s.legsOn, true)
})

test('a deep sofa: slid back from the spot to its backrest', () => {
  const fit: SeatFit = { profile: profile(0.46, -0.32, 0.32), back: { along: -0.35, height: 0.64, tilt: 0 } }
  const s = fitBody(fit, ...body)
  assert.ok(s.along < -0.2, `${s.along}`)
  assert.ok(Math.abs(s.hip - 0.52) < 1e-6)
})

test('a sun lounger: lying back along its backrest, on the cushion in front of it', () => {
  // the backrest rises 46° from the cushion's back end
  const tilt = 0.8
  const fit: SeatFit = { profile: profile(0.61, -0.2, 0.8, (a) => 0.61 + (-0.2 - a) / Math.tan(tilt)), back: { along: -0.65, height: 1.07, tilt } }
  const s = fitBody(fit, ...body)
  assert.equal(s.tilt, tilt)
  assert.ok(Math.abs(s.hip - 0.67) < 0.02, `${s.hip}`)
  // the torso's back lies on the backrest: its axis 14 cm in front of the face, measured square to it
  const faceAtHip = -0.65 + (1.07 - s.hip) * Math.tan(tilt)
  assert.ok(Math.abs((s.along - faceAtHip) * Math.cos(tilt) - 0.14) < 1e-6)
})

test('a stool or a bench: on the cushion at the spot', () => {
  const s = fitBody({ profile: profile(0.45, -0.2, 0.2), back: null }, ...body)
  assert.equal(s.along, 0)
  assert.ok(Math.abs(s.hip - 0.51) < 1e-6)
})
