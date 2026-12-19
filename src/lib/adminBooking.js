import { HelperProfile, JobRequest, Task, TaskEvent, User } from '../models/index.js';
import { HELPER_APPROVAL, ROLES, TASK_STATUS } from '../config.js';
import { badRequest, conflict, notFound } from './http.js';
import { mustTransition } from './taskflow.js';
import { postEntry } from './ledger.js';
import { netWallet } from './money.js';
import { notify } from './notify.js';
import { startCodeFields } from './startCode.js';

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/**
 * The ledger rows a cash (or UPI-to-helper) payment writes. The helper keeps
 * their earning; everything they were handed beyond it is owed to Pro Helper
 * — or, when a discount or referral credit outweighs Pro Helper's share, Pro
 * Helper owes them the difference. Shared by the helper's "payment received" and an
 * admin marking a booking paid.
 */
export async function postCashPaymentLedger(settled) {
  const { total = 0, helperPayout = 0, referralCredit = 0, currency = 'INR' } = settled.pricing || {};
  const helperId = settled.helperId;
  await postEntry({
    userId: helperId, taskId: settled._id, type: 'JOB_EARNING', direction: 'CREDIT',
    amount: helperPayout, currency, note: `Earning for ${settled.code} (cash/UPI, paid direct)`,
    ref: `earning:${settled._id}`,
  });
  const net = round2((total || 0) - (referralCredit || 0) - (helperPayout || 0));
  if (net > 0) {
    await postEntry({
      userId: helperId, taskId: settled._id, type: 'PLATFORM_COMMISSION', direction: 'DEBIT',
      amount: net, currency, note: `Collected in cash for ${settled.code} — owed to the platform`,
      ref: `commission:${settled._id}`,
    });
  } else if (net < 0) {
    await postEntry({
      userId: helperId, taskId: settled._id, type: 'REFERRAL_CREDIT', direction: 'CREDIT',
      amount: -net, currency, note: `${referralCredit > 0 ? "Customer's referral credit" : "Customer's discount"} on ${settled.code} — paid to you by the platform`,
      ref: `referral-credit:${settled._id}`,
    });
  }
  await netWallet(helperId);
  return { net, owed: Math.max(0, net), helperPayout, total };
}

/** Statuses an admin can put a helper on: anything not yet started. */
const ASSIGNABLE = [TASK_STATUS.CREATED, TASK_STATUS.SEARCHING, TASK_STATUS.NO_HELPER_AVAILABLE, TASK_STATUS.ACCEPTED];

/**
 * An admin puts a helper on a booking: one nobody took, one still searching,
 * or one that already has someone (who is then taken off it and told).
 */
export async function assignHelper(taskId, helperId, { adminId, reason = '' }) {
  const task = await Task.findById(taskId).lean();
  if (!task) throw notFound('Booking not found.');
  if (!ASSIGNABLE.includes(task.status)) {
    throw conflict('A helper can only be assigned before the work starts.', 'NOT_ASSIGNABLE');
  }
  if (task.helperId && String(task.helperId) === String(helperId)) {
    throw conflict('This helper already has the booking.', 'SAME_HELPER');
  }

  const helper = await User.findOne({ _id: helperId, role: ROLES.HELPER }).select('name phone status').lean();
  if (!helper) throw notFound('Helper not found.');
  if (helper.status !== 'active') throw conflict('This helper is blocked.', 'HELPER_BLOCKED');
  const profile = await HelperProfile.findOne({ userId: helperId }).select('approvalStatus').lean();
  if (profile?.approvalStatus !== HELPER_APPROVAL.APPROVED) throw conflict('This helper is not approved yet.', 'HELPER_NOT_APPROVED');

  const now = new Date();
  const previous = task.helperId ? await User.findById(task.helperId).select('name').lean() : null;
  const note = reason || 'Assigned by an admin';

  // The status guard is in the query: if the booking moved on meanwhile, nothing changes.
  const updated = await Task.findOneAndUpdate(
    { _id: task._id, status: task.status, helperId: task.helperId ?? null },
    {
      $set: {
        status: TASK_STATUS.ACCEPTED,
        helperId,
        acceptedAt: now,
        nextDispatchAt: null,
        helperSnapshot: { name: helper.name || '', phone: helper.phone || '' },
        ...startCodeFields(),
      },
      $unset: { trip: '' },
      ...(previous
        ? { $push: { helperCancellations: { helperId: task.helperId, helperName: previous.name || '', by: 'admin', reason: note, previousStatus: task.status, at: now } } }
        : {}),
    },
    { new: true },
  );
  if (!updated) throw conflict('This booking has just changed — reload and try again.', 'INVALID_STATE');

  await TaskEvent.create({
    taskId: task._id, from: task.status, to: TASK_STATUS.ACCEPTED, actorType: 'admin', actorId: adminId,
    reason: previous ? `Moved from ${previous.name || 'the helper'} to ${helper.name} by an admin: ${note}` : `${helper.name} assigned by an admin${reason ? `: ${reason}` : ''}`,
    meta: { step: 'ADMIN_ASSIGNED', helperId: String(helperId), helperName: helper.name || '' },
  });

  // Nobody else is still being asked; the old helper's request is closed.
  await JobRequest.updateMany({ taskId: task._id, status: { $in: ['SENT', 'ACCEPTED'] } }, { $set: { status: 'CANCELLED', respondedAt: now } });

  const code = (await Task.findById(task._id).select('+startOtp.code').lean())?.startOtp?.code || '';
  const services = task.services.map((sv) => sv.name).join(', ');
  if (previous) {
    await notify(task.helperId, 'JOB_REASSIGNED', 'Job reassigned',
      `${task.code} has been given to another helper by Pro Helper. It is no longer on your list.`,
      { taskId: String(task._id), code: task.code });
  }
  await notify(helperId, 'JOB_ASSIGNED', 'New job assigned to you',
    `Pro Helper has assigned ${task.code} (${services}) to you. Open the app for the details.`,
    { taskId: String(task._id), code: task.code, serviceName: services, role: 'helper' });
  await notify(task.customerId, 'BOOKING_ACCEPTED', 'Helper assigned',
    `${helper.name || 'A helper'} will do your booking ${task.code}.${code ? ` Share start code ${code} when they arrive.` : ''}`,
    { taskId: String(task._id), code: task.code, startCode: code, helperName: helper.name || '', serviceName: services });

  return updated;
}

