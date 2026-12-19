import { JobRequest, Notification, User } from '../models/index.js';
import { ROLES } from '../config.js';
import { JOB_TTL, sendDataPush } from './fcm.js';

/**
 * The notifications that also go to the phone as a push.
 *
 * A job request rings a helper. The two moments a customer is waiting on once
 * they have left the booking screen — a helper taking the job, or the search
 * ending without one — arrive as ordinary notifications. Everything else
 * stays in the in-app list.
 */
const PUSHED = new Set([
  'JOB_REQUEST', 'BOOKING_ACCEPTED', 'NO_HELPER_AVAILABLE', 'PAYMENT_RECEIVED', 'PAYMENT_CONFIRMED', 'REFERRAL_REWARD',
  // The completion code has to reach the customer while the helper is standing there (UC-C17),
  // and these are things someone has to act on now.
  'COMPLETION_OTP', 'TASK_OVERDUE', 'BOOKING_CANCELLED', 'HELPER_CANCELLED', 'RATE_HELPER', 'RATE_CUSTOMER', 'ACCOUNT_BLOCKED',
  // A helper's application: approved, turned down, or sent back to fix — they are waiting on it.
  'ACCOUNT_APPROVED', 'ACCOUNT_REJECTED', 'CORRECTION_REQUESTED',
  // Money someone is waiting to hear about.
  'WITHDRAWAL_PAID', 'WITHDRAWAL_REJECTED', 'DUES_PAYMENT_APPROVED', 'DUES_PAYMENT_REJECTED', 'ADJUSTMENT_POSTED', 'PAYOUT_SETTLED',
  // The customer watching for their helper.
  'HELPER_ON_THE_WAY', 'HELPER_ARRIVED', 'JOB_REASSIGNED', 'JOB_ASSIGNED',
  // A new service a helper can add to what they do.
  'NEW_SERVICE',
]);

const MINUTE = 60 * 1000;
/**
 * How long a push keeps trying a phone that is off or out of signal. A job
 * request is gone in a minute and a code soon after; everything else is still
 * news when the phone comes back, so it waits three days. (Every push used to
 * give up after the job alert's one minute.)
 */
const PUSH_TTL = {
  JOB_REQUEST: JOB_TTL,
  COMPLETION_OTP: 15 * MINUTE,
  HELPER_ON_THE_WAY: 60 * MINUTE,
  HELPER_ARRIVED: 30 * MINUTE,
};
const DEFAULT_TTL = 3 * 24 * 60 * MINUTE;

/** Only useful while the app is open as this very account: they come with a button that acts as it. */
const THIS_ROLE_ONLY = new Set(['JOB_REQUEST', 'NEW_SERVICE']);

/**
 * The phones to reach. A phone is registered to one account at a time, so
 * someone waiting for approval as a helper while using the app as a customer
 * has it under their customer account: look there before giving up on them.
 */
async function pushTokens(userIds, type) {
  const users = await User.find({ _id: { $in: userIds } }).select('fcmToken phone').lean();
  const tokens = users.map((u) => u.fcmToken).filter(Boolean);
  const missing = THIS_ROLE_ONLY.has(type) ? [] : users.filter((u) => !u.fcmToken && u.phone).map((u) => u.phone);
  if (!missing.length) return tokens;
  const others = await User.find({ phone: { $in: missing }, role: { $ne: ROLES.ADMIN }, fcmToken: { $ne: null } }).select('fcmToken').lean();
  return [...tokens, ...others.map((u) => u.fcmToken)];
}

async function pushTo(userIds, type, title, body, data) {
  if (!PUSHED.has(type)) return;
  const tokens = await pushTokens(userIds, type);
  // One batched call: sending in turn would delay the last phone by every send before it.
  await sendDataPush(tokens, { type, title, body, ...data }, { ttl: PUSH_TTL[type] ?? DEFAULT_TTL }).catch((err) =>
    console.error('[notify] push failed', err.message),
  );
}

/** Writes an in-app notification, and pushes it to the phone when it matters. */
export async function notify(userId, type, title, body = '', data = {}) {
  if (!userId) return null;
  try {
    const doc = await Notification.create({ userId, type, title, body, data });
    await pushTo([userId], type, title, body, data);
    return doc;
  } catch (err) {
    console.error('[notify] failed', type, err.message);
    return null;
  }
}

/**
 * The same, for many people at once.
 *
 * `store: false` pushes without adding to anyone's list — for reminders, which
 * ring the phone again but should not stack up as duplicates of an entry the
 * helper already has.
 */
export async function notifyMany(userIds, type, title, body = '', data = {}, { store = true } = {}) {
  const ids = userIds.filter(Boolean);
  if (!ids.length) return [];
  try {
    const result = store
      ? await Notification.insertMany(ids.map((userId) => ({ userId, type, title, body, data })), { ordered: false })
      : [];
    await pushTo(ids, type, title, body, data);
    return result;
  } catch (err) {
    console.error('[notify] bulk failed', type, err.message);
    return [];
  }
}

/**
 * Stop a job ringing on every phone it was sent to.
 *
 * The alert loops until answered, so "the job is gone" has to reach the phone
 * as well as the database — otherwise a helper's phone keeps ringing for a job
 * someone else has already taken, and Accept only tells them so after the fact.
 * It is a silent data push: the app cancels the notification and shows nothing.
 *
 * @param taskId the job
 * @param except a helper whose phone should be left alone (the one who won it)
 */
/** Stop these jobs ringing on one helper's phone — they took a job at the same time. */
export async function closeJobAlertsFor(helperId, taskIds) {
  try {
    if (!taskIds.length) return 0;
    const user = await User.findOne({ _id: helperId, fcmToken: { $ne: null } }).select('fcmToken').lean();
    if (!user) return 0;
    let sent = 0;
    for (const id of taskIds) sent += (await sendDataPush([user.fcmToken], { type: 'JOB_CLOSED', taskId: String(id) })) || 0;
    return sent;
  } catch (err) {
    console.error('[notify] closing job alerts failed', err.message);
    return 0;
  }
}

export async function closeJobAlerts(taskId, { except } = {}) {
  try {
    const alerted = await JobRequest.find({ taskId }).distinct('helperId');
    const ids = alerted.filter((id) => !except || String(id) !== String(except));
    if (!ids.length) return 0;

    const users = await User.find({ _id: { $in: ids }, fcmToken: { $ne: null } }).select('fcmToken').lean();
    return await sendDataPush(users.map((u) => u.fcmToken), { type: 'JOB_CLOSED', taskId: String(taskId) });
  } catch (err) {
    console.error('[notify] closing job alerts failed', err.message);
    return 0;
  }
}
