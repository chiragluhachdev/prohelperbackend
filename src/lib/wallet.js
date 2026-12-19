import mongoose from 'mongoose';
import { LedgerEntry, RedemptionRequest, Task } from '../models/index.js';
import { TASK_STATUS } from '../config.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/**
 * What the platform owes a helper, as open ledger rows:
 *  - the earning on a job paid online (the platform took the money),
 *  - a customer's referral credit on a cash job (the helper was handed less),
 *  - money an admin added to their account (an ADJUSTMENT credit),
 * less PAYOUT rows — money already sent to them, or used to pay their dues.
 * A cash job's own earning is not one of them — the helper already has it —
 * and bookings closed before payment modes existed posted their earnings
 * unsettled, so "unsettled" alone would wrongly read as a payout due.
 */
export const PAYOUT_MATCH = {
  settled: false,
  $or: [
    { type: { $in: ['JOB_EARNING', 'REFERRAL_CREDIT', 'PAYOUT'] } },
    { type: 'ADJUSTMENT', direction: 'CREDIT' },
  ],
};
export const PAYOUT_STAGES = [
  { $lookup: { from: Task.collection.name, localField: 'taskId', foreignField: '_id', as: 'task' } },
  { $match: { $or: [{ type: { $ne: 'JOB_EARNING' } }, { 'task.paymentMode': 'ONLINE' }] } },
];
/** PAYOUT rows take money off what is due; everything else in PAYOUT_MATCH adds to it. */
export const SIGNED_PAYOUT = { $cond: [{ $eq: ['$type', 'PAYOUT'] }, { $multiply: ['$amount', -1] }, '$amount'] };

/**
 * What a helper owes the platform: the platform's share of cash they
 * collected, plus anything an admin deducted (an ADJUSTMENT debit), less
 * whatever has been paid toward it. All of them are closed together once the
 * rest is collected.
 */
export const DUES_MATCH = {
  settled: false,
  $or: [
    { type: { $in: ['PLATFORM_COMMISSION', 'DUES_PAYMENT'] } },
    { type: 'ADJUSTMENT', direction: 'DEBIT' },
  ],
};
export const SIGNED_DUES = { $cond: [{ $eq: ['$type', 'DUES_PAYMENT'] }, { $multiply: ['$amount', -1] }, '$amount'] };

/**
 * Admin adjustments that are part of what a helper earned. Money handed back
 * because they paid more than they owed (`…:extra`) was theirs all along.
 */
export const EARNED_ADJUSTMENT = { type: 'ADJUSTMENT', ref: { $not: /:extra$/ } };

export const asId = (id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));

/** A helper's open ledger rows for money the platform still has to pay them, each with its signed amount. */
export async function openPayoutEntries(userId) {
  return LedgerEntry.aggregate([
    { $match: { userId: asId(userId), ...PAYOUT_MATCH } },
    ...PAYOUT_STAGES,
    { $project: { _id: 1, amount: 1, type: 1, signed: SIGNED_PAYOUT } },
  ]);
}

/** The open payout rows added up, not clamped — a race check needs to see below zero. */
export async function rawPayoutDue(userId) {
  const rows = await openPayoutEntries(userId);
  return round2(rows.reduce((sum, e) => sum + e.signed, 0));
}

/** The open dues rows added up, not clamped. */
export async function rawDues(userId) {
  const [row] = await LedgerEntry.aggregate([
    { $match: { userId: asId(userId), ...DUES_MATCH } },
    { $group: { _id: null, total: { $sum: SIGNED_DUES } } },
  ]);
  return round2(row?.total);
}

/** What a helper owes the platform right now, net of anything paid toward it. */
export async function helperDues(userId) {
  return Math.max(0, await rawDues(userId));
}

/**
 * Where a helper stands with the platform right now.
 *  - payoutDue: what the platform still has to pay them
 *  - owedToPlatform: what they still have to pay the platform
 *  - balance: the two netted — negative means the helper owes
 */
