/** Common schedules, offered wherever a cron schedule is set. Schedules are in UTC. */
export const CRON_PRESETS = [
  ['Every 15 minutes', '*/15 * * * *'],
  ['Hourly', '0 * * * *'],
  ['Daily at 03:00', '0 3 * * *'],
  ['Weekly', '0 3 * * 1'],
] as const

/** A schedule as people say it: a preset's name, else the expression itself. */
export function describeSchedule(expr: string): string {
  const preset = CRON_PRESETS.find(([, e]) => e === expr.trim())
  return preset ? preset[0].toLowerCase() : expr.trim()
}
