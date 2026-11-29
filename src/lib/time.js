/*
 * "Today" and "this week" for the people using the app — India time. The
 * server runs in UTC, so a plain setHours(0) would start the day at 5:30 am
 * IST and a job done before then would land on yesterday.
 */
const IST_OFFSET_MS = 330 * 60_000;

/** Midnight IST of the day `at` falls on, as a real instant. */
export function istDayStart(at = new Date()) {
  const shifted = new Date(at.getTime() + IST_OFFSET_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - IST_OFFSET_MS);
}

/** Monday midnight IST of the week `at` falls in. */
export function istWeekStart(at = new Date()) {
  const day = istDayStart(at);
  const weekday = new Date(day.getTime() + IST_OFFSET_MS).getUTCDay(); // 0 = Sunday
  return new Date(day.getTime() - ((weekday + 6) % 7) * 86_400_000);
}
