// SEN4013 V&V project — mutation testing.
//
// Each mutant is ONE small change to the code under test. The test suite is run against it:
//   killed    at least one test fails          (the suite notices the fault)
//   survived  every test still passes          (the suite cannot tell the difference)
//
// Usage:  node scripts/mutation.mjs <label> [test files…]
//   node scripts/mutation.mjs original tests/credits.service.test.ts tests/credits.lots.test.ts tests/plan-periods.service.test.ts
//   node scripts/mutation.mjs full
//
// Safety: every source file is backed up first, restored after every mutant, and compared
// byte-for-byte with the backup at the end (and on Ctrl-C).
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CREDITS = 'src/credits.service.ts';
const PERIODS = 'src/plan-periods.service.ts';
const MONTHS = 'src/add-months.ts';

/** op: ROR relational · AOR arithmetic · LCR logical · CR constant · SDL statement deletion · UOI sign */
const MUTANTS = [
  // --- add-months.ts
  { id: 'M01', file: MONTHS, op: 'SDL', what: 'month-end clamp removed',
    find: 'result.setUTCDate(Math.min(day, lastDay));', to: 'result.setUTCDate(day);' },
  { id: 'M02', file: MONTHS, op: 'AOR', what: 'months subtracted instead of added',
    find: 'result.getUTCMonth() + months', to: 'result.getUTCMonth() - months' },
  { id: 'M03', file: MONTHS, op: 'CR', what: 'last day taken from the previous month',
    find: 'result.getUTCMonth() + 1, 0)', to: 'result.getUTCMonth(), 0)' },
  { id: 'M04', file: MONTHS, op: 'CR', what: 'min → max in the clamp',
    find: 'Math.min(day, lastDay)', to: 'Math.max(day, lastDay)' },

  // --- credits.service.ts: charge
  { id: 'M05', file: CREDITS, op: 'ROR', what: 'charge: < → <= (exact balance refused)',
    find: 'available === null || available < input.amount) {', to: 'available === null || available <= input.amount) {' },
  { id: 'M06', file: CREDITS, op: 'AOR', what: 'charge: limit shifted by one (overdraft of 1)',
    find: 'available === null || available < input.amount) {', to: 'available === null || available < input.amount - 1) {' },
  { id: 'M07', file: CREDITS, op: 'UOI', what: 'charge: CONSUME row written with a positive sign',
    find: 'amount: -input.amount,', to: 'amount: input.amount,' },
  { id: 'M08', file: CREDITS, op: 'SDL', what: 'charge: free (0) charge no longer skipped',
    find: 'return; // free template — no movement, no ledger noise', to: '// (mutant: return removed)' },
  { id: 'M09', file: CREDITS, op: 'SDL', what: 'charge: input validation removed (INC-01/02 reintroduced)',
    find: "this.assertWholeAmount(input.amount, 'Charge amount', 0);", to: '' },

  // --- grant
  { id: 'M10', file: CREDITS, op: 'ROR', what: 'negative grant: < → <= (correction to exactly 0 refused)',
    find: 'available < -input.amount)) {', to: 'available <= -input.amount)) {' },
  { id: 'M11', file: CREDITS, op: 'ROR', what: 'grant: lot opened for amount >= 0 instead of > 0',
    find: 'if (input.amount > 0) {\n      await this.openLot', to: 'if (input.amount >= 0) {\n      await this.openLot' },
  { id: 'M12', file: CREDITS, op: 'SDL', what: 'grant: whole-number validation removed',
    find: "this.assertWholeAmount(input.amount, 'Grant amount');", to: '' },
  { id: 'M13', file: CREDITS, op: 'CR', what: 'grant idempotency key prefix dropped',
    find: '`grant:${input.clientRequestId}`,', to: '`${input.clientRequestId}`,' },

  // --- spend order
  { id: 'M14', file: CREDITS, op: 'CR', what: 'spend order: latest expiry first',
    find: "{ expiresAt: { sort: 'asc', nulls: 'last' } },", to: "{ expiresAt: { sort: 'desc', nulls: 'last' } }," },
  { id: 'M15', file: CREDITS, op: 'CR', what: 'spend order: never-expiring lot first',
    find: "{ expiresAt: { sort: 'asc', nulls: 'last' } },", to: "{ expiresAt: { sort: 'asc', nulls: 'first' } }," },
  { id: 'M16', file: CREDITS, op: 'CR', what: 'takeFromLots: min → max (takes more than asked)',
    find: 'const part = Math.min(lot.remaining, left);', to: 'const part = Math.max(lot.remaining, left);' },
  { id: 'M17', file: CREDITS, op: 'ROR', what: 'takeFromLots: left > 0 → left >= 0',
    find: 'if (left > 0) {', to: 'if (left >= 0) {' },

  // --- expiry instant
  { id: 'M18', file: CREDITS, op: 'ROR', what: 'settleExpiry: lte → lt (lot spendable at its expiry instant)',
    find: 'where: { userId, remaining: { gt: 0 }, expiresAt: { lte: new Date() } },', to: 'where: { userId, remaining: { gt: 0 }, expiresAt: { lt: new Date() } },' },
  { id: 'M19', file: CREDITS, op: 'ROR', what: 'getBalance: gt → gte (lot shown at its expiry instant)',
    find: 'remaining: { gt: 0 },\n        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],', to: 'remaining: { gt: 0 },\n        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],' },
  { id: 'M20', file: CREDITS, op: 'ROR', what: 'sweep: lte → lt (sweep misses a lot at its expiry instant)',
    find: 'expiresAt: { lte: new Date() },\n        ...(options.userIds', to: 'expiresAt: { lt: new Date() },\n        ...(options.userIds' },
  { id: 'M21', file: CREDITS, op: 'AOR', what: 'validity one day longer than configured',
    find: 'this.policy.creditValidityDays * DAY_MS', to: '(this.policy.creditValidityDays + 1) * DAY_MS' },
  { id: 'M22', file: CREDITS, op: 'UOI', what: 'EXPIRE row written with a positive sign',
    find: "amount: -total, type: 'EXPIRE'", to: "amount: total, type: 'EXPIRE'" },

  // --- refund
  { id: 'M23', file: CREDITS, op: 'UOI', what: 'refund: lot decremented instead of incremented',
    find: 'data: { remaining: { increment: -entry.amount } },', to: 'data: { remaining: { increment: entry.amount } },' },
  { id: 'M24', file: CREDITS, op: 'SDL', what: 'refund: expiry not settled afterwards (credit returns to an expired lot)',
    find: "await this.settleExpiry(tx, userId);\n      this.logger.info({ generationId, userId, amount }, 'Credits refunded');", to: "this.logger.info({ generationId, userId, amount }, 'Credits refunded');" },
  { id: 'M25', file: CREDITS, op: 'LCR', what: 'refund: duplicate swallowed inside a CALLER transaction',
    find: 'if (!ownsTransaction) {', to: 'if (ownsTransaction) {' },
  { id: 'M26', file: CREDITS, op: 'CR', what: 'refund: non-unique errors treated as "already refunded"',
    find: "if (this.isUniqueViolation(error)) {\n          if (!ownsTransaction) {", to: "if (true) {\n          if (!ownsTransaction) {" },

  // --- purchase / void / forfeit / block
  { id: 'M27', file: CREDITS, op: 'ROR', what: 'purchase: deleted-account flag inverted',
    find: 'accountDeleted: user.deletedAt !== null', to: 'accountDeleted: user.deletedAt === null' },
  { id: 'M28', file: CREDITS, op: 'CR', what: 'purchase: minimum credits 1 → 0 (INC-03 reintroduced)',
    find: "this.assertWholeAmount(input.credits, 'Purchased credits', 1);", to: "this.assertWholeAmount(input.credits, 'Purchased credits', 0);" },
  { id: 'M29', file: CREDITS, op: 'ROR', what: 'voidGrants: two users allowed (> 1 → > 2)',
    find: 'if (userIds.length > 1) {', to: 'if (userIds.length > 2) {' },
  { id: 'M30', file: CREDITS, op: 'SDL', what: 'voidGrants: voided lots are not closed',
    find: 'data: { expiresAt: now },', to: 'data: {},' },
  { id: 'M31', file: CREDITS, op: 'UOI', what: 'forfeitAll: CONSUME row written with a positive sign',
    find: "amount: -credits, type: 'CONSUME', reason: input.reason", to: "amount: credits, type: 'CONSUME', reason: input.reason" },
  { id: 'M32', file: CREDITS, op: 'CR', what: 'blockOrder: every failure reported as "already recorded"',
    find: "if (this.isUniqueViolation(error)) {\n        return false;", to: "if (true) {\n        return false;" },

  // --- balance view / audit / validation helper
  { id: 'M33', file: CREDITS, op: 'ROR', what: 'getBalance: lots with the SAME expiry no longer merged',
    find: 'last.expiresAt.getTime() === lot.expiresAt.getTime()', to: 'last.expiresAt.getTime() !== lot.expiresAt.getTime()' },
  { id: 'M34', file: CREDITS, op: 'LCR', what: 'audit: OR → AND (one disagreement is not enough)',
    find: 'u."credits" <> COALESCE(l."total", 0) OR u."credits"', to: 'u."credits" <> COALESCE(l."total", 0) AND u."credits"' },
  { id: 'M35', file: CREDITS, op: 'CR', what: 'audit: empty scope fails instead of meaning nobody',
    find: "Prisma.join(options.userIds.length > 0 ? options.userIds : [''])", to: 'Prisma.join(options.userIds)' },
  { id: 'M36', file: CREDITS, op: 'ROR', what: 'validation: >= min → > min',
    find: 'amount >= min)', to: 'amount > min)' },
  { id: 'M37', file: CREDITS, op: 'ROR', what: 'sweep: counts users even when nothing was removed',
    find: 'if (removed > 0) {\n        expired += 1;', to: 'if (removed >= 0) {\n        expired += 1;' },

  // --- plan-periods.service.ts
  { id: 'M38', file: PERIODS, op: 'ROR', what: 'open: future paidAt accepted, past one ignored',
    find: 'input.paidAt < now ? input.paidAt : now', to: 'input.paidAt > now ? input.paidAt : now' },
  { id: 'M39', file: PERIODS, op: 'CR', what: 'running-period tolerance 24 h → 25 h',
    find: 'const RUNNING_PERIOD_TOLERANCE_MS = 24 * 60 * 60 * 1000;', to: 'const RUNNING_PERIOD_TOLERANCE_MS = 25 * 60 * 60 * 1000;' },
  { id: 'M40', file: PERIODS, op: 'AOR', what: 'tolerance subtracted instead of added',
    find: 'now.getTime() + RUNNING_PERIOD_TOLERANCE_MS', to: 'now.getTime() - RUNNING_PERIOD_TOLERANCE_MS' },
  { id: 'M41', file: PERIODS, op: 'ROR', what: 'open: monthly plan gets a next grant date (> 1 → >= 1)',
    find: 'nextGrantAt: input.months > 1 ? addMonths(startsAt, 1) : null', to: 'nextGrantAt: input.months >= 1 ? addMonths(startsAt, 1) : null' },
  { id: 'M42', file: PERIODS, op: 'ROR', what: 'open: two-month plan gets no next grant date (> 1 → > 2)',
    find: 'nextGrantAt: input.months > 1 ? addMonths(startsAt, 1) : null', to: 'nextGrantAt: input.months > 2 ? addMonths(startsAt, 1) : null' },
  { id: 'M43', file: PERIODS, op: 'CR', what: 'open: first grant not counted (grantsDone 0)',
    find: 'grantsDone: 1,', to: 'grantsDone: 0,' },
  { id: 'M44', file: PERIODS, op: 'ROR', what: 'grantNext: one grant too many (< → <=)',
    find: 'index < period.grantsTotal ? addMonths', to: 'index <= period.grantsTotal ? addMonths' },
  { id: 'M45', file: PERIODS, op: 'CR', what: 'grantNext: next date computed from NOW, not from the start (drift)',
    find: 'addMonths(period.startsAt, index) : null', to: 'addMonths(now, 1) : null' },
  { id: 'M46', file: PERIODS, op: 'AOR', what: 'refundOrder: last monthly grant not voided',
    find: 'Math.max(period.grantsDone - 1, 0)', to: 'Math.max(period.grantsDone - 2, 0)' },
  { id: 'M47', file: PERIODS, op: 'AOR', what: 'refundOrder: wrong grant keys (i + 2 → i + 1)',
    find: 'grantRequestId(period.id, i + 2)', to: 'grantRequestId(period.id, i + 1)' },
  { id: 'M48', file: PERIODS, op: 'CR', what: 'classifyRefunded: never / unlinked swapped',
    find: "return blocked ? 'never' : 'unlinked';", to: "return blocked ? 'unlinked' : 'never';" },
  { id: 'M49', file: PERIODS, op: 'SDL', what: 'grantDue: deleted accounts no longer skipped',
    find: 'nextGrantAt: { lte: now }, user: { deletedAt: null } },', to: 'nextGrantAt: { lte: now } },' },
  { id: 'M50', file: PERIODS, op: 'ROR', what: 'open: months validation < 1 → < 0 (0 months allowed)',
    find: 'input.months < 1) {', to: 'input.months < 0) {' },
];

