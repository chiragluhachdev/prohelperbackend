import crypto from 'node:crypto';
import { DuesPaymentRequest, LedgerEntry, RedemptionRequest, ReferralEntry } from '../models/index.js';
import { ROLES } from '../config.js';
import { badRequest, conflict } from './http.js';
import { newTxnId } from './ledger.js';
import { asId, DUES_MATCH, helperBalances, openPayoutEntries, rawDues, rawPayoutDue } from './wallet.js';
import { personAccountIds, referralBalance, settleDuesFromReferral } from './referral.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const EPS = 0.004;

/*
 * Money between a person and Pro Helper, one rule for every screen:
 *
 *   1. Settle first. A helper who is owed money (online jobs, admin credits)
 *      or has referral balance, and also owes Pro Helper, nets the two before
 *      anything else — payout due first, then referral balance.
 *   2. Then only one direction is left: they pay what is still owed (UPI), or
 *      withdraw what is still theirs (payout due + referral balance) to UPI.
 *
 * Customers and partners only ever have referral balance, so for them it is
 * just step 2: withdraw.
 */

/** Dues payments a helper has reported that an admin has not looked at yet. */
export async function pendingDuesPayments(helperId) {
  const rows = await DuesPaymentRequest.find({ helperId, status: { $in: ['PENDING', 'PROCESSING_LOCK'] } })
    .select('amount')
    .lean();
  return round2(rows.reduce((t, r) => t + r.amount, 0));
}

/** Withdrawals waiting for an admin, for every account this person holds. */
export async function pendingWithdrawals(user) {
  const ids = await personAccountIds(user);
  return RedemptionRequest.find({ userId: { $in: ids }, status: 'PROCESSING' }).lean();
}

/**
 * Where someone stands and what they can do next:
 *   next = SETTLE | PAY | WITHDRAW | WAIT | NONE
 */
export async function moneyPosition(user) {
  const referral = await referralBalance(user._id);
  const pendingWithdrawal = round2((await pendingWithdrawals(user)).reduce((t, r) => t + r.amount, 0));

  if (user.role !== ROLES.HELPER) {
    return {
      referralBalance: referral,
      payoutDue: 0,
      owed: 0,
      pendingPayment: 0,
      pendingWithdrawal,
      settle: null,
      payable: 0,
      withdrawable: referral,
      next: referral > 0 ? 'WITHDRAW' : 'NONE',
    };
  }

  const [{ payoutDue, owedToPlatform: owed }, pendingPayment] = await Promise.all([
    helperBalances(user._id),
    pendingDuesPayments(user._id),
  ]);
  // What they already said they paid is not settled again.
  const toSettle = Math.max(0, round2(owed - pendingPayment));
  const fromPayout = round2(Math.min(payoutDue, toSettle));
  const fromReferral = round2(Math.min(referral, toSettle - fromPayout));
  const total = round2(fromPayout + fromReferral);
  const settle = total > 0
    ? {
        fromPayout,
        fromReferral,
        total,
        owedAfter: round2(owed - total),
        payoutAfter: round2(payoutDue - fromPayout),
        referralAfter: round2(referral - fromReferral),
      }
    : null;
  // Nothing comes out while anything is owed — not even what is waiting on a check.
  const withdrawable = owed > 0 ? 0 : round2(payoutDue + referral);
  const payable = settle ? 0 : toSettle;

  let next = 'NONE';
  if (settle) next = 'SETTLE';
  else if (payable > 0) next = 'PAY';
  else if (owed > 0) next = 'WAIT';
  else if (withdrawable > 0) next = 'WITHDRAW';

  return { referralBalance: referral, payoutDue, owed, pendingPayment, pendingWithdrawal, settle, payable, withdrawable, next };
}

/**
 * Close every open row on a side that has come to exactly zero, so the open
 * rows stay few. Payout rows stay open while a withdrawal is waiting: if it is
 * turned down its hold is undone, and that only works while it is open.
 */
