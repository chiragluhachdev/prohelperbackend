import { AuditLog, HelperDocument } from '../models/index.js';
import { HELPER_APPROVAL } from '../config.js';

/*
 * What an admin asked a helper to fix, and what the helper changed.
 *
 * The moment a correction is asked for (or an application turned down), a
 * copy of the application is kept. Comparing it with the application as it is
 * now — or as it was when they sent it back — says exactly what changed, so
 * the admin does not have to remember what it looked like before.
 */

const DOC_LABELS = {
  aadhaar_front: 'Aadhaar front', aadhaar_back: 'Aadhaar back', police_clearance: 'Police clearance',
  address_proof: 'Address proof', photo: 'Photo', other: 'Other document',
};

const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const list = (a) => [...(a || [])].sort().join(', ');

function snapshot(user, profile, documents) {
  const pay = profile.paymentDetails || {};
  return {
    name: user.name || '',
    photo: user.photoUrl || '',
    gender: profile.gender || '',
    dob: day(profile.dob),
    bio: profile.bio || '',
    aadhaarName: profile.aadhaarName || '',
    aadhaarLast4: profile.aadhaarLast4 || '',
    aadhaarCheckedAt: profile.kycVerifiedAt ? new Date(profile.kycVerifiedAt).toISOString() : '',
    services: list(profile.services),
    societies: list(profile.societies),
    upi: pay.upiId || '',
    bank: [pay.accountNo ? `••••${String(pay.accountNo).slice(-4)}` : '', pay.ifsc || ''].filter(Boolean).join(' '),
    documents: Object.fromEntries(documents.map((d) => [d.type, String(d._id)])),
  };
}

const TEXT_FIELDS = [
  ['name', 'Name'], ['gender', 'Gender'], ['dob', 'Date of birth'], ['bio', 'About'],
  ['aadhaarName', 'Name on Aadhaar'], ['services', 'Services'], ['societies', 'Societies'],
  ['upi', 'UPI ID'], ['bank', 'Bank account'],
];

/** What is different, in words an admin can act on: [{ label, from, to }]. */
function compare(before, after) {
  const changes = [];
  for (const [key, label] of TEXT_FIELDS) {
    if ((before[key] || '') !== (after[key] || '')) changes.push({ label, from: before[key] || '—', to: after[key] || '—' });
  }
  if (before.photo !== after.photo) changes.push({ label: 'Profile photo', from: '', to: after.photo ? 'New photo uploaded' : 'Removed' });
  if (before.aadhaarLast4 !== after.aadhaarLast4) {
    changes.push({ label: 'Aadhaar number', from: before.aadhaarLast4 ? `XXXX ${before.aadhaarLast4}` : '—', to: after.aadhaarLast4 ? `XXXX ${after.aadhaarLast4}` : '—' });
  } else if (before.aadhaarCheckedAt !== after.aadhaarCheckedAt) {
    changes.push({ label: 'Aadhaar check', from: '', to: 'Verified again' });
  }
  for (const type of new Set([...Object.keys(before.documents || {}), ...Object.keys(after.documents || {})])) {
    const was = before.documents?.[type];
    const now = after.documents?.[type];
    if (was === now) continue;
    changes.push({ label: DOC_LABELS[type] || type, from: '', to: !now ? 'Removed' : was ? 'New file uploaded' : 'Added' });
  }
  return changes;
}

const currentSnapshot = async (user, profile) =>
  snapshot(user, profile, await HelperDocument.find({ helperId: user._id }).select('type').lean());

/** Nothing more will change under these: keep what was different, and stop comparing. */
async function freeze(profile, user, which) {
  const rows = profile.corrections.filter((c) => !c.closedAt && which(c));
  if (!rows.length) return;
  const now = await currentSnapshot(user, profile);
  for (const c of rows) {
    c.changes = compare(c.before || {}, now);
    c.closedAt = new Date();
  }
}

/** Note down what was asked, with the application as it stands. The caller saves the profile. */
export async function openCorrection(profile, user, { kind = 'CORRECTION', reason, admin }) {
  // An earlier round they already answered ends here; one they have not stays open beside this.
  await freeze(profile, user, (c) => c.resubmittedAt);
  profile.corrections.push({
    kind, reason, askedAt: new Date(), askedBy: admin?._id, askedByName: admin?.name || '',
    before: await currentSnapshot(user, profile),
  });
}

/** The helper has sent the application back, answering everything open (true if anything was). The caller saves the profile. */
export function answerCorrections(profile) {
  const open = profile.corrections.filter((c) => !c.closedAt && !c.resubmittedAt);
  for (const c of open) c.resubmittedAt = new Date();
  return open.length > 0;
}

/** Approved: whatever was asked is over. The caller saves the profile. */
export const finishCorrections = (profile, user) => freeze(profile, user, () => true);

/** WAITING for the helper, RESUBMITTED, or CLOSED (approved without it being sent back). */
const stateOf = (c) => (c.resubmittedAt ? 'RESUBMITTED' : c.closedAt ? 'CLOSED' : 'WAITING');

/** For the helpers list: is this application waiting on a fix, or back from one? */
export function correctionState(profile) {
  const last = profile.corrections?.at(-1);
  if (!last || profile.approvalStatus === HELPER_APPROVAL.APPROVED) return null;
  return stateOf(last);
}

/**
 * Every correction asked of this helper, newest first. Until they are
 * approved, `changes` is compared with the application as it is now, so it
 * also shows what they have done so far before sending it back. Ones from
 * before this was recorded come from the audit log: what was asked and when,
 * but not what changed (`changes: null`).
 */
export async function correctionHistory(user, profile) {
  const kept = profile?.corrections || [];
  const now = kept.some((c) => !c.closedAt) ? await currentSnapshot(user, profile) : null;
  const rows = kept.map((c) => ({
    kind: c.kind, reason: c.reason, askedAt: c.askedAt, askedByName: c.askedByName,
    resubmittedAt: c.resubmittedAt || null,
    state: stateOf(c),
    changes: c.closedAt ? c.changes : compare(c.before || {}, now),
  }));

  const logged = await AuditLog.find({
    entityId: String(user._id), action: { $in: ['HELPER_CORRECTION_REQUESTED', 'HELPER_REJECTED'] },
    ...(kept.length ? { createdAt: { $lt: new Date(new Date(kept[0].askedAt).getTime() - 5000) } } : {}),
  }).populate('adminId', 'name').sort({ createdAt: 1 }).lean();
  const older = logged.map((l) => {
    const sentBack = profile?.submittedAt && profile.submittedAt > l.createdAt ? profile.submittedAt : null;
    return {
      kind: l.action === 'HELPER_REJECTED' ? 'REJECTED' : 'CORRECTION',
      reason: l.reason || '', askedAt: l.createdAt, askedByName: l.adminId?.name || '', resubmittedAt: sentBack, changes: null,
      state: stateOf({ resubmittedAt: sentBack, closedAt: profile?.approvalStatus === HELPER_APPROVAL.APPROVED }),
    };
  });
  return [...older, ...rows].reverse();
}
