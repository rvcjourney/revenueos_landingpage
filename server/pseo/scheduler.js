import { supabase } from '../lib/supabase.js';
import { publishEntry } from './publishEntry.js';

const LOG = '[pseo:scheduler]';

// Resolves "today's date" and "the current hour" in a given IANA timezone
// (falling back to UTC), using Node's built-in Intl support — no new
// dependency needed just for this one comparison (CLAUDE.md §10's
// minimal-dependency rule). Throws if `timezone` isn't a real IANA zone name;
// callers here are already wrapped in a try/catch that treats a throw as
// "skip this project," not a crash (see runOneSchedule below) — the write
// path (POST /schedule, pseoRoutes.js) also validates the timezone up front
// so this should only ever throw for a row saved before that validation
// existed.
function getHourAndDateInTimezone(timezone) {
  const tz = timezone || 'UTC';
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  let hour = parseInt(map.hour, 10);
  if (hour === 24) hour = 0; // some locales report midnight as "24" under hour12: false
  return { hour, dateStr: `${map.year}-${map.month}-${map.day}` };
}

// Publishes up to `pages_per_day` approved-but-not-yet-published entries for
// ONE project's schedule, if it's actually due today. Never throws — every
// Supabase call checks its own `error` (returns early, doesn't throw), and
// every publishEntry() call is individually try/caught so one entry's
// failure can't stop the others or bubble up to the caller.
async function runOneSchedule(schedule) {
  const {
    id: scheduleId,
    project_id: projectId,
    pages_per_day: pagesPerDay,
    publish_hour: publishHour,
    timezone,
    last_run_date: lastRunDate,
  } = schedule;

  const { hour, dateStr: today } = getHourAndDateInTimezone(timezone);

  if (lastRunDate === today) {
    console.log(`${LOG} projectId=${projectId} already ran today (${today}) — skipping`);
    return;
  }
  if (hour < (publishHour ?? 9)) {
    console.log(`${LOG} projectId=${projectId} not due yet — currentHour=${hour} publishHour=${publishHour}`);
    return;
  }

  console.log(`${LOG} projectId=${projectId} is due for ${today} — loading project + approved entries`);

  const { data: project, error: projectError } = await supabase
    .from('landingpage_projects')
    .select('*')
    .eq('id', projectId)
    .single();
  if (projectError || !project) {
    console.error(`${LOG} projectId=${projectId} — could not load project, skipping this run:`, projectError);
    return;
  }

  const limit = Math.max(1, Number(pagesPerDay) || 1);
  const { data: entries, error: entriesError } = await supabase
    .from('landingpage_pseo_entries')
    .select('*')
    .eq('project_id', projectId)
    .eq('status', 'approved')
    .order('created_at', { ascending: true })
    .limit(limit);
  if (entriesError) {
    console.error(`${LOG} projectId=${projectId} — could not load approved entries, skipping this run:`, entriesError);
    return;
  }

  console.log(`${LOG} projectId=${projectId} — publishing ${entries.length} of up to ${limit} approved entr${entries.length === 1 ? 'y' : 'ies'}`);

  let successCount = 0;
  let failCount = 0;
  for (const entry of entries) {
    try {
      await publishEntry({ project, entry, regenerate: false, logTag: LOG, usageContext: { userId: project.user_id || null, projectId, action: 'pseo_page' } });
      successCount++;
    } catch (err) {
      failCount++;
      console.error(`${LOG} projectId=${projectId} entryId=${entry.id} publish failed:`, err);
    }
  }

  // Marked regardless of how many entries succeeded/failed — today's run
  // happened; a failed entry stays 'approved' and is picked up again on the
  // NEXT due day, not retried again later today (matches "prevent
  // double-runs in a day", the column's own stated purpose in schema.sql).
  const { error: updateError } = await supabase
    .from('landingpage_pseo_schedule')
    .update({ last_run_date: today })
    .eq('id', scheduleId);
  if (updateError) {
    console.error(`${LOG} projectId=${projectId} — failed to update last_run_date:`, updateError);
  }

  console.log(`${LOG} projectId=${projectId} — done: published=${successCount} failed=${failCount}`);
}

// Runs the full auto-publish sweep once: every project with
// auto_publish_enabled = true, checked against its own due-today condition,
// publishes up to its pages_per_day approved entries. Never throws — called
// both by the setInterval wiring in server/index.js (only when
// PSEO_SCHEDULER_ENABLED=true, see that file) and directly by the
// admin-only POST /api/pseo/run-scheduler endpoint (pseoRoutes.js) for
// on-demand testing without waiting for the timer.
export async function runScheduledPublishes() {
  console.log(`${LOG} sweep starting`);

  const { data: schedules, error: schedulesError } = await supabase
    .from('landingpage_pseo_schedule')
    .select('*')
    .eq('auto_publish_enabled', true);
  if (schedulesError) {
    console.error(`${LOG} Supabase select from landingpage_pseo_schedule failed — aborting this sweep:`, schedulesError);
    return;
  }
  if (!schedules?.length) {
    console.log(`${LOG} no projects have auto-publish enabled — nothing to do`);
    return;
  }
  console.log(`${LOG} ${schedules.length} project(s) have auto-publish enabled — checking each for due-today`);

  for (const schedule of schedules) {
    try {
      await runOneSchedule(schedule);
    } catch (err) {
      // runOneSchedule() is written to never throw itself — this is only a
      // safety net for a genuinely unexpected bug (e.g. an invalid saved
      // timezone reaching getHourAndDateInTimezone), same convention as every
      // route's catch-all in pseoRoutes.js. One project's crash never stops
      // the sweep for the rest.
      console.error(`${LOG} unhandled error for projectId=${schedule.project_id} — skipping it this sweep:`, err);
    }
  }

  console.log(`${LOG} sweep complete`);
}
