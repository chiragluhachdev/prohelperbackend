import mongoose from 'mongoose';
import { HELPER_APPROVAL } from '../config.js';

/**
 * One time an admin sent the application back (or turned it down), and what
 * the helper changed before submitting it again. See lib/corrections.js.
 */
const correctionSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['CORRECTION', 'REJECTED'], default: 'CORRECTION' },
    reason: { type: String, default: '' },
    askedAt: { type: Date, default: Date.now },
    askedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    askedByName: { type: String, default: '' },
    /** The application as it was when this was asked. */
    before: { type: mongoose.Schema.Types.Mixed, default: {} },
    resubmittedAt: { type: Date, default: null },
    /** Set once it is over (approved, or asked again after an answer): `changes` is final from here. */
    closedAt: { type: Date, default: null },
    changes: [{ _id: false, label: String, from: String, to: String }],
  },
  { _id: false },
);

/**
 * Everything the matcher needs to decide whether a helper may be alerted:
 * approval, block status, online/DND, services and service area.
 */
const helperProfileSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },

    gender: { type: String, enum: ['female', 'male', 'other', ''], default: '' },
    dob: { type: Date },
    bio: { type: String, default: '' },

    // --- identity (UC-C24 / UC-C25). Never store the full Aadhaar number. ---
    aadhaarLast4: { type: String, default: '' },
    aadhaarName: { type: String, default: '' },
    kycStatus: {
      type: String,
      enum: ['NOT_STARTED', 'VERIFIED', 'FAILED'],
      default: 'NOT_STARTED',
    },
    kycMethod: { type: String, default: '' }, // 'digilocker' | 'aadhaar-otp'
    kycVerifiedAt: { type: Date },

    // --- what the admin gates on ---
    /**
     * Held for a moment while an Accept is being processed, so two jobs at
     * the same time tapped together cannot both be taken.
     */
    acceptLockUntil: { type: Date, default: null },
    approvalStatus: {
      type: String,
      enum: Object.values(HELPER_APPROVAL),
      default: HELPER_APPROVAL.DRAFT,
      index: true,
    },
    rejectionReason: { type: String, default: '' },
    submittedAt: { type: Date },
    reviewedAt: { type: Date },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    corrections: { type: [correctionSchema], default: [] },

    // --- capability & reach ---
    services: [{ type: String, index: true }], // Service.code
    /**
     * Societies this helper will work in. The MVP matches on society overlap
     * rather than distance, so this is the field that matters; serviceArea
     * below is kept as the centre of the first one for the distance helper.
     */
    societies: [{ type: String, index: true }],

    serviceArea: {
      label: { type: String, default: '' },
      lat: { type: Number },
      lng: { type: Number },
      radiusKm: { type: Number, default: 5 },
    },

    /*
     * Availability is the online switch and nothing else: a helper is
     * reachable when isOnline is true and DND is off. There are deliberately
     * no working days or hours — the toggle is the whole story.
     */
    isOnline: { type: Boolean, default: false, index: true },
    dnd: { type: Boolean, default: false },

    // --- reputation & stats ---
    ratingAvg: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    /** Counted by the platform as jobs are completed — never set by hand. */
    completedJobs: { type: Number, default: 0 },

    // --- payment details ---
    paymentDetails: {
      method: { type: String, enum: ['UPI', 'BANK'], default: 'UPI' },
      upiId: { type: String, default: '' },
      accountNo: { type: String, default: '' },
      ifsc: { type: String, default: '' },
    },
  },
  { timestamps: true },
);

/* The correction history is for admins; the helper's own app never needs the copies in it. */
helperProfileSchema.set('toObject', { transform: (_doc, out) => { delete out.corrections; return out; } });

helperProfileSchema.index({ 'serviceArea.lat': 1, 'serviceArea.lng': 1 });

/** Onboarding checklist shown on the helper's "Verification status" screen. */
helperProfileSchema.methods.checklist = function checklist(docCount) {
  return {
    profile: Boolean(this.gender || this.bio !== undefined),
    identity: this.kycStatus === 'VERIFIED',
    documents: docCount > 0,
    services: (this.services || []).length > 0,
    serviceArea: (this.societies || []).length > 0,
  };
};

export const HelperProfile = mongoose.model('HelperProfile', helperProfileSchema);
