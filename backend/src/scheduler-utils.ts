import { DateTime } from "luxon";

export function toMinutes(hhmm: number): number {
  return Math.floor(hhmm / 100) * 60 + (hhmm % 100);
}

export type PickNextRunOptions = {
  /** Epoch millis of other jobs' scheduled runs to stay clear of. */
  occupied?: number[];
  /** Minimum spacing from occupied slots, in minutes. 0 disables staggering. */
  gapMinutes?: number;
};

const MAX_RANDOM_ATTEMPTS = 20;

function atMinute(day: DateTime, minuteOfDay: number): DateTime {
  return day.set({
    hour: Math.floor(minuteOfDay / 60),
    minute: minuteOfDay % 60,
    second: 0,
    millisecond: 0,
  });
}

/**
 * Picks a random minute in [startMin, endMin) on the given day, staying at
 * least gapMinutes away from every occupied slot. When the window is too
 * crowded to honour the gap, falls back to the minute furthest from its
 * nearest neighbour so behaviour degrades gracefully.
 */
function pickMinute(
  day: DateTime,
  startMin: number,
  endMin: number,
  opts: PickNextRunOptions,
): DateTime {
  const span = Math.max(1, endMin - startMin);
  const randomPick = () =>
    atMinute(day, startMin + Math.floor(Math.random() * span));

  const gapMs = (opts.gapMinutes ?? 0) * 60_000;
  const occupied = opts.occupied ?? [];
  if (gapMs <= 0 || occupied.length === 0) return randomPick();

  const clearance = (candidate: DateTime) => {
    const ms = candidate.toMillis();
    return Math.min(...occupied.map((slot) => Math.abs(slot - ms)));
  };

  for (let i = 0; i < MAX_RANDOM_ATTEMPTS; i++) {
    const candidate = randomPick();
    if (clearance(candidate) >= gapMs) return candidate;
  }

  let best = atMinute(day, startMin);
  let bestClearance = clearance(best);
  for (let m = startMin + 1; m < endMin; m++) {
    const candidate = atMinute(day, m);
    const c = clearance(candidate);
    if (c > bestClearance) {
      best = candidate;
      bestClearance = c;
    }
  }
  return best;
}

export function pickNextRun(
  windowStart: number,
  windowEnd: number,
  tz: string,
  daysAhead = 0,
  options: PickNextRunOptions = {},
): DateTime {
  const startMin = toMinutes(windowStart);
  const endMin = toMinutes(windowEnd);
  const now = DateTime.now().setZone(tz);
  const nowMin = now.hour * 60 + now.minute;

  if (daysAhead === 0) {
    if (nowMin < startMin) return pickMinute(now, startMin, endMin, options);
    if (nowMin + 1 < endMin)
      return pickMinute(now, nowMin + 1, endMin, options);
    // Past window or under a minute left -- schedule tomorrow
    daysAhead = 1;
  }

  return pickMinute(now.plus({ days: daysAhead }), startMin, endMin, options);
}

export const DEFAULT_NETWORK_RETRY_INTERVAL_MINUTES = 60;
export const DEFAULT_NETWORK_RETRY_TAIL_GAP_MINUTES = 5;
export const DEFAULT_NETWORK_RETRY_TAIL_MAX_ATTEMPTS = 3;

export type PickNetworkRetryOptions = PickNextRunOptions & {
  /** Base hourly retry interval in minutes (default: 60). */
  hourlyIntervalMinutes?: number;
  /** Short interval in minutes used once +1h would cross midnight (default: 5). */
  tailGapMinutes?: number;
  /** Tail retries already attempted today (default: 0). */
  tailAttemptsUsed?: number;
  /** Maximum tail retries before giving up for today (default: 3). */
  maxTailAttempts?: number;
};

export type NetworkRetryPick = {
  nextRun: DateTime;
  phase: "hourly" | "tail";
};