export async function closeIfSquare(userId) {
  const uid = asId(userId);
  if (Math.abs(await rawDues(uid)) < EPS) {
    await LedgerEntry.updateMany({ userId: uid, ...DUES_MATCH }, { $set: { settled: true, status: 'SETTLED' } });
  }
  const waiting = await RedemptionRequest.exists({ userId: uid, status: 'PROCESSING', payoutAmount: { $gt: 0 } });
  if (!waiting && Math.abs(await rawPayoutDue(uid)) < EPS) {
    const open = await openPayoutEntries(uid);
    if (open.length) {
      await LedgerEntry.updateMany({ _id: { $in: open.map((e) => e._id) } }, { $set: { settled: true, status: 'SETTLED' } });
    }
  }
}

/**
 * Helpers: net what Pro Helper owes them against what they owe Pro Helper —
 * payout due first, then referral balance. Each pair of rows is written,
 * checked, and undone together if two taps raced.
 */
export async function settleUp(helper) {
  if (helper.role !== ROLES.HELPER) throw badRequest('Only helpers have dues to settle.', 'NOT_A_HELPER');
  const before = await moneyPosition(helper);
  if (!before.settle) {
    throw conflict(
      before.owed <= 0 ? 'You do not owe Pro Helper anything right now.' : 'There is nothing to settle it with.',
      before.owed <= 0 ? 'NOTHING_OWED' : 'NOTHING_TO_SETTLE',
    );
  }

  let fromPayout = 0;
  if (before.settle.fromPayout > 0) {
    const amount = before.settle.fromPayout;
    const id = crypto.randomUUID();
    const dues = await LedgerEntry.create({
      userId: helper._id, type: 'DUES_PAYMENT', direction: 'CREDIT', amount,
      ref: `net:${id}:dues`, txnId: newTxnId(), source: 'SYSTEM',
      note: 'Settled against money Pro Helper owed you',
    });
    let payout;
    try {
      payout = await LedgerEntry.create({
        userId: helper._id, type: 'PAYOUT', direction: 'DEBIT', amount,
        ref: `net:${id}:payout`, txnId: newTxnId(), source: 'SYSTEM',
        note: 'Used to pay what you owed Pro Helper',
      });
    } catch (err) {
      await LedgerEntry.deleteOne({ _id: dues._id });
      throw err;
    }
    const [payoutAfter, duesAfter] = await Promise.all([rawPayoutDue(helper._id), rawDues(helper._id)]);
    if (payoutAfter < -EPS || duesAfter < -EPS) {
      await LedgerEntry.deleteMany({ _id: { $in: [dues._id, payout._id] } });
      throw conflict('Your balance changed — please try again.', 'BALANCE_CHANGED');
    }
    fromPayout = amount;
  }

  let fromReferral = 0;
  if (before.settle.fromReferral > 0) {
    const result = await settleDuesFromReferral(helper, { max: before.settle.fromReferral });
    fromReferral = result.settled;
  }

  await closeIfSquare(helper._id);
  const position = await moneyPosition(helper);
  return {
    settled: round2(fromPayout + fromReferral),
    fromPayout,
    fromReferral,
    position,
    // The fields the old "settle from referral" screen reads.
    referralBalance: position.referralBalance,
    owedToPlatform: position.owed,
  };
}

/** A UPI ID: name@bank, nothing else. */
export function cleanUpi(raw) {
  const upi = String(raw || '').trim().toLowerCase().replace(/\s/g, '');
  return /^[a-z0-9._-]{2,}@[a-z][a-z0-9.-]{1,}$/.test(upi) ? upi : '';
}

/**
 * Take money out to UPI: referral balance, and for a helper also what Pro
 * Helper owes them. It is held at once (so it cannot be spent twice) and an
 * admin sends it; if they turn it down, it comes back.
 */
