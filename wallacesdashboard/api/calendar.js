// api/calendar.js — Today's Plan calendar feed
// Reads ICAL_URL from environment (NEVER hardcoded, logged, or committed).
// Returns today's and tomorrow's events only: title, start, end, allDay.
// No descriptions, no attendees.
//
// SECURITY NOTE: This endpoint is publicly reachable (no auth).
// It exposes event titles, start times, and end times for today and tomorrow
// from your Google Calendar iCal feed. No attendees, no descriptions, no URLs.

const ical = require('node-ical');

function vanNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Vancouver' }));
}

function vanDK(d) {
  const v = new Date(d.toLocaleString('en-US', { timeZone: 'America/Vancouver' }));
  const y = v.getFullYear();
  const m = String(v.getMonth() + 1).padStart(2, '0');
  const dy = String(v.getDate()).padStart(2, '0');
  return `${y}-${m}-${dy}`;
}

function addDays(dk, n) {
  const d = new Date(dk + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return vanDK(d);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'private, max-age=120');

  const url = process.env.ICAL_URL;
  if (!url) {
    return res.status(200).json({ connected: false });
  }

  const now = vanNow();
  const todayDK = vanDK(now);
  const tomorrowDK = addDays(todayDK, 1);

  // Fetch window: yesterday to day after tomorrow (UTC) to catch all timezone variants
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

  const todayEvents = [];
  const tomorrowEvents = [];

  // Build a map of RECURRENCE-ID overrides and EXDATE sets
  const overrides = {};   // uid -> Map(recurrenceId_iso -> event)
  const exdates = {};     // uid -> Set(date_iso)

  for (const key of Object.keys(events)) {
    const ev = events[key];
    if (ev.type !== 'VEVENT') continue;
    const uid = ev.uid || key;

    if (ev.recurrenceid) {
      if (!overrides[uid]) overrides[uid] = new Map();
      const rid = new Date(ev.recurrenceid).toISOString();
      overrides[uid].set(rid, ev);
    }

    if (ev.exdate) {
      if (!exdates[uid]) exdates[uid] = new Set();
      const exd = ev.exdate;
      const dates = Array.isArray(exd) ? exd : Object.values(exd);
      dates.forEach(d => {
        try { exdates[uid].add(new Date(d).toISOString()); } catch {}
      });
    }
  }

  for (const key of Object.keys(events)) {
    const ev = events[key];
    if (ev.type !== 'VEVENT') continue;
    if (ev.recurrenceid) continue; // handled via overrides map
    if (ev.status === 'CANCELLED') continue;

    const uid = ev.uid || key;

    function processInstance(start, end, allDay) {
      const startISO = start instanceof Date ? start.toISOString() : String(start);

      // Check EXDATE
      if (exdates[uid] && exdates[uid].has(startISO)) return;

      // Check for RECURRENCE-ID override
      let useEv = ev;
      if (overrides[uid] && overrides[uid].has(startISO)) {
        useEv = overrides[uid].get(startISO);
        if (useEv.status === 'CANCELLED') return;
      }

      const title = (useEv.summary || '').trim();
      if (!title) return;

      let dk;
      if (allDay) {
        // allDay dates are plain date strings or Date objects — use Vancouver date
        dk = typeof start === 'string' ? start.slice(0, 10) : vanDK(start);
      } else {
        dk = vanDK(start);
      }

      const item = {
        title,
        start: start instanceof Date ? start.toISOString() : start,
        end:   end instanceof Date   ? end.toISOString()   : end,
        allDay
      };

      if (dk === todayDK) todayEvents.push(item);
      else if (dk === tomorrowDK) tomorrowEvents.push(item);
    }

    const startRaw = ev.start;
    const endRaw   = ev.end || ev.start;
    const allDay   = !!(ev.datetype === 'date' || ev.start?.dateOnly || ev.start?.toISOString?.()?.endsWith('T00:00:00.000Z') && ev.datetype === 'date');

    // Check if it's an all-day event by seeing if it has no time component
    const isAllDay = ev.datetype === 'date';

    if (ev.rrule) {
      // Expand recurring events within our window
      let instances;
      try {
        instances = ev.rrule.between(windowStart, windowEnd, true);
      } catch {
        instances = [];
      }
      instances.forEach(instanceStart => {
        const duration = endRaw instanceof Date && startRaw instanceof Date
          ? endRaw - startRaw
          : 0;
        const instanceEnd = duration ? new Date(instanceStart.getTime() + duration) : instanceStart;
        processInstance(instanceStart, instanceEnd, isAllDay);
      });
    } else {
      processInstance(startRaw, endRaw, isAllDay);
    }
  }

  // Sort by start time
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