function avoidOccupiedForward(
  start: DateTime,
  limit: DateTime,
  occupied: number[],
  gapMinutes: number,
): DateTime {
  const gapMs = gapMinutes * 60_000;
  if (gapMs <= 0 || occupied.length === 0) return start;

  const clearance = (candidate: DateTime) => {
    const ms = candidate.toMillis();
    return Math.min(...occupied.map((slot) => Math.abs(slot - ms)));
  };

  let best = start;
  let bestClearance = clearance(start);
  if (bestClearance >= gapMs) return start;

  let cursor = start.plus({ minutes: 1 });
  while (cursor <= limit) {
    const c = clearance(cursor);
    if (c >= gapMs) return cursor;
    if (c > bestClearance) {
      best = cursor;
      bestClearance = c;
    }
    cursor = cursor.plus({ minutes: 1 });
  }
  return best;
}

/**
 * Computes the next deferred retry time after an underlying network failure.
 *
 * - Primary phase ("hourly"): retries every 1 hour (even past the job's normal
 *   schedule window end), staying within the current calendar day in `tz`.
 * - Tail phase ("tail"): once adding 1 hour would cross midnight (past today's
 *   time limit), switches to short retries spaced `tailGapMinutes` apart
 *   (default 5 min, up to `maxTailAttempts` times) before giving up for today.
 * - Both phases stagger forward away from `occupied` slots by `gapMinutes` so
 *   multiple failing jobs run sequentially a few minutes apart.
 * - Returns `null` when today's retries are exhausted or no time remains today.
 */
export function pickNetworkRetryRun(
  tz: string,
  options: PickNetworkRetryOptions = {},
): NetworkRetryPick | null {
  const hourlyInterval = Math.max(
    1,
    Math.floor(
      options.hourlyIntervalMinutes ?? DEFAULT_NETWORK_RETRY_INTERVAL_MINUTES,
    ),
  );
  const tailGap = Math.max(
    1,
    Math.floor(
      options.tailGapMinutes ?? DEFAULT_NETWORK_RETRY_TAIL_GAP_MINUTES,
    ),
  );
  const tailAttemptsUsed = Math.max(0, Math.floor(options.tailAttemptsUsed ?? 0));
  const maxTailAttempts = Math.max(
    0,
    Math.floor(
      options.maxTailAttempts ?? DEFAULT_NETWORK_RETRY_TAIL_MAX_ATTEMPTS,
    ),
  );
  const occupied = options.occupied ?? [];
  const gapMinutes = options.gapMinutes ?? 0;

  const now = DateTime.now().setZone(tz);
  const lastMinuteOfDay = atMinute(now, 23 * 60 + 59);

  // Primary phase: +1 hour (works both inside and past the normal schedule window)
  let hourlyCandidate = now
    .plus({ minutes: hourlyInterval })
    .set({ second: 0, millisecond: 0 });
  if (hourlyCandidate <= now) {
    hourlyCandidate = hourlyCandidate.plus({ minutes: 1 });
  }
  if (hourlyCandidate <= lastMinuteOfDay) {
    return {
      nextRun: avoidOccupiedForward(
        hourlyCandidate,
        lastMinuteOfDay,
        occupied,
        gapMinutes,
      ),
      phase: "hourly",
    };
  }

  // Tail phase: +1h would cross midnight -> retry every few minutes while today lasts
  if (tailAttemptsUsed >= maxTailAttempts) return null;

  let tailCandidate = now
    .plus({ minutes: tailGap })
    .set({ second: 0, millisecond: 0 });
  if (tailCandidate <= now) {
    tailCandidate = tailCandidate.plus({ minutes: 1 });
  }
  if (tailCandidate > lastMinuteOfDay) return null;

  return {
    nextRun: avoidOccupiedForward(
      tailCandidate,
      lastMinuteOfDay,
      occupied,
      gapMinutes,
    ),
    phase: "tail",
  };
}
