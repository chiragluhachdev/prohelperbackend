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
