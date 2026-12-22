// Keep the provider's spelling in the evidence; compare complete dates by day.
const dayMs = 86_400_000;
const mailMonths = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const mailWallClock = /^(?:([A-Za-z]{3}), )?(\d{1,2}) ([A-Za-z]{3}) (\d{4}) ((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)$/u;
const fullDayOrZoned = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(?:[Zz]|([+-])([01]\d|2[0-3]):?([0-5]\d)))?$/u;
const previousReportShape = /^\d{4}(?:-\d{2}(?:-\d{2})?)?(?:T[^ ]+)?$/u;

// Newly visible date evidence can use slack but must not displace old excerpts.
export const additionalPublicationReports = Symbol('additional publication reports');

export function publicationReport(provider, date) {
  if (date && (previousReportShape.test(date) || fullDayOrZoned.test(date)))
    return { date, provider, kind: 'provider_reported' };
}

function comparableDay(value) {
  const m = fullDayOrZoned.exec(value);
  if (!m) return;
  const [,year,month,day,hour,minute,sign,offsetHour,offsetMinute] = m;
  const date = new Date(0);
  date.setUTCFullYear(+year, +month-1, +day);
  if (date.getUTCFullYear() !== +year || date.getUTCMonth() !== +month-1 || date.getUTCDate() !== +day)
    return; // Do not let an invalid day roll over to another month.
  const calendarDay = date.getTime() / dayMs;
  if (hour === undefined) return { basis: 'calendar', day: calendarDay };
  // Numeric offsets cannot move a fractional second over a day boundary
  // without moving its minute. -00:00 denotes known UTC, not an unzoned clock.
  const offset = sign ? (+offsetHour*60 + +offsetMinute)*(sign === '+' ? 1 : -1) : 0;
  const utcDay = calendarDay + Math.floor((+hour*60 + +minute - offset)/1440);
  return { basis: 'utc', day: utcDay };
}

// Filtering accepts complete days and unambiguous instants. The extra
// publication spellings below do not change which reports prove a conflict.
export function publicationWindowDay(value) {
  if (!value) return;
  const direct = comparableDay(value);
  if (direct) return direct.day;

  const zone = /(?: ?(?:Z|([+-](?:[01]\d|2[0-3]):?[0-5]\d))| (?:UTC|GMT))$/iu.exec(value);
  if (!zone) return;
  let wall = value.slice(0, zone.index);
  const mail = zone[0].startsWith(' ') && mailWallClock.exec(wall);
  if (mail) {
    const [, weekday, day, month, year, time] = mail;
    const monthNumber = mailMonths.indexOf(month.toLowerCase()) + 1;
    const date = `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`;
    // A written weekday describes the publisher's local date, before applying the offset.
    if (weekday && new Date(date + 'T00:00Z').toUTCString().slice(0, 3).toLowerCase() !== weekday.toLowerCase()) return;
    wall = date + 'T' + time;
  }
  // 24:00 ends the written day, before the explicit offset is applied.
  const midnight = /^[Tt ]24:00(?::00(?:\.0+)?)?$/u.test(wall.slice(10));
  const stamp = (midnight ? wall.slice(0, 10) + 'T00:00' : wall) + (zone[1] ?? 'Z');
  if (stamp === value) return;
  const absolute = comparableDay(stamp);
  if (absolute) return absolute.day + Number(midnight);
}

function conflictWitnesses(reports, days) {
  const first = new Map();
  for (const report of reports) {
    const comparable = days.get(report);
    if (!comparable) continue;
    const prior = first.get(comparable.basis);
    if (!prior) first.set(comparable.basis, { report, day: comparable.day });
    else if (prior.day !== comparable.day) return [prior.report, report];
  }
}

function differentWrittenDay(reports) {
  return reports.find(report => report.date.slice(0,10) !== reports[0].date.slice(0,10));
}

export function withPublicationReportFields(row, reportFields) {
  const { dateConflict, publicationDates, ...primary } = row;
  return { ...primary, ...reportFields };
}

export function applyPublicationReports(row, reports, withinGroup = false) {
  if (reports.length < 2) return;
  delete row[additionalPublicationReports];
  const days = new Map(reports.map(report => [report, comparableDay(report.date)]));
  const firstBasis = days.get(reports[0])?.basis;
  const incomparable = reports.slice(1).find(report => !days.get(report) || days.get(report).basis !== firstBasis);
  const conflict = conflictWitnesses(reports, days);
  if (conflict) row.dateConflict = true;
  else delete row.dateConflict;

  const other = incomparable ?? differentWrittenDay(reports);
  const witnesses = conflict ?? (other && [reports[0], other]);
  if (!witnesses) return;

  // Keep both original witnesses even if a contradiction occurs late in
  // the same group. Do not restore the excluded row itself.
  const visible = reports.slice(0, 6);
  for (const witness of witnesses) {
    if (!visible.includes(witness))
      visible[visible.findLastIndex(report => !witnesses.includes(report))] = witness;
  }
  row.publicationDates = visible;

  // Only evidence previously shown gets its normal packing priority.
  // Never carry forward a legacy true flag without a comparable pair.
  const previous = withinGroup ? reports.filter(r => previousReportShape.test(r.date)) : reports;
  const oldLabel = differentWrittenDay(previous);
  const primary = oldLabel ? previous.slice(0, 6) : [];
  if (!withinGroup && oldLabel && !differentWrittenDay(primary)) primary[5] = oldLabel;
  if (visible.length === primary.length && visible.every((report, i) => report === primary[i])) return;

  row[additionalPublicationReports] = {
    primary: {
      ...(conflictWitnesses(primary, days) && { dateConflict: true }),
      ...(primary.length && { publicationDates: primary }),
    },
    complete: {
      ...(conflict && { dateConflict: true }),
      publicationDates: visible,
    },
  };
}

// Lower priority than both the old row and any old optional date report.
// The selected in-window publication must itself supply one witness.
export function addCrossWindowDateConflict(row, retained, excluded) {
  if (row.dateConflict) return;
  const inDay = comparableDay(retained.date);
  if (!inDay) return;
  const witness = excluded.find(report => {
    const day = comparableDay(report.date);
    return day?.basis === inDay.basis && day.day !== inDay.day;
  });
  if (!witness) return;
  const reports = new Map();
  for (const report of [...(row.publicationDates ?? []), retained, witness])
    reports.set(report.provider + '|' + report.date, report);
  if (reports.size > 6) return; // Never displace existing date evidence.
  row[additionalPublicationReports] = {
    ...row[additionalPublicationReports],
    crossWindow: { dateConflict: true, publicationDates: [...reports.values()] },
  };
}
