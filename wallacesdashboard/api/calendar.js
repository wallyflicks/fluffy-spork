// api/calendar.js — Today's Plan calendar feed
// Reads ICAL_URL from environment (NEVER hardcoded, logged, or committed).
// Returns today's and tomorrow's events only: title, start, end, allDay.
// No descriptions, no attendees.
//
// SECURITY NOTE: This endpoint is publicly reachable (no auth).
// It exposes event titles, start times, and end times for today and tomorrow
// from your Google Calendar iCal feed. No attendees, no descriptions, no URLs.

const ical = require('node-ical');

function vanDK(d) {
  const v = new Date(d.toLocaleString('en-US', { timeZone: 'America/Vancouver' }));
  const y = v.getFullYear();
  const m = String(v.getMonth() + 1).padStart(2, '0');
  const dy = String(v.getDate()).padStart(2, '0');
  return `${y}-${m}-${dy}`;
}

function vanNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Vancouver' }));
}

function addDays(dk, n) {
  const d = new Date(dk + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return vanDK(d);
}

// node-ical stores summary as a string or as an array when multiple SUMMARY
// properties appear (e.g. merged base + override). Take the last value.
function extractSummary(summary) {
  if (Array.isArray(summary)) return String(summary[summary.length - 1] || '').trim();
  return String(summary || '').trim();
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'private, max-age=120');

  const url = process.env.ICAL_URL;
  if (!url) {
    return res.status(200).json({ connected: false });
  }

  const now = vanNow();
  const todayDK    = vanDK(now);
  const tomorrowDK = addDays(todayDK, 1);

  // Fetch window: yesterday to day after tomorrow to cover all timezone variants
  const windowStart = new Date(todayDK + 'T00:00:00-08:00');
  windowStart.setDate(windowStart.getDate() - 1);
  const windowEnd = new Date(tomorrowDK + 'T23:59:59-07:00');
  windowEnd.setDate(windowEnd.getDate() + 1);

  let events;
  try {
    events = await ical.async.fromURL(url, {});
  } catch (e) {
    return res.status(502).json({ error: 'Failed to fetch calendar', detail: e.message });
  }

  const todayEvents    = [];
  const tomorrowEvents = [];

  for (const key of Object.keys(events)) {
    const ev = events[key];
    if (ev.type !== 'VEVENT') continue;
    if (ev.status === 'CANCELLED') continue;

    const isAllDay = ev.datetype === 'date';
    const startRaw = ev.start;
    const endRaw   = ev.end || ev.start;

    // Build exdate set (dates excluded from recurrence)
    const exdates = new Set();
    if (ev.exdate) {
      const exd = ev.exdate;
      const vals = Array.isArray(exd) ? exd : Object.values(exd);
      vals.forEach(d => {
        try {
          // exdate entries may be Date objects or strings
          const dk = d instanceof Date ? vanDK(d) : String(d).slice(0, 10);
          exdates.add(dk);
        } catch {}
      });
    }

    function pushEvent(start, end, summary, allDay) {
      const title = extractSummary(summary);
      if (!title) return;
      const dk = allDay
        ? (typeof start === 'string' ? start.slice(0, 10) : vanDK(start))
        : vanDK(start);
      const item = {
        title,
        start: start instanceof Date ? start.toISOString() : start,
        end:   end   instanceof Date ? end.toISOString()   : end,
        allDay
      };
      if (dk === todayDK)     todayEvents.push(item);
      else if (dk === tomorrowDK) tomorrowEvents.push(item);
    }

    if (ev.rrule) {
      let instances;
      try {
        instances = ev.rrule.between(windowStart, windowEnd, true);
      } catch {
        instances = [];
      }

      instances.forEach(instanceStart => {
        const instDK = vanDK(instanceStart);

        // Skip exdated instances
        if (exdates.has(instDK)) return;

        // Check for RECURRENCE-ID override or cancellation
        // node-ical stores these in ev.recurrences keyed by Vancouver date string
        const override = ev.recurrences && ev.recurrences[instDK];
        if (override) {
          if (override.status === 'CANCELLED') return;
          // Use override's start/end/title
          const ovStart = override.start instanceof Date ? override.start : instanceStart;
          const duration = endRaw instanceof Date && startRaw instanceof Date
            ? endRaw - startRaw : 0;
          const ovEnd = override.end instanceof Date
            ? override.end
            : (duration ? new Date(ovStart.getTime() + duration) : ovStart);
          pushEvent(ovStart, ovEnd, override.summary || ev.summary, isAllDay);
          return;
        }

        // Normal instance
        const duration = endRaw instanceof Date && startRaw instanceof Date
          ? endRaw - startRaw : 0;
        const instanceEnd = duration ? new Date(instanceStart.getTime() + duration) : instanceStart;
        pushEvent(instanceStart, instanceEnd, ev.summary, isAllDay);
      });
    } else {
      // Non-recurring
      pushEvent(startRaw, endRaw, ev.summary, isAllDay);
    }
  }

  // Sort: all-day first, then by start time
  const sortByStart = (a, b) => {
    if (a.allDay && !b.allDay) return -1;
    if (!a.allDay && b.allDay) return 1;
    return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
  };
  todayEvents.sort(sortByStart);
  tomorrowEvents.sort(sortByStart);

  return res.status(200).json({
    connected: true,
    today: todayEvents,
    tomorrow: tomorrowEvents,
    generatedAt: now.toISOString()
  });
};