const [label, ...testFiles] = process.argv.slice(2);
if (label === undefined) {
  console.error('usage: node scripts/mutation.mjs <label> [test files…]');
  process.exit(2);
}

const files = [...new Set(MUTANTS.map((m) => m.file))];
const backupDir = mkdtempSync(join(tmpdir(), 'vv-mutation-backup-'));
const original = new Map();
for (const file of files) {
  original.set(file, readFileSync(join(root, file), 'utf8'));
  copyFileSync(join(root, file), join(backupDir, file.replaceAll('/', '__')));
}
const restoreAll = () => {
  for (const file of files) {
    writeFileSync(join(root, file), original.get(file));
  }
};
process.on('SIGINT', () => {
  restoreAll();
  process.exit(130);
});

// Every pattern must match exactly once, or the mutant would not be the one described.
for (const m of MUTANTS) {
  const count = original.get(m.file).split(m.find).length - 1;
  if (count !== 1) {
    console.error(`${m.id}: pattern matches ${count} times in ${m.file} (expected 1)`);
    process.exit(2);
  }
}

const runTests = () =>
  spawnSync(
    process.execPath,
    [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...testFiles, '--bail', '1', '--reporter', 'dot'],
    { cwd: root, encoding: 'utf8', timeout: 180_000 },
  );

