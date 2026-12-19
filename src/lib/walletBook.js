import { LedgerEntry, RedemptionRequest, ReferralEntry, Task } from '../models/index.js';
import { moneyPosition } from './money.js';
import { JOINING_BONUS_TYPES, personAccountIds, REFERRAL_EARNING_TYPES } from './referral.js';
import { duesPaymentSource, helperEarnings } from './wallet.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/*
 * The helper's wallet as a passbook: one row per thing that happened, what it
 * did to their money, and the balance after it. Newest first.
 *
 *   19 Dec  GH-YCSZVK   −37.36   −23.39
 *   19 Dec  Withdraw    −45.00    13.97
 *
 * A booking's row is what Pro Helper owes them for it (+) or they owe Pro
 * Helper (−): what they earned less what the customer handed them. Bonuses,
 * withdrawals, payments and adjustments are rows in the same list.
 *
 * Rows that only move money between the two sides of the books (netting) add
 * up to nothing and are left out, and so is a withdrawal that was turned down:
 * the money never left.
 */

/** How the sum on a booking's row was reached — what tapping it shows. */
function jobDetail(task, amount) {
  const p = task?.pricing || {};
  const online = task?.paymentMode === 'ONLINE';
  return {
    taskId: task ? String(task._id) : null,
    method: online ? 'ONLINE' : 'CASH',
    services: (task?.services || []).map((s) => ({ code: s.code, name: s.name, amount: round2(s.amount) })),
    jobValue: round2(p.servicesAmount),
    commission: round2(p.helperCommission),
    commissionPercent: p.helperCommissionPercent || 0,
    earned: round2(p.helperPayout),
    /** What the customer handed the helper: the bill, less anything Pro Helper covered. */
    collected: online ? 0 : round2((p.total || 0) - (p.referralCredit || 0)),
    proHelperPays: Math.max(0, amount),
    youPay: Math.max(0, round2(-amount)),
  };
}

/** Every booking row: the earning (online) or the difference (cash), off the ledger. */
function jobRows(ledger, tasks) {
  const byTask = new Map();
  for (const e of ledger) {
    if (!e.taskId || !['JOB_EARNING', 'PLATFORM_COMMISSION', 'REFERRAL_CREDIT'].includes(e.type)) continue;
    const key = String(e.taskId);
    if (!byTask.has(key)) byTask.set(key, { key, at: e.createdAt, seq: String(e._id), amount: 0 });
    const row = byTask.get(key);
    if (e.createdAt < row.at) Object.assign(row, { at: e.createdAt, seq: String(e._id) });
    if (e.type === 'REFERRAL_CREDIT') row.amount += e.amount;
    else if (e.type === 'PLATFORM_COMMISSION') row.amount -= e.amount;
    // A cash earning is already in their hand; only an online one is still to come.
    else if (tasks.get(key)?.paymentMode === 'ONLINE') row.amount += e.amount;
  }
  return [...byTask.values()].map((r) => {
    const task = tasks.get(r.key);
    const amount = round2(r.amount);
    return { id: `job:${r.key}`, at: r.at, seq: r.seq, kind: 'JOB', amount, code: task?.code || '', job: jobDetail(task, amount) };
  });
}

/** Ledger rows that are not bookings: admin changes, payments, payouts. */
function moneyRows(ledger, heldBy) {
  const rows = [];
  for (const e of ledger) {
    const ref = String(e.ref || '');
    const base = { id: String(e._id), at: e.createdAt, note: e.note || '' };
    if (e.type === 'ADJUSTMENT') {
      const credit = e.direction === 'CREDIT';
      rows.push({ ...base, kind: credit ? 'ADDED' : 'DEDUCTED', amount: round2(credit ? e.amount : -e.amount) });
    } else if (e.type === 'DUES_PAYMENT') {
      // The other two sources are netting: this side in, the other side out.
      if (duesPaymentSource(e) === 'PAID') rows.push({ ...base, kind: 'PAID_TO_PROHELPER', amount: round2(e.amount) });
    } else if (e.type === 'PAYOUT') {
      if (ref.startsWith('net:') || heldBy.has(String(e._id))) continue;
      rows.push({ ...base, kind: ref.startsWith('withdraw:') ? 'WITHDRAWAL' : 'PAID_TO_YOU', amount: -round2(e.amount) });
    }
  }
  return rows;
}

