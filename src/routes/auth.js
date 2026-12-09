import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { User, HelperProfile, Address, HelperDocument, Otp } from '../models/index.js';
import { JWT_SECRET, ROLES, HELPER_APPROVAL } from '../config.js';
import { issueOtp, verifyOtp } from '../lib/otp.js';
import { signToken, verifyPassword, authenticate } from '../lib/auth.js';
import { wrap, badRequest, conflict, unauthorized, forbidden, accountBlocked } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { COMPLETE, discardDraftAccount } from '../lib/signup.js';
import { ensureReferralCode } from '../lib/referral.js';

const router = Router();

const PHONE_RE = /^[6-9]\d{9}$/;
const normalisePhone = (raw) => String(raw || '').replace(/[^\d]/g, '').slice(-10);

/** POST /api/auth/otp/request — step 1 of every customer/helper sign-in. */
router.post(
  '/otp/request',
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');

    const blocked = await User.findOne({ phone, status: 'blocked' }).lean();
    if (blocked) throw accountBlocked(blocked.blockReason || 'This number has been blocked. Please contact support.');

    const result = await issueOtp(phone);
    res.json({ phone, ...result });
  }),
);

/**
 * POST /api/auth/otp/verify — step 2. Does not sign you in on its own: it
 * returns a short-lived ticket plus the roles this number already holds, so the
 * app can show "I'm a Customer / I'm a Helper" and then exchange it.
 */
router.post(
  '/otp/verify',
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    const { code } = req.body;
    if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');
    if (!code) throw badRequest('Enter the OTP.', 'OTP_REQUIRED');

    await verifyOtp(phone, code);

    // A sign-up someone abandoned half-way is not an account yet: it is not
    // offered here, and picking that role again simply carries on with it.
    const accounts = await User.find({ phone, role: { $in: [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER] }, ...COMPLETE })
      .select('role name status')
      .lean();

    const verificationToken = jwt.sign({ phone, purpose: 'role-select' }, JWT_SECRET, { expiresIn: '10m' });
    res.json({
      verified: true,
      phone,
      verificationToken,
      accounts: accounts.map((a) => ({ role: a.role, name: a.name, status: a.status })),
      // Becoming a referral partner is a first-sign-up choice only (see /session).
      canBePartner: accounts.length === 0 || accounts.some((a) => a.role === ROLES.PARTNER),
    });
  }),
);

/** POST /api/auth/session — exchange the ticket for a real session in one role. */
router.post(
  '/session',
  wrap(async (req, res) => {
    const { verificationToken, role } = req.body;
    if (![ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER].includes(role)) {
      throw badRequest('Choose a valid role.', 'INVALID_ROLE');
    }

    let payload;
    try {
      payload = jwt.verify(verificationToken, JWT_SECRET);
    } catch {
      throw unauthorized('Verification expired. Please request a new OTP.');
    }
    if (payload.purpose !== 'role-select') throw unauthorized('Invalid verification token.');

    const phone = payload.phone;
    let user = await User.findOne({ phone, role });
    let isNew = false;

    if (!user) {
      /*
       * A referral partner is someone new to Pro Helper — a guard, a society
       * representative. A number that already books or works here keeps the
       * code it has, so it cannot also open a partner account and get a
       * second one. (A partner may later start booking or working; the code
       * and its money follow them — see lib/referral.js.)
       */
      if (role === ROLES.PARTNER && (await User.exists({ phone, role: { $in: [ROLES.CUSTOMER, ROLES.HELPER] }, ...COMPLETE }))) {
        throw conflict(
          'This number already has a Pro Helper account, so it cannot also be a referral partner. Your referral code is on the Refer & Earn screen.',
          'PARTNER_NOT_ALLOWED',
        );
      }
      // A draft until the role's details are filled in (see lib/signup.js).
      user = await User.create({ phone, role, name: '', signupComplete: false });
      isNew = true;
      if (role === ROLES.HELPER) {
        await HelperProfile.create({ userId: user._id, approvalStatus: HELPER_APPROVAL.DRAFT });
      }
    }

    if (user.status === 'blocked') {
      throw accountBlocked(user.blockReason);
    }

    user.lastLoginAt = new Date();
    await user.save();

    res.json({ token: signToken(user), isNew, user: publicUser(user) });
  }),
);

/**
 * POST /api/auth/signup/cancel — the person backed out of sign-up (or the app
 * was closed before they finished). Their draft account and anything it
 * collected is removed, so it never shows up anywhere. A finished account is
 * refused: leaving one is "sign out", not this.
 */