const sanity = runTests();
if (sanity.status !== 0) {
  console.error('The suite does not pass on the unmutated code — fix that first.');
  console.error(sanity.stdout.slice(-2000));
  process.exit(2);
}

const results = [];
try {
  for (const m of MUTANTS) {
    writeFileSync(join(root, m.file), original.get(m.file).replace(m.find, m.to));
    const run = runTests();
    writeFileSync(join(root, m.file), original.get(m.file));
    const killed = run.status !== 0;
    const failing = /FAIL\s+(\S+)\s+>\s+([^\n]+)/.exec((run.stdout ?? '').replace(/\x1b\[[0-9;]*m/g, ''));
    results.push({
      id: m.id,
      file: m.file,
      op: m.op,
      what: m.what,
      status: killed ? 'killed' : 'survived',
      killedBy: killed ? (failing ? `${failing[1]} > ${failing[2].trim()}` : run.error ? 'timeout' : 'test run failed') : null,
    });
    console.log(`${m.id} ${killed ? 'killed  ' : 'SURVIVED'} ${m.what}`);
  }
} finally {
  restoreAll();
}

for (const file of files) {
  const backup = readFileSync(join(backupDir, file.replaceAll('/', '__')), 'utf8');
  if (readFileSync(join(root, file), 'utf8') !== backup) {
    console.error(`RESTORE FAILED for ${file}; the backup is in ${backupDir}`);
    process.exit(1);
  }
}

const killed = results.filter((r) => r.status === 'killed').length;
const summary = { label, testFiles: testFiles.length > 0 ? testFiles : ['(all)'], total: results.length, killed, survived: results.length - killed, score: Number(((killed / results.length) * 100).toFixed(1)), results };
mkdirSync(join(root, 'vv-evidence'), { recursive: true });
writeFileSync(join(root, 'vv-evidence', `mutation-${label}.json`), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`\n${label}: ${killed}/${results.length} killed — mutation score ${summary.score}%`);
console.log('Source files restored and verified against the backup.');
