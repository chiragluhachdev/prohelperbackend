import { Address, HelperDocument, HelperProfile, Notification, User } from '../models/index.js';
import { ROLES } from '../config.js';
import { v2 as cloudinary } from 'cloudinary';
import { CLOUDINARY_ENABLED, destroyAsset } from './cloudinary.js';

/*
 * Sign-up is not finished when someone picks a role — only when they have
 * filled in what that role needs. Until then the account is a draft: hidden
 * from the admin, ignored by the "one number, one referral code" rule, and
 * discarded if the person backs out.
 *
 *   partner  — a name
 *   customer — a name and an address
 *   helper   — a submitted application
 */

/** Only finished accounts: what admin lists, counts and identity checks see. */
export const COMPLETE = { signupComplete: { $ne: false } };

/** Marks a draft account finished. Safe to call again. */
export async function markSignupComplete(userId) {
  await User.updateOne({ _id: userId, signupComplete: false }, { $set: { signupComplete: true } });
}

/** A customer is finished once they have both a name and an address. */
export async function checkCustomerSignup(user) {
  if (user.signupComplete !== false || user.role !== ROLES.CUSTOMER) return;
  const fresh = await User.findById(user._id).select('name').lean();
  if (!fresh?.name?.trim()) return;
  if (!(await Address.exists({ userId: user._id, active: true }))) return;
  await markSignupComplete(user._id);
}

/**
 * Throws away a draft account and everything it collected — the person backed
 * out, or closed the app before finishing. A finished account is never
 * touched here.
 * @returns true if something was removed
 */
export async function discardDraftAccount(userId) {
  const user = await User.findOne({ _id: userId, signupComplete: false }).lean();
  if (!user) return false;

  if (user.role === ROLES.HELPER) {
    const docs = await HelperDocument.find({ helperId: user._id }).lean();
    for (const d of docs) {
      if (d.publicId) {
        await destroyAsset(d.publicId, d.mimeType === 'application/pdf' ? 'raw' : 'image').catch(() => {});
      }
    }
    await HelperDocument.deleteMany({ helperId: user._id });
    await HelperProfile.deleteMany({ userId: user._id });
  }
  // Profile photos are public uploads, unlike KYC documents.
  if (user.photoPublicId && CLOUDINARY_ENABLED) await cloudinary.uploader.destroy(user.photoPublicId).catch(() => {});
  await Address.deleteMany({ userId: user._id });
  await Notification.deleteMany({ userId: user._id });
  await User.deleteOne({ _id: user._id, signupComplete: false });
  return true;
}
