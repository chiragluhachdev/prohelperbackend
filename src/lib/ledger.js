import crypto from 'node:crypto';
import { LedgerEntry } from '../models/index.js';
import { istDayStart, istWeekStart } from './time.js';
import { EARNED_ADJUSTMENT } from './wallet.js';

/** The id a transaction is known by outside the database (UC-C35). */
export const newTxnId = () => `TXN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

/**
 * Appends a ledger row. `ref` is unique, so calling this twice for the same
 * event is a no-op rather than double-paying anyone (UC-C50).
 * @returns the entry, or null if it already existed.
 */
export async function postEntry({
  userId, taskId, type, direction, amount, note, ref,
  currency = 'INR', source = 'TASK', settled = false,
}) {
  try {
    return await LedgerEntry.create({
      userId, taskId, type, direction, amount, note, ref, currency, source,
      txnId: newTxnId(),
      settled,
      status: settled ? 'SETTLED' : 'PENDING',
    });
  } catch (err) {
    if (err?.code === 11000) return null; // already posted
    throw err;
  }
}

/** One wallet row as the apps and the admin panel read it (UC-C35). */
export function publicEntry(e) {
  return {
    id: String(e._id),
    txnId: e.txnId || String(e._id),
    type: e.type,
    direction: e.direction,
    amount: Math.round((e.amount || 0) * 100) / 100,
    currency: e.currency || 'INR',
    source: e.source || 'TASK',
    status: e.status || (e.settled ? 'SETTLED' : 'PENDING'),
    note: e.note || '',
    taskId: e.taskId ? String(e.taskId._id || e.taskId) : null,
    taskCode: e.taskId?.code || '',
    at: e.createdAt,
  };
}

/** Rolls the helper's rows up into the numbers the Earnings screen shows. */
export async function earningsSummary(userId) {
  // Earnings are jobs and admin adjustments. A PAYOUT is money moving, not
  // earning: it counts as paid out only once Pro Helper has really sent it.
  const [agg] = await LedgerEntry.aggregate([
    { $match: { userId, $or: [{ type: { $in: ['JOB_EARNING', 'PAYOUT'] } }, EARNED_ADJUSTMENT], status: { $ne: 'REVERSED' } } },
    {
      $group: {
        _id: null,
        credits: { $sum: { $cond: [{ $and: [{ $ne: ['$type', 'PAYOUT'] }, { $eq: ['$direction', 'CREDIT'] }] }, '$amount', 0] } },
        debits: { $sum: { $cond: [{ $and: [{ $ne: ['$type', 'PAYOUT'] }, { $eq: ['$direction', 'DEBIT'] }] }, '$amount', 0] } },
        paid: { $sum: { $cond: [{ $and: [{ $eq: ['$type', 'PAYOUT'] }, { $eq: ['$source', 'ADMIN'] }] }, '$amount', 0] } },
      },
    },
  ]);

  // Monday and midnight in India time — the server's own clock is UTC.
  const startOfWeek = istWeekStart();
  const startOfDay = istDayStart();

  const [week] = await LedgerEntry.aggregate([
    { $match: { userId, type: 'JOB_EARNING', direction: 'CREDIT', createdAt: { $gte: startOfWeek } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  const [today] = await LedgerEntry.aggregate([
    { $match: { userId, type: 'JOB_EARNING', direction: 'CREDIT', createdAt: { $gte: startOfDay } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);

  const credits = agg?.credits || 0;
  const debits = agg?.debits || 0;
  return {
    totalEarnings: Math.round((credits - debits) * 100) / 100,
    thisWeek: Math.round((week?.total || 0) * 100) / 100,
    today: Math.round((today?.total || 0) * 100) / 100,
    paidOut: Math.round((agg?.paid || 0) * 100) / 100,
  };
}
