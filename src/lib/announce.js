import { HelperProfile, Service, User } from '../models/index.js';
import { HELPER_APPROVAL, ROLES } from '../config.js';
import { bookableServiceFilter } from './catalog.js';
import { notifyMany } from './notify.js';

/**
 * A new service (or a category that has just gone live) is worth nothing
 * until helpers add it to what they do. Every approved helper who does not
 * offer it yet is told, and can add it with one tap on the notification.
 *
 * Each service is announced once: `announcedAt` stops a category being
 * switched off and on again from sending the same news twice.
 */
export async function announceServices(codes, { category = '' } = {}) {
  if (!codes?.length) return 0;
  const services = await Service.find(await bookableServiceFilter({ code: { $in: codes }, announcedAt: null }))
    .select('code name')
    .lean();
  if (!services.length) return 0;
  const list = services.map((s) => s.code);

  const helpers = await User.find({ role: ROLES.HELPER, status: 'active' }).select('_id').lean();
  const profiles = await HelperProfile.find({
    userId: { $in: helpers.map((h) => h._id) },
    approvalStatus: HELPER_APPROVAL.APPROVED,
    services: { $not: { $all: list } },
  }).select('userId').lean();

  const names = services.map((s) => s.name).join(', ');
  const what = category ? `category "${category}"` : services.length === 1 ? `service "${names}"` : `services: ${names}`;
  await notifyMany(
    profiles.map((p) => p.userId),
    'NEW_SERVICE',
    category ? `New category: ${category}` : `New service: ${names}`,
    `A new ${what} has been added. Add it to your work preferences to get these jobs.`,
    { codes: list.join(','), serviceName: names, category, role: 'helper' },
  );
  await Service.updateMany({ code: { $in: list } }, { $set: { announcedAt: new Date() } });
  return profiles.length;
}

/** The services a NEW_SERVICE notification offers that this helper does not do yet. */
export function servicesLeftToAdd(notification, have) {
  const offered = new Set(have || []);
  return String(notification.data?.codes || '').split(',').map((c) => c.trim()).filter((c) => c && !offered.has(c));
}

/**
 * A helper's notifications, with each "new service" one saying whether it is
 * already done — added from the phone's notification, from the list, or in
 * work preferences. `codes` keeps only what is left, so "Add" disappears once
 * there is nothing to add (older app builds look at `codes` alone).
 */
export async function withAddedServices(user, notifications) {
  if (user.role !== ROLES.HELPER || !notifications.some((n) => n.type === 'NEW_SERVICE')) return notifications;
  const profile = await HelperProfile.findOne({ userId: user._id }).select('services').lean();
  return notifications.map((n) => {
    if (n.type !== 'NEW_SERVICE' || !n.data?.codes) return n;
    const left = servicesLeftToAdd(n, profile?.services);
    return { ...n, data: { ...n.data, codes: left.join(','), added: left.length === 0 } };
  });
}
