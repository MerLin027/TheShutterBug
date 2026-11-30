/**
 * List Cloudinary assets that no photo and no hero refers to (hardening,
 * 2026-11-30).
 *
 * Deleting a photo removes its database row even when Cloudinary's delete
 * fails (a settled decision: a stuck row has no way out in the Studio). The
 * asset then sits in Cloudinary, unused, and its signed display URLs keep
 * working. This finds such leftovers.
 *
 *   node --env-file=.env scripts/findOrphans.js            # list only (default)
 *   node --env-file=.env scripts/findOrphans.js --delete   # delete the ones listed
 *
 * Only the site's folder is looked at. Read-only unless --delete is given.
 */
import mongoose from 'mongoose';
import { cloudinary } from '../config/cloudinary.js';
import Photo from '../models/Photo.js';
import SiteContent from '../models/SiteContent.js';

const FOLDER = 'the-shutter-bug/';
const remove = process.argv.includes('--delete');

async function listAll(type) {
  const out = [];
  let next_cursor;
  do {
    const page = await cloudinary.api.resources({ type, prefix: FOLDER, max_results: 500, next_cursor });
    out.push(...page.resources.map((r) => ({ id: r.public_id, type, bytes: r.bytes, created: r.created_at })));
    next_cursor = page.next_cursor;
  } while (next_cursor);
  return out;
}

await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20_000 });

const used = new Set((await Photo.find({}).select('cloudinaryId').lean()).map((p) => p.cloudinaryId));
const hero = await SiteContent.findOne({}).select('heroImageId').lean();
if (hero?.heroImageId) used.add(hero.heroImageId);

const assets = [...(await listAll('authenticated')), ...(await listAll('upload'))];
const orphans = assets.filter((a) => !used.has(a.id));

console.log(`${assets.length} assets in ${FOLDER}, ${used.size} in use, ${orphans.length} unused.`);
for (const o of orphans) {
  console.log(`  ${o.type.padEnd(13)} ${o.id}  ${(o.bytes / 1e6).toFixed(1)} MB  uploaded ${o.created}`);
}

if (remove && orphans.length) {
  let failed = 0;
  for (const o of orphans) {
    try {
      const r = await cloudinary.uploader.destroy(o.id, { type: o.type, invalidate: true });
      if (r.result !== 'ok') throw new Error(r.result);
      console.log(`  deleted ${o.id}`);
    } catch (err) {
      failed++;
      console.error(`  could not delete ${o.id}: ${err.message}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
} else if (orphans.length) {
  console.log('Nothing deleted. Run with --delete to remove the ones listed.');
}

await mongoose.disconnect();