export async function helperBalances(userId) {
  const [payout, owed] = await Promise.all([rawPayoutDue(userId), rawDues(userId)]);
  const payoutDue = Math.max(0, payout);
  const owedToPlatform = Math.max(0, owed);
  return { payoutDue, owedToPlatform, balance: round2(payoutDue - owedToPlatform) };
}

/** A DUES_PAYMENT row, sorted by where the money came from. Only PAID is new money; the others are netting. */
export function duesPaymentSource(e) {
  if (String(e.ref || '').startsWith('net:')) return 'PAYOUT';
  if (e.source === 'REFERRAL' || /referral/i.test(e.note || '')) return 'REFERRAL';
  return 'PAID';
}

/**
 * UC-C26 — the whole of a helper's money in one place, every figure read off
 * the ledger and the bills frozen on their bookings, never a running total
 * kept in a field.
 *
 *  gross        what their jobs were worth (the services, before charges)
 *  commission   the platform's share of that
 *  adjustments  anything an admin added or took off, signed (not refunds of an overpayment)
 *  paid         money already in their hands: cash jobs, and payouts sent
 *  payable      what the platform still owes them (admin credits included)
 *  outstanding  what they owe the platform (admin deductions included)
 */
export async function helperEarnings(userId) {
  const uid = asId(userId);
  const done = { $in: [TASK_STATUS.COMPLETED, TASK_STATUS.SETTLED] };

  const [jobs] = await Task.aggregate([
    { $match: { helperId: uid, status: done } },
    {
      $group: {
        _id: null,
        completedJobs: { $sum: 1 },
        gross: { $sum: '$pricing.servicesAmount' },
        commission: { $sum: '$pricing.helperCommission' },
        payout: { $sum: '$pricing.helperPayout' },
      },
    },
  ]);

  const [adjusted] = await LedgerEntry.aggregate([
    { $match: { userId: uid, ...EARNED_ADJUSTMENT } },
    {
      $group: {
        _id: null,
        total: { $sum: { $cond: [{ $eq: ['$direction', 'CREDIT'] }, '$amount', { $multiply: ['$amount', -1] }] } },
      },
    },
  ]);

  // Paid: a cash job (the customer handed it over), or money Pro Helper sent them.
  const [paid] = await LedgerEntry.aggregate([
    { $match: { userId: uid, type: { $in: ['JOB_EARNING', 'PAYOUT'] }, status: { $ne: 'REVERSED' } } },
    { $lookup: { from: Task.collection.name, localField: 'taskId', foreignField: '_id', as: 'task' } },
    { $addFields: { mode: { $first: '$task.paymentMode' } } },
    { $match: { $or: [{ type: 'PAYOUT', source: 'ADMIN' }, { type: 'JOB_EARNING', mode: 'CASH' }] } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);

  // Money that has moved between the helper and Pro Helper, either way.
  const moved = await LedgerEntry.find({
    userId: uid, type: { $in: ['DUES_PAYMENT', 'PAYOUT', 'ADJUSTMENT'] }, status: { $ne: 'REVERSED' },
  }).select('type source ref note amount').lean();
  // A withdrawal can be part earnings, part bonus; the bonus part is not on this ledger.
  const sent = await RedemptionRequest.find({ userId: uid, status: 'PAID' }).select('amount payoutAmount').lean();
  const bonusSent = sent.reduce((t, r) => t + r.amount - (r.payoutAmount || 0), 0);
  const add = (pick) => round2(moved.filter(pick).reduce((t, e) => t + e.amount, 0));

  const balances = await helperBalances(userId);
  const adjustments = round2(adjusted?.total);
  return {
    completedJobs: jobs?.completedJobs || 0,
    gross: round2(jobs?.gross),
    commission: round2(jobs?.commission),
    netEarning: round2((jobs?.payout || 0) + adjustments),
    adjustments,
    paid: round2(paid?.total),
    // Admin credits and deductions are already inside these.
    payable: balances.payoutDue,
    outstanding: balances.owedToPlatform,
    balance: balances.balance,
    withProHelper: {
      /** Paid to Pro Helper by UPI (or collected by the team), including anything above what they owed. */
      paidToProHelper: add((e) => (e.type === 'DUES_PAYMENT' && duesPaymentSource(e) === 'PAID') || (e.type === 'ADJUSTMENT' && /:extra$/.test(e.ref))),
      /** Sent to them by Pro Helper: payouts and withdrawals. */
      receivedFromProHelper: round2(add((e) => e.type === 'PAYOUT' && e.source === 'ADMIN') + bonusSent),
      /** Dues paid from their referral balance. */
      settledFromReferral: add((e) => e.type === 'DUES_PAYMENT' && duesPaymentSource(e) === 'REFERRAL'),
      /** Dues cleared against money Pro Helper owed them. */
      settledAgainstPayout: add((e) => e.type === 'DUES_PAYMENT' && duesPaymentSource(e) === 'PAYOUT'),
    },
  };
}

/**
 * The lines a paid booking puts on the helper's wallet statement, from the
 * bill frozen on the booking:
 *  - online: the job value comes in, the helper's commission goes out
 *  - cash:   what the customer handed over comes in; then everything that is
 *            the platform's goes out — commission, platform fee, surcharge,
 *            GST — and anything the platform gave the customer (a discount,
 *            their referral balance) comes back in, since the helper was
 *            handed that much less.
 * Either way the lines add up to the helper's payout.
 */
export function walletLines(task) {
  const p = task.pricing || {};
  const commission = { kind: 'COMMISSION', percent: p.helperCommissionPercent || 0, amount: -round2(p.helperCommission) };
  if (task.paymentMode === 'ONLINE') {
    return [{ kind: 'PAID_ONLINE', amount: round2(p.servicesAmount) }, commission];
  }
  const credit = round2(p.referralCredit);
  const lines = [{ kind: 'PAID_CASH', amount: round2((p.total || 0) - credit) }, commission];
  if (p.platformFee > 0) lines.push({ kind: 'PLATFORM_FEE', percent: p.platformFeePercent || 0, amount: -round2(p.platformFee) });
  if (p.surcharge > 0) lines.push({ kind: 'SURCHARGE', label: p.surchargeLabel || '', amount: -round2(p.surcharge) });
  if (p.gst > 0) lines.push({ kind: 'GST', percent: p.gstPercent || 0, amount: -round2(p.gst) });
  // The automatic discount and a promo code are both the platform's gift to the customer.
  const discount = round2((p.discount || 0) + (p.promoDiscount || 0));
  if (discount > 0) lines.push({ kind: 'DISCOUNT', amount: discount });
  if (credit > 0) lines.push({ kind: 'REFERRAL_CREDIT', amount: credit });
  return lines;
}

const PAID = {
  status: { $in: [TASK_STATUS.COMPLETED, TASK_STATUS.SETTLED] },
  paymentStatus: 'PAID',
};

/** A helper's wallet statement: newest bookings first, one group per booking. */
export async function walletStatement(userId, { limit = 100 } = {}) {
  const helperId = asId(userId);
  const filter = { helperId, ...PAID };

  const [tasks, count, balances] = await Promise.all([
    Task.find(filter)
      .select('code services pricing paymentMode paidAt completedAt')
      .sort({ paidAt: -1, completedAt: -1 })
      .limit(limit)
      .lean(),
    Task.countDocuments(filter),
    helperBalances(helperId),
  ]);

  // The bottom line covers every paid booking, not just the ones listed. Each
  // booking's lines add up to its payout, so the net is simply the payouts.
  const [all] = await Task.aggregate([
    { $match: filter },
    { $group: { _id: null, net: { $sum: '$pricing.helperPayout' } } },
  ]);

  // What has been paid toward the dues so far (from referral balance, or
  // collected by an admin), so "owed" can be traced back to the jobs.
  const payments = await LedgerEntry.find({ userId: helperId, type: 'DUES_PAYMENT' })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  // Open dues, split into what the jobs added, what an admin deducted, and what has been paid off.
  const open = await LedgerEntry.aggregate([
    { $match: { userId: helperId, ...DUES_MATCH } },
    { $group: { _id: '$type', total: { $sum: '$amount' } } },
  ]);
  const openOf = (type) => round2(open.find((r) => r._id === type)?.total);

  // Everything that is not a booking: admin credits and deductions, payments
  // to Pro Helper, payouts and withdrawals, and settlements between the two.
  const activity = await LedgerEntry.find({
    userId: helperId, type: { $in: ['ADJUSTMENT', 'DUES_PAYMENT', 'PAYOUT'] },
  })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  return {
    ...balances,
    netEarning: round2(all?.net),
    bookings: count,
    truncated: count > tasks.length,
    groups: tasks.map((t) => {
      const p = t.pricing || {};
      const online = t.paymentMode === 'ONLINE';
      const payout = round2(p.helperPayout);
      // Cash job: the helper is holding what the customer paid; the part that
      // is not theirs is what they owe. If Pro Helper gave the customer more
      // than its own share (a large referral credit), Pro Helper owes the rest.
      const collected = online ? 0 : round2((p.total || 0) - (p.referralCredit || 0));
      const diff = online ? -payout : round2(collected - payout);
      return {
        taskId: String(t._id),
        code: t.code,
        at: t.paidAt || t.completedAt,
        method: online ? 'ONLINE' : 'CASH',
        services: (t.services || []).map((s) => ({ code: s.code, name: s.name })),
        lines: walletLines(t),
        /** What this job earned the helper, after every deduction. */
        net: payout,
        /** Cash the helper collected for this job. */
        collected,
        /** What the helper owes Pro Helper for this job (cash jobs). */
        owed: Math.max(0, diff),
        /** What Pro Helper owes the helper for this job. */
        dueToYou: Math.max(0, round2(-diff)),
      };
    }),
    /** How the dues were worked out: owed on all cash jobs, less what has been paid. */
    duesWorking: {
      owedOnJobs: openOf('PLATFORM_COMMISSION'),
      /** Deductions an admin made, still unpaid. */
      deducted: openOf('ADJUSTMENT'),
      paid: openOf('DUES_PAYMENT'),
    },
    payments: payments.map((e) => ({
      id: String(e._id),
      at: e.createdAt,
      amount: round2(e.amount),
      // Older app builds know REFERRAL and OTHER only.
      source: duesPaymentSource(e) === 'REFERRAL' ? 'REFERRAL' : 'OTHER',
      from: duesPaymentSource(e),
      settled: !!e.settled,
    })),
    /**
     * Money that moved outside bookings, signed from the helper's side of
     * where they stand: + Pro Helper owes them more (or they owe less),
     * − the other way.
     */
    activity: activity.map((e) => {
      let kind;
      let amount;
      if (e.type === 'ADJUSTMENT') {
        kind = e.direction === 'CREDIT' ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT';
        amount = e.direction === 'CREDIT' ? e.amount : -e.amount;
      } else if (e.type === 'DUES_PAYMENT') {
        kind = { PAYOUT: 'SETTLED_FROM_PAYOUT', REFERRAL: 'SETTLED_FROM_REFERRAL', PAID: 'PAID_TO_PROHELPER' }[duesPaymentSource(e)];
        amount = e.amount;
      } else {
        kind = String(e.ref || '').startsWith('net:') ? 'PAYOUT_USED_FOR_DUES' : e.source === 'ADMIN' ? 'PAID_TO_YOU' : 'WITHDRAWAL_PENDING';
        amount = -e.amount;
      }
      return {
        id: String(e._id),
        at: e.createdAt,
        kind,
        amount: round2(amount),
        note: e.note || '',
        reversed: e.status === 'REVERSED',
      };
    }),
  };
}
