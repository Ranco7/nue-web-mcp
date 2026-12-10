import { createHash } from 'node:crypto';

const acquiredAt = Symbol('research section acquisition attempt');
const ledgerKey = 'sectionAcquisitionLedger';
const groups = ['relatedPassages', 'pendingPassages'];

export function withSectionAcquisition(record, attempt, destination) {
  const verifiedAttempt = attempt && record.passages?.length ? attempt : undefined;
  const location = destination === true || (typeof destination === 'string' && destination) ? destination : undefined;
  if (verifiedAttempt || location) Object.defineProperty(record, acquiredAt, {
    value: { attempt: verifiedAttempt, location }, configurable: true,
  });
  return record;
}

export const hasSectionAcquisition = record => record[acquiredAt]?.attempt !== undefined;
export const acquiredSectionLocation = record => record[acquiredAt]?.location;

function visitRecords(job, visit) {
  for (const [row, source] of job.sources.entries()) {
    visit(source, row, 0, 0);
    for (const [kind, field] of groups.entries()) {
      for (const [index, record] of (source[field] ?? []).entries()) visit(record, row, kind + 1, index);
    }
  }
}

function collect(job) {
  const slots = [];
  visitRecords(job, (record, row, kind, index) => {
    const meta = record[acquiredAt];
    if (meta) slots.push([row, kind, index, meta.attempt ?? 0, meta.location ?? null]);
  });
  return slots;
}

function importInlineMetadata(job) {
  // Earlier implementations kept citation hints inside a passage group.
  // Preserve those historical locations without certifying their delivery.
  // Only a real checkpoint write will move the metadata off the old row.
  visitRecords(job, (record, _row, kind) => {
    if (kind) withSectionAcquisition(record, undefined, record.documentUrl || (record.verifiedFragment === true));
    delete record.documentUrl;
    delete record.verifiedFragment;
    delete record.sectionAcquisitionVerified;
  });
}

function restore(job, slots, version = 2) {
  for (const slot of slots) {
    if (!Array.isArray(slot) || slot.length !== (version === 1 ? 4 : 5)) continue;
    const [row, kind, index, attempt, destination] = slot;
    if (![row, kind, index, attempt].every(Number.isSafeInteger) || row < 0 || index < 0 ||
        kind < 0 || kind > groups.length || attempt < 0 || attempt > job.used.pages) continue;
    const source = job.sources[row];
    if (kind === 0) {
      if (source?.passageScope?.kind === 'fragment') withSectionAcquisition(source, attempt);
    } else {
      const record = source?.[groups[kind - 1]]?.[index];
      if (!record) continue;
      const location = version === 1 ? acquiredSectionLocation(record) : destination;
      withSectionAcquisition(record, location === true ? attempt : 0, location);
    }
  }
  return job;
}

function digest(prefix, slots) {
  return createHash('sha256').update(prefix).update('\0').update(JSON.stringify(slots)).digest('hex');
}

export function encodeResearchCheckpoint(job) {
  const raw = JSON.stringify(job), slots = collect(job);
  if (!slots.length) return raw;
  const prefix = raw.slice(0, -1);
  // The old public view never forwards job-level private fields. A proof
  // addresses an acquisition attempt and a slot in this *exact snapshot*,
  // not a URL that another acquisition, resume or old binary might reuse.
  const ledger = { version: 2, digest: digest(prefix, slots), slots };
  return prefix + ',"' + ledgerKey + '":' + JSON.stringify(ledger) + '}';
}

export function decodeResearchCheckpoint(raw) {
  const job = JSON.parse(raw), ledger = job[ledgerKey];
  delete job[ledgerKey];
  if (ledger?.version !== 2) importInlineMetadata(job);
  if ((ledger?.version !== 1 && ledger?.version !== 2) || !Array.isArray(ledger.slots)) return job;
  const tail = ',"' + ledgerKey + '":' + JSON.stringify(ledger) + '}';
  // Read-only old processes preserve the exact original JSON. A checkpoint
  // written by an older process is unsupported for renewed proof, even if
  // it preserves the unknown ledger. Do not rewrite it during a status read.
  if (!raw.endsWith(tail) || digest(raw.slice(0, -tail.length), ledger.slots) !== ledger.digest) return job;
  return restore(job, ledger.slots, ledger.version);
}

export function cloneResearchCheckpoint(job) {
  return restore(structuredClone(job), collect(job));
}