router.post(
  '/signup/cancel',
  authenticate,
  wrap(async (req, res) => {
    if (req.user.signupComplete !== false) {
      throw conflict('This account is already set up — sign out instead.', 'SIGNUP_COMPLETE');
    }
    const me = req.user;
    await discardDraftAccount(me._id);
    /* Someone who switched roles and then backed out goes back to the
       account they came from, still signed in — the one they ask for if it
       is theirs, else any finished one on the number. */
    let fallback = null;
    const back = PERSON_ROLES.includes(req.body?.returnTo) ? req.body.returnTo : null;
    const others = await User.find({ phone: me.phone, role: { $in: PERSON_ROLES }, status: 'active', ...COMPLETE })
      .select('role').lean();
    const pick = others.find((a) => a.role === back) || others[0];
    if (me.phone && pick) fallback = await sessionForRole(me, pick.role, { create: false });
    res.json({ ok: true, fallback });
  }),
);

/** POST /api/auth/admin/login — the web dashboard only. Never OTP. */
router.post(
  '/admin/login',
  wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) throw badRequest('Enter your email and password.', 'MISSING_CREDENTIALS');

    const user = await User.findOne({ email, role: ROLES.ADMIN }).select('+passwordHash');
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw unauthorized('Incorrect email or password.');
    }
    if (user.status === 'blocked') throw forbidden('This admin account is disabled.');

    user.lastLoginAt = new Date();
    await user.save();
    res.json({ token: signToken(user), user: publicUser(user) });
  }),
);

/** GET /api/auth/me — whatever the app needs to decide which screen to show. */
router.get(
  '/me',
  authenticate,
  wrap(async (req, res) => {
    const user = req.user;
    const body = { user: publicUser(user) };

    if (user.role === ROLES.CUSTOMER) {
      const addresses = await Address.find({ userId: user._id, active: true }).sort({ isDefault: -1 }).lean();
      body.addresses = addresses;
      body.profileComplete = Boolean(user.name && addresses.length);
    }

    if (user.role === ROLES.HELPER) {
      const profile = await HelperProfile.findOne({ userId: user._id });
      const docCount = await HelperDocument.countDocuments({ helperId: user._id });
      body.profile = profile ? profile.toObject() : null;
      body.checklist = profile ? profile.checklist(docCount) : null;
      body.documentCount = docCount;
    }

    body.accounts = await switchableAccounts(user);
    res.json(body);
  }),
);

/* -------------------------------------------------------------- switch role */

const PERSON_ROLES = [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER];

/**
 * Every role this person (this phone number) has or may open, for the
 * "Switch to…" menu. A referral partner may start booking or working; a
 * customer or helper may only go back to a partner account they already
 * have (opening one would hand the same person a second way to earn).
 */
async function switchableAccounts(user) {
  if (!user.phone || !PERSON_ROLES.includes(user.role)) return [];
  const held = await User.find({ phone: user.phone, role: { $in: PERSON_ROLES } })
    .select('role name status signupComplete')
    .lean();
  const byRole = new Map(held.map((a) => [a.role, a]));
  return PERSON_ROLES.map((role) => {
    const a = byRole.get(role);
    const complete = !!a && a.signupComplete !== false;
    return {
      role,
      current: role === user.role,
      exists: complete,
      // Started but not finished — switching carries on with it.
      draft: !!a && !complete,
      blocked: a?.status === 'blocked',
      canOpen: !a && role !== ROLES.PARTNER,
    };
  });
}

/** Signs this person in as their account in `role`, creating it if allowed. */
async function sessionForRole(current, role, { create = true } = {}) {
  let target = await User.findOne({ phone: current.phone, role });
  let isNew = false;
  if (!target) {
    if (!create) return null;
    if (role === ROLES.PARTNER) {
      throw conflict('Only someone who joined as a referral partner can switch to the partner view.', 'PARTNER_NOT_ALLOWED');
    }
    // Same person: start the new role with the name they already gave us.
    target = await User.create({
      phone: current.phone, role, name: current.name || '', photoUrl: current.photoUrl || undefined,
      signupComplete: false,
    });
    isNew = true;
    if (role === ROLES.HELPER) await HelperProfile.create({ userId: target._id, approvalStatus: HELPER_APPROVAL.DRAFT });
  }
  if (target.status === 'blocked') throw accountBlocked(target.blockReason);
  // One person, one code: a code is only ever stored on one of their
  // accounts, and every other role reads it from there (lib/referral.js).
  await ensureReferralCode(target);
  target.lastLoginAt = new Date();
  await target.save();
  return { token: signToken(target), isNew, user: publicUser(target) };
}

/**
 * POST /api/auth/switch-role { role } — move between this person's roles
 * without another OTP: partner ↔ customer ↔ helper. Their referral code,
 * balance and history are the person's, so they come along unchanged.
 */
router.post(
  '/switch-role',
  authenticate,
  wrap(async (req, res) => {
    const role = req.body.role;
    if (!PERSON_ROLES.includes(role)) throw badRequest('Choose a valid role.', 'INVALID_ROLE');
    if (!PERSON_ROLES.includes(req.user.role)) throw forbidden('This account cannot switch roles.');
    if (role === req.user.role) throw badRequest('You are already using this account.', 'SAME_ROLE');
    if (req.user.signupComplete === false) {
      throw conflict('Finish setting up this account first, or go back.', 'SIGNUP_INCOMPLETE');
    }
    res.json(await sessionForRole(req.user, role));
  }),
);

