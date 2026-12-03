/**
 * Timezone selection and accurate local-date/time-to-UTC conversion helpers.
 * Defaults to Asia/Kolkata for users in India while supporting standard IANA timezones.
 */

export const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'America/Chicago',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

export function populateTimezoneSelect(selectEl, selectedTz = 'Asia/Kolkata') {
  const zones = new Set(COMMON_TIMEZONES);
  try {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (browserTz) zones.add(browserTz);
  } catch {}
  if (selectedTz) zones.add(selectedTz);

  selectEl.innerHTML = Array.from(zones)
    .map((tz) => `<option value="${tz}" ${tz === selectedTz ? 'selected' : ''}>${tz}</option>`)
    .join('');
}

export function formatInTimezone(isoUtc, timeZone = 'Asia/Kolkata') {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(isoUtc));
  } catch {
    return new Date(isoUtc).toLocaleString();
  }
}

/**
 * Convert a local YYYY-MM-DD and HH:mm in a given IANA timezone to a UTC ISO string.
 */
export function zonedDateTimeToUtcIso(dateStr, timeStr, timeZone = 'Asia/Kolkata') {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guessUtc = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));

  // Determine the offset of timeZone at guessUtc
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .formatToParts(guessUtc)
    .reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = Number(p.value);
      return acc;
    }, {});

  const zonedAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour === 24 ? 0 : parts.hour, parts.minute, parts.second);
  const offsetMs = zonedAsUtc - guessUtc.getTime();
  return new Date(guessUtc.getTime() - offsetMs).toISOString();
}