/**
 * Moves a booking on when the app was not used for a step: started,
 * completed, or paid. Each goes only forward, one legal step at a time.
 */
export async function adminSetStatus(taskId, target, { adminId, reason = '', paymentMode = 'CASH' }) {
  const task = await Task.findById(taskId).lean();
  if (!task) throw notFound('Booking not found.');
  const why = reason ? `Set by an admin: ${reason}` : 'Set by an admin';
  const by = { actorType: 'admin', actorId: adminId };
  const now = new Date();

  if (target === 'IN_PROGRESS') {
    if (task.status !== TASK_STATUS.ACCEPTED) throw conflict('Only a booking with a helper that has not started can be marked started.', 'INVALID_STATE');
    const t = await mustTransition(task._id, [TASK_STATUS.ACCEPTED], TASK_STATUS.IN_PROGRESS, {
      set: { startedAt: now }, unset: { 'startOtp.code': '' }, ...by, reason: why,
    });
    await notify(t.customerId, 'TASK_STARTED', 'Work started', `${t.code} has been marked as started.`, { taskId: String(t._id), code: t.code });
    return t;
  }

  if (target === 'COMPLETED') {
    if (![TASK_STATUS.IN_PROGRESS, TASK_STATUS.COMPLETION_PENDING].includes(task.status)) {
      throw conflict('Only a booking in progress can be marked completed. Mark it started first.', 'INVALID_STATE');
    }
    if (task.status === TASK_STATUS.IN_PROGRESS) {
      await mustTransition(task._id, [TASK_STATUS.IN_PROGRESS], TASK_STATUS.COMPLETION_PENDING, { ...by, reason: why });
    }
    const t = await mustTransition(task._id, [TASK_STATUS.COMPLETION_PENDING], TASK_STATUS.COMPLETED, {
      set: { completedAt: now }, unset: { 'completionOtp.code': '' }, ...by, reason: why,
    });
    if (t.helperId) await HelperProfile.updateOne({ userId: t.helperId }, { $inc: { completedJobs: 1 } });
    await notify(t.customerId, 'TASK_COMPLETED', 'Job completed', `${t.code} has been marked complete.`, { taskId: String(t._id), code: t.code });
    return t;
  }

  if (target === 'PAID') {
    if (task.status !== TASK_STATUS.COMPLETED) throw conflict('Only a completed booking can be marked paid. Mark it completed first.', 'INVALID_STATE');
    if (task.paymentStatus === 'PAID') throw conflict('This booking is already paid.', 'ALREADY_PAID');
    if (!task.helperId) throw conflict('This booking has no helper.', 'INVALID_STATE');
    const online = paymentMode === 'ONLINE';
    const settled = await mustTransition(task._id, [TASK_STATUS.COMPLETED], TASK_STATUS.SETTLED, {
      set: { settledAt: now, paymentStatus: 'PAID', paymentMode: online ? 'ONLINE' : 'CASH', paidAt: now, paidBy: adminId },
      ...by,
      reason: `${why} — ${online ? 'paid to Pro Helper' : 'paid to the helper in cash/UPI'}`,
    });
    if (online) {
      // Pro Helper has the money: the helper's earning is owed to them.
      const { helperPayout = 0, currency = 'INR' } = settled.pricing || {};
      await postEntry({
        userId: settled.helperId, taskId: settled._id, type: 'JOB_EARNING', direction: 'CREDIT',
        amount: helperPayout, currency, note: `Earning for ${settled.code} (paid to Pro Helper)`,
        ref: `earning:${settled._id}`, source: 'ADMIN',
      });
      await netWallet(settled.helperId);
    } else {
      await postCashPaymentLedger(settled);
    }
    await notify(settled.customerId, 'PAYMENT_CONFIRMED', 'Payment confirmed', `The payment for ${settled.code} has been recorded.`,
      { taskId: String(settled._id), code: settled.code });
    return settled;
  }

  throw badRequest('Choose started, completed or paid.', 'INVALID_STATUS');
}