export async function requestWithdrawal(user, { amount: rawAmount, upiId, paymentDetails }) {
  const amount = round2(Number(rawAmount));
  if (!(amount > 0)) throw badRequest('Enter the amount to withdraw.', 'INVALID_AMOUNT');
  const upi = upiId !== undefined ? cleanUpi(upiId) : '';
  const details = upi ? `UPI: ${upi}` : String(paymentDetails || '').trim().slice(0, 120);
  if (upiId !== undefined && !upi) throw badRequest('Enter a valid UPI ID, like name@okaxis.', 'INVALID_UPI');
  if (!details) throw badRequest('Enter the UPI ID to send it to.', 'INVALID_DETAILS');

  const position = await moneyPosition(user);
  if (position.owed > 0) {
    throw conflict(
      position.settle
        ? 'Settle what you owe Pro Helper first — then you can withdraw what is left.'
        : `You owe Pro Helper ₹${position.owed}. Pay it first, then you can withdraw.`,
      'SETTLE_FIRST',
    );
  }
  if (amount > position.withdrawable + EPS) {
    throw conflict(`You can withdraw up to ₹${position.withdrawable}.`, 'INSUFFICIENT_BALANCE');
  }

  const fromPayout = user.role === ROLES.HELPER ? round2(Math.min(amount, position.payoutDue)) : 0;
  const fromReferral = round2(amount - fromPayout);
  const id = crypto.randomUUID();
  const written = { ledger: null, referral: null };
  try {
    if (fromPayout > 0) {
      written.ledger = await LedgerEntry.create({
        userId: user._id, type: 'PAYOUT', direction: 'DEBIT', amount: fromPayout,
        ref: `withdraw:${id}:payout`, txnId: newTxnId(), source: 'SYSTEM',
        note: `Withdrawal requested to ${details}`,
      });
    }
    if (fromReferral > 0) {
      written.referral = await ReferralEntry.create({
        userId: user._id, type: 'PARTNER_REDEMPTION', amount: -fromReferral,
        ref: `withdraw:${id}`, txnId: newTxnId(), note: 'Withdrawal requested',
      });
    }
    const [payoutAfter, referralAfter] = await Promise.all([
      fromPayout > 0 ? rawPayoutDue(user._id) : 0,
      fromReferral > 0 ? referralBalance(user._id) : 0,
    ]);
    if (payoutAfter < -EPS || referralAfter < -EPS) throw conflict('Your balance changed — please try again.', 'BALANCE_CHANGED');

    const request = await RedemptionRequest.create({
      userId: user._id,
      role: user.role,
      amount,
      referralAmount: fromReferral,
      payoutAmount: fromPayout,
      paymentDetails: details,
      status: 'PROCESSING',
      referralEntryId: written.referral?._id,
      payoutEntryId: written.ledger?._id,
    });
    return { request: publicWithdrawal(request.toObject()), position: await moneyPosition(user) };
  } catch (err) {
    if (written.ledger) await LedgerEntry.deleteOne({ _id: written.ledger._id });
    if (written.referral) await ReferralEntry.deleteOne({ _id: written.referral._id });
    throw err;
  }
}

/**
 * An admin's answer to a withdrawal. Paid: the hold becomes money sent.
 * Rejected: both parts come back, with the admin's reason attached.
 */
export async function resolveWithdrawal(request, { status, reason = '' }) {
  if (status === 'PAID') {
    if (request.payoutEntryId) {
      await LedgerEntry.updateOne(
        { _id: request.payoutEntryId },
        { $set: { source: 'ADMIN', note: `Sent to ${request.paymentDetails}` } },
      );
    }
    await closeIfSquare(request.userId);
    return;
  }
  if (request.payoutEntryId) {
    await LedgerEntry.updateOne(
      { _id: request.payoutEntryId },
      { $set: { settled: true, status: 'REVERSED', note: `Withdrawal not sent${reason ? `: ${reason}` : ''}` } },
    );
  }
  // Older requests carry only `amount` and took it all from referral balance.
  const back = request.referralAmount != null ? request.referralAmount : request.payoutEntryId ? 0 : request.amount;
  if (back > 0) {
    try {
      await ReferralEntry.create({
        userId: request.userId,
        txnId: newTxnId(),
        type: 'PARTNER_REDEMPTION',
        amount: round2(back),
        ref: `refund_req:${request._id}`,
        note: reason ? `Withdrawal rejected: ${reason}` : 'Withdrawal rejected',
      });
    } catch (err) {
      if (err?.code !== 11000) throw err; // already returned
    }
  }
}

export function publicWithdrawal(r) {
  return {
    id: String(r._id),
    amount: round2(r.amount),
    referralAmount: r.referralAmount != null ? round2(r.referralAmount) : round2(r.amount),
    payoutAmount: round2(r.payoutAmount || 0),
    paymentDetails: r.paymentDetails || '',
    status: r.status,
    rejectionReason: r.rejectionReason || '',
    createdAt: r.createdAt,
    processedAt: r.processedAt || null,
  };
}