/* ------------------------------------------------------------ change number */

/*
 * The code is tied to the account asking for the change, not just to the new
 * number. Otherwise a code sent for one person's change could be used to
 * complete someone else's, by anyone who could see that phone.
 */
const phoneChangePurpose = (user) => `phone_change:${user._id}`;

/** Checks shared by both steps: shape, not a no-op, not someone else's. */
async function assertPhoneAvailable(user, phone) {
  if (!PHONE_RE.test(phone)) throw badRequest('Enter a valid 10-digit mobile number.', 'INVALID_PHONE');
  if (phone === user.phone) throw badRequest('That is already your number.', 'SAME_PHONE');

  /* A person moves to a new number with all their roles (they share one
     referral code and balance through the number), so the new number must
     not belong to anyone else in any role. */
  const roles = [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER].includes(user.role)
    ? [ROLES.CUSTOMER, ROLES.HELPER, ROLES.PARTNER]
    : [user.role];
  const taken = await User.exists({ phone, role: { $in: roles }, _id: { $ne: user._id } });
  if (taken) throw conflict('Another account already uses this number.', 'PHONE_TAKEN');
}

/** POST /api/auth/phone/request — send a code to the number the user wants. */
router.post(
  '/phone/request',
  authenticate,
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    await assertPhoneAvailable(req.user, phone);
    const result = await issueOtp(phone, { role: req.user.role, purpose: phoneChangePurpose(req.user) });
    res.json({ ...result, phone });
  }),
);

/** POST /api/auth/phone/verify — the code checks out; the number becomes theirs. */
router.post(
  '/phone/verify',
  authenticate,
  wrap(async (req, res) => {
    const phone = normalisePhone(req.body.phone);
    // Checked again: the number may have been taken between the two steps.
    await assertPhoneAvailable(req.user, phone);

    /*
     * There must be a live request from THIS account for THIS number. Dummy
     * auth accepts any six digits, so without this a single call could move
     * any account onto any free number — the relaxed code check is meant to
     * skip the SMS, not the step that proves the change was asked for.
     */
    const purpose = phoneChangePurpose(req.user);
    const pending = await Otp.exists({ phone, purpose, consumedAt: null, expiresAt: { $gt: new Date() } });
    if (!pending) throw badRequest('Please request a new OTP.', 'OTP_NOT_FOUND');

    await verifyOtp(phone, req.body.code, purpose);

    const previous = req.user.phone;
    req.user.phone = phone;
    req.user.previousPhones = [
      ...(req.user.previousPhones || []),
      { phone: previous, changedAt: new Date() },
    ].slice(-10);

    try {
      await req.user.save();
    } catch (err) {
      // The unique index is the final word if two changes race for one number.
      if (err?.code === 11000) throw conflict('Another account already uses this number.', 'PHONE_TAKEN');
      throw err;
    }

    // The person's other roles move with them, so their code and balance stay together.
    if (previous && PERSON_ROLES.includes(req.user.role)) {
      const siblings = await User.find({ phone: previous, role: { $in: PERSON_ROLES }, _id: { $ne: req.user._id } });
      for (const other of siblings) {
        other.phone = phone;
        other.previousPhones = [...(other.previousPhones || []), { phone: previous, changedAt: new Date() }].slice(-10);
        await other.save().catch((err) => console.error('[phone] could not move', other.role, err.message));
      }
    }

    await notify(req.user._id, 'PHONE_CHANGED', 'Phone number updated',
      `Your account now uses +91 ${phone}.`, { phone: `+91 ${phone}` });

    res.json({ user: publicUser(req.user) });
  }),
);

/** PUT /api/auth/fcm-token — update the push token for the current device. */
router.put(
  '/fcm-token',
  authenticate,
  wrap(async (req, res) => {
    const token = String(req.body.token || '').trim();
    if (!token) throw badRequest('Token is required.', 'MISSING_TOKEN');

    /* A token identifies a device, not a person. If this phone was signed in
       as another helper before, that account must stop receiving its alerts —
       otherwise one phone rings for two people's jobs. */
    await User.updateMany({ fcmToken: token, _id: { $ne: req.user._id } }, { $set: { fcmToken: null } });

    req.user.fcmToken = token;
    await req.user.save();
    res.json({ success: true });
  }),
);

export function publicUser(user) {
  return {
    id: String(user._id),
    phone: user.phone,
    role: user.role,
    name: user.name,
    email: user.email,
    photoUrl: user.photoUrl,
    status: user.status,
    createdAt: user.createdAt,
    // false while sign-up is still being filled in
    signupComplete: user.signupComplete !== false,
  };
}

export default router;