/** Bonuses, and referral money spent or returned in any of this person's roles. */
function bonusRows(referral, heldBy, requests) {
  const rows = [];
  for (const e of referral) {
    const base = { id: String(e._id), at: e.createdAt, note: e.note || '', amount: round2(e.amount) };
    if (e.type === 'DUES_SETTLEMENT') continue;
    if (REFERRAL_EARNING_TYPES.includes(e.type)) {
      rows.push({
        ...base,
        kind: JOINING_BONUS_TYPES.includes(e.type) ? 'JOINING_BONUS' : 'REFERRAL_BONUS',
        name: firstName(e.counterpartyId?.name),
      });
    } else if (e.type === 'BOOKING_REDEMPTION' || e.type === 'BOOKING_REFUND') {
      rows.push({ ...base, kind: e.type === 'BOOKING_REDEMPTION' ? 'USED_ON_BOOKING' : 'BOOKING_REFUND', code: e.taskId?.code || '' });
    } else if (e.type === 'PARTNER_REDEMPTION') {
      if (heldBy.has(String(e._id))) continue;
      const refundOf = String(e.ref || '').startsWith('refund_req:') ? requests.get(String(e.ref).slice('refund_req:'.length)) : null;
      // Returned by a request whose money-out row is left out too.
      if (refundOf?.referralEntryId) continue;
      rows.push({ ...base, kind: e.amount < 0 ? 'WITHDRAWAL' : 'WITHDRAWAL_RETURNED' });
    }
  }
  return rows;
}

/** A withdrawal is one row, whichever sides of the books the money came out of. */
const withdrawalRows = (requests) =>
  requests
    .filter((r) => r.status !== 'REJECTED' && (r.payoutEntryId || r.referralEntryId))
    .map((r) => ({
      id: `withdrawal:${r._id}`,
      at: r.createdAt,
      seq: String(r._id),
      kind: 'WITHDRAWAL',
      amount: -round2(r.amount),
      status: r.status === 'PAID' ? 'PAID' : 'PENDING',
      to: String(r.paymentDetails || '').replace(/^UPI: /, ''),
      processedAt: r.processedAt || null,
      note: '',
    }));

/** Every referral reward and joining bonus this person has been given, in any role. */
export async function bonusTotal(user) {
  const [row] = await ReferralEntry.aggregate([
    { $match: { userId: { $in: await personAccountIds(user) }, type: { $in: REFERRAL_EARNING_TYPES } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return round2(row?.total);
}

/**
 * @returns {{ balance, entries, netEarning, bonus, truncated }}
 *   balance     the one figure: + they can withdraw it, − they have to pay it
 *   entries     newest first, each with the balance after it
 *   netEarning  what all their jobs earned them — the same figure the Earnings screen shows
 *   bonus       every referral reward and joining bonus
 */
export async function walletBook(user, { limit = 100, position } = {}) {
  const ids = await personAccountIds(user);
  // Several records can make one row, so read more than will be shown.
  const cap = limit * 4;
  const [ledgerRows, referralRows, requestRows, pos, earned, bonus] = await Promise.all([
    LedgerEntry.find({ userId: user._id, status: { $ne: 'REVERSED' } }).sort({ createdAt: -1 }).limit(cap).lean(),
    ReferralEntry.find({ userId: { $in: ids } })
      .populate('counterpartyId', 'name').populate('taskId', 'code')
      .sort({ createdAt: -1 }).limit(cap).lean(),
    RedemptionRequest.find({ userId: { $in: ids } }).sort({ createdAt: -1 }).limit(cap).lean(),
    position || moneyPosition(user),
    helperEarnings(user._id),
    bonusTotal(user),
  ]);

  const taskIds = [...new Set(ledgerRows.filter((e) => e.taskId).map((e) => String(e.taskId)))];
  const tasks = new Map(
    (await Task.find({ _id: { $in: taskIds } }).select('code services pricing paymentMode').lean()).map((t) => [String(t._id), t]),
  );
  const requests = new Map(requestRows.map((r) => [String(r._id), r]));
  /** Rows a withdrawal request already stands for. */
  const heldBy = new Set(requestRows.flatMap((r) => [r.payoutEntryId, r.referralEntryId]).filter(Boolean).map(String));

  // Two rows of one payment can share a millisecond; their ids still say which was written first.
  const newest = (a, b) => new Date(b.at) - new Date(a.at) || (a.seq < b.seq ? 1 : -1);
  let entries = [
    ...jobRows(ledgerRows, tasks),
    ...moneyRows(ledgerRows, heldBy),
    ...bonusRows(referralRows, heldBy, requests),
    ...withdrawalRows(requestRows),
  ].map((e) => ({ ...e, seq: e.seq || e.id })).sort(newest);

  // Where a list was cut off, nothing older than its last row can be trusted to be complete.
  const cuts = [ledgerRows, referralRows, requestRows].filter((l) => l.length >= cap).map((l) => new Date(l[l.length - 1].createdAt));
  const oldest = cuts.length ? new Date(Math.max(...cuts)) : null;
  if (oldest) entries = entries.filter((e) => new Date(e.at) > oldest);
  const truncated = Boolean(oldest) || entries.length > limit;

  // Counted back from today's balance, so the top row always equals it.
  let running = pos.balance;
  const shown = entries.slice(0, limit).map(({ seq: _seq, ...e }) => {
    const row = { ...e, balance: running };
    running = round2(running - e.amount);
    return row;
  });

  return {
    balance: pos.balance,
    entries: shown,
    netEarning: earned.netEarning,
    bonus,
    truncated,
  };
}
