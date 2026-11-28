import type { IncidentDay, Severity, SpIncident, SpSummary } from './types';

/** The board reads status.json, so severity comes from the page indicator alone. */
export function severityFromIndicator(indicator: string | undefined): Severity {
  switch (indicator) {
    case 'none':
      return 'operational';
    case 'minor':
      return 'degraded';
    case 'major':
    case 'critical':
      return 'outage';
    case 'maintenance':
      return 'maintenance';
    default:
      return 'unknown';
  }
}

const COMPONENT_SEVERITY: Record<string, Severity> = {
  operational: 'operational',
  degraded_performance: 'degraded',
  partial_outage: 'degraded',
  under_maintenance: 'maintenance',
  major_outage: 'outage',
};

const RANK: Record<Severity, number> = {
  operational: 0,
  maintenance: 1,
  degraded: 2,
  outage: 3,
  unknown: 0,
};

export function worst(a: Severity, b: Severity): Severity {
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * The page indicator is authoritative, but a component sitting in major_outage is a
 * real outage even when the indicator lags, so the worse of the two wins.
 */
export function severityOf(summary: SpSummary): Severity {
  let severity = severityFromIndicator(summary.status?.indicator);
  for (const component of summary.components ?? []) {
    if (component.group) continue;
    const s = COMPONENT_SEVERITY[component.status];
    if (s) severity = worst(severity, s);
  }
  return severity;
}

export function severityLabel(severity: Severity): string {
  switch (severity) {
    case 'operational':
      return 'Operational';
    case 'degraded':
      return 'Degraded';
    case 'outage':
      return 'Outage';
    case 'maintenance':
      return 'Maintenance';
    default:
      return 'Unknown';
  }
}

/**
 * Per-day incident time for the history chart.
 *
 * Overlapping incidents are merged inside a day, so the number means "time with at
 * least one incident open" rather than the sum of every incident's duration. Providers
 * like Cloudflare post many simultaneous regional incidents, and a summed figure would
 * look far worse than the day actually was.
 */
export function incidentDays(incidents: SpIncident[], days: number): IncidentDay[] {
  const now = new Date();
  const impactRank: Record<string, number> = { none: 0, minor: 1, major: 2, critical: 3 };

  const intervals: { start: number; end: number; impact: IncidentDay['worst'] }[] = [];
  for (const incident of incidents) {
    if (incident.impact === 'none') continue;
    const start = new Date(incident.created_at).getTime();
    if (!Number.isFinite(start)) continue;
    const end = incident.resolved_at ? new Date(incident.resolved_at).getTime() : Date.now();
    if (!Number.isFinite(end) || end <= start) continue;
    intervals.push({ start, end, impact: incident.impact as IncidentDay['worst'] });
  }

  const localKey = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const buckets: IncidentDay[] = [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let i = days - 1; i >= 0; i--) {
    // Local midnight to local midnight. A DST day is 23 or 25 hours long, so adding a
    // fixed 86_400_000 would shift the buckets by an hour twice a year and drop or
    // double-count incidents that start near midnight.
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const dayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i + 1);

    const overlaps = intervals
      .filter((iv) => iv.end > dayStart.getTime() && iv.start < dayEnd.getTime())
      .map((iv) => ({
        start: Math.max(iv.start, dayStart.getTime()),
        end: Math.min(iv.end, dayEnd.getTime()),
        impact: iv.impact,
      }))
      .sort((a, b) => a.start - b.start);

    let minutes = 0;
    let worst: IncidentDay['worst'] = 'none';

    if (overlaps.length) {
      let cursorStart = overlaps[0].start;
      let cursorEnd = overlaps[0].end;
      for (const iv of overlaps) {
        if (impactRank[iv.impact] > impactRank[worst]) worst = iv.impact;
        if (iv.start <= cursorEnd) {
          cursorEnd = Math.max(cursorEnd, iv.end);
        } else {
          minutes += cursorEnd - cursorStart;
          cursorStart = iv.start;
          cursorEnd = iv.end;
        }
      }
      minutes += cursorEnd - cursorStart;
    }

    buckets.push({
      date: localKey(dayStart),
      minutes: Math.round(minutes / 60_000),
      count: overlaps.length,
      worst,
    });
  }

  return buckets;
}

/**
 * Scheduled maintenance worth showing: upcoming or still running, soonest first.
 * Providers keep finished windows in `scheduled_maintenances`, and the API gives
 * `scheduled_for`/`scheduled_until` for the window itself, so `created_at` (when the
 * entry was published) is the wrong thing to sort or label by.
 */
export function upcomingMaintenances(list: SpIncident[], graceHours = 6): SpIncident[] {
  const cutoff = Date.now() - graceHours * 3_600_000;
  const endOf = (m: SpIncident) => {
    const iso = m.scheduled_until ?? m.scheduled_for ?? m.created_at;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  };
  const startOf = (m: SpIncident) => {
    const t = Date.parse(m.scheduled_for ?? m.created_at);
    return Number.isFinite(t) ? t : 0;
  };
  return list.filter((m) => endOf(m) > cutoff).sort((a, b) => startOf(a) - startOf(b));
}

export function formatMinutes(minutes: number): string {
  if (minutes <= 0) return '0m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/**
 * A timestamp as a human reads it: time only when it happened today, date plus time
 * otherwise. Incidents routinely stay open for days, and "since 02:53" alone is a lie
 * once that 02:53 was three days ago.
 */
export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'unknown';
  const now = new Date();
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return time;
  const date = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
  return `${date} ${time}`;
}

/** Short calendar date, e.g. "30 Nov", used for scheduled maintenance. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return 'unscheduled';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'unscheduled';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

export function formatAgo(ts: number): string {
  if (!ts) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}
