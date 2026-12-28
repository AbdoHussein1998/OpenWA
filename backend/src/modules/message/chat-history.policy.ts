export const WINDOW = 300,
  PAGE = 500,
  MAX_DEPTH = 2000,
  DAY = 86400000;
export type Action = 'older' | 'refetch' | 'fill';

export function limits(now: number, sessionLast: number, starts: number[], refetch: number) {
  const active = starts.filter(t => t > now - DAY).sort((a, b) => b - a);
  return {
    serverNow: now,
    olderUntil: Math.max(sessionLast ? sessionLast + 180000 : 0, active.length >= 3 ? active[2] + DAY : 0),
    remaining: Math.max(0, 3 - active.length),
    refetchUntil: refetch ? refetch + 600000 : 0,
  };
}
