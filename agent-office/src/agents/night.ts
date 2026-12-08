/* Day and night in the office. Night falls after a long quiet: nothing has happened for a while
   (an agent deep in a long task sends nothing, and works on by its desk lamp). */

/** Night after a long quiet (auto), or always one. */
export type Daylight = 'auto' | 'day' | 'night'
/** Seconds with no event before the office turns to night. */
export const NIGHT_AFTER_S = 30

/** Whether it is night at `now` (ms), the last event having come at `lastEventAt`. */
export function isNight(daylight: Daylight, now: number, lastEventAt: number): boolean {
  if (daylight !== 'auto') return daylight === 'night'
  return lastEventAt > 0 && (now - lastEventAt) / 1000 > NIGHT_AFTER_S
}
