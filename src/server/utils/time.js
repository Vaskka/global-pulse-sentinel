/**
 * Timezone-aware scheduling & calendar helpers (default: Asia/Shanghai / UTC+8).
 * Pure ESM module using built-in Intl.DateTimeFormat only.
 */

const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

/**
 * Coerce a Date, ISO string, or epoch number into a valid Date instance.
 * @param {Date|string|number} [date]
 * @returns {Date}
 */
function toValidDate(date) {
  if (date instanceof Date && !Number.isNaN(date.getTime())) {
    return date;
  }
  if (date !== undefined && date !== null) {
    const parsed = new Date(date);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

/**
 * Parse an "HH:MM" string into integer minutes of day (0..1439).
 * @param {string} hhmm
 * @param {number} fallbackMinutes
 * @returns {number}
 */
export function parseHHMM(hhmm, fallbackMinutes = 0) {
  if (typeof hhmm !== 'string') return fallbackMinutes;
  const match = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallbackMinutes;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return fallbackMinutes;
  }
  return hours * 60 + minutes;
}

/**
 * Extract calendar and wall-clock parts in the target IANA time zone.
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {{
 *   year: number,
 *   month: number,
 *   day: number,
 *   hour: number,
 *   minute: number,
 *   second: number,
 *   dateKey: string,
 *   hhmm: string,
 *   minutesOfDay: number
 * }}
 */
export function getZonedParts(date = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const validDate = toValidDate(date);
  const tz = timeZone || DEFAULT_TIME_ZONE;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const partsMap = {};
  for (const part of formatter.formatToParts(validDate)) {
    if (part.type !== 'literal') {
      partsMap[part.type] = part.value;
    }
  }

  const year = Number(partsMap.year);
  const month = Number(partsMap.month);
  const day = Number(partsMap.day);
  const rawHour = Number(partsMap.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partsMap.minute);
  const second = Number(partsMap.second);

  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const minutesOfDay = hour * 60 + minute;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey,
    hhmm,
    minutesOfDay,
  };
}

/**
 * Determine whether `date` falls within the configured quiet-hours window
 * `[start, end)` in the target time zone, accurately handling midnight wrap-around.
 * @param {Date|string|number} [date=new Date()]
 * @param {{ timeZone?: string, start?: string, end?: string }} [options]
 * @returns {boolean}
 */
export function isWithinQuietHours(
  date = new Date(),
  { timeZone = DEFAULT_TIME_ZONE, start = '23:30', end = '07:30' } = {}
) {
  const { minutesOfDay } = getZonedParts(date, timeZone);
  const startMin = parseHHMM(start, 23 * 60 + 30);
  const endMin = parseHHMM(end, 7 * 60 + 30);

  if (startMin === endMin) {
    return false;
  }
  if (startMin < endMin) {
    return minutesOfDay >= startMin && minutesOfDay < endMin;
  }
  // Midnight wrap-around (e.g., 23:30 -> 07:30)
  return minutesOfDay >= startMin || minutesOfDay < endMin;
}

/**
 * Check whether `date` falls inside the active morning or evening digest dispatch window
 * `[slotStart, slotStart + windowMinutes)`.
 * @param {Date|string|number} [date=new Date()]
 * @param {{
 *   timeZone?: string,
 *   morningTime?: string,
 *   eveningTime?: string,
 *   windowMinutes?: number
 * }} [options]
 * @returns {{ slot: 'morning'|'evening', periodKey: string, dateKey: string } | null}
 */
export function getActiveDigestSlot(
  date = new Date(),
  {
    timeZone = DEFAULT_TIME_ZONE,
    morningTime = '08:00',
    eveningTime = '20:00',
    windowMinutes = 45,
  } = {}
) {
  const { dateKey, minutesOfDay } = getZonedParts(date, timeZone);
  const win = Math.max(1, Number(windowMinutes) || 45);
  const morningStart = parseHHMM(morningTime, 8 * 60);
  const eveningStart = parseHHMM(eveningTime, 20 * 60);

  if (minutesOfDay >= morningStart && minutesOfDay < morningStart + win) {
    return {
      slot: 'morning',
      periodKey: `${dateKey}-morning`,
      dateKey,
    };
  }

  if (minutesOfDay >= eveningStart && minutesOfDay < eveningStart + win) {
    return {
      slot: 'evening',
      periodKey: `${dateKey}-evening`,
      dateKey,
    };
  }

  return null;
}

/**
 * Return the previous `daysBack` calendar date keys (`YYYY-MM-DD`) prior to `date`
 * in the target time zone (most recent previous day first, DST-safe).
 * @param {Date|string|number} [date=new Date()]
 * @param {number} [daysBack=7]
 * @param {string} [timeZone='Asia/Shanghai']
 * @returns {string[]}
 */
export function getPreviousDateKeys(
  date = new Date(),
  daysBack = 7,
  timeZone = DEFAULT_TIME_ZONE
) {
  const count = Math.max(0, Math.floor(Number(daysBack) || 0));
  if (count === 0) return [];

  const { year, month, day } = getZonedParts(date, timeZone);
  const keys = [];

  for (let i = 1; i <= count; i += 1) {
    const cursor = new Date(Date.UTC(year, month - 1, day - i));
    const y = cursor.getUTCFullYear();
    const m = cursor.getUTCMonth() + 1;
    const d = cursor.getUTCDate();
    keys.push(
      `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    );
  }

  return keys;
}
