import express from 'express';
import mongoose from 'mongoose';
import Contact, { EMAIL_REGEX, CONTACT_MAX } from '../models/Contact.js';
import { contactLimiter } from '../middleware/rateLimit.js';
import { protect } from '../middleware/auth.js';

const router = express.Router({ caseSensitive: true }); // see server.js

/** New messages are refused once the inbox holds this many. */
const INBOX_MAX = 500;
/** ...or once this many arrived in the last day, from anyone. */
const DAILY_MAX = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Messages per page in the Studio. */
const PAGE_MAX = 50;

// @route   POST /api/contact
// @desc    Submit a new contact message
// @access  Public
router.post('/', contactLimiter, async (req, res) => {
  const { name, email, message, website } = req.body;

  // Honeypot (D4). The form has a `website` field that people never see or
  // fill; form-filling bots do. Answer exactly as a success would, so the bot
  // learns nothing, and store nothing.
  if (typeof website === 'string' && website.trim() !== '') {
    return res.status(201).json({ message: 'Message received' });
  }

  // Strings only. An object or array here used to reach Mongoose, which
  // either cast it oddly or threw a 500.
  if (typeof name !== 'string' || typeof email !== 'string' || typeof message !== 'string') {
    return res.status(400).json({ message: 'Name, email, and message are required' });
  }

  const fields = { name: name.trim(), email: email.trim(), message: message.trim() };

  // Checked here as well as in the schema so the caller gets one clear
  // message instead of a joined list of Mongoose validator output.
  if (!fields.name || !fields.email || !fields.message) {
    return res.status(400).json({ message: 'Name, email, and message are required' });
  }
  for (const [key, max] of Object.entries(CONTACT_MAX)) {
    if (fields[key].length > max) {
      return res.status(400).json({ message: `${key[0].toUpperCase()}${key.slice(1)} must be ${max} characters or fewer` });
    }
  }

  // Same regex object the schema validates with — see models/Contact.js.
  if (!EMAIL_REGEX.test(fields.email)) {
    return res.status(400).json({ message: 'Please enter a valid email address' });
  }

  // Caps across all senders (security audit 2026-11-30, fix #4). The
  // per-address limit alone let anyone with many addresses fill the inbox
  // and the database without end. A portfolio gets a few messages a day.
  const [stored, lastDay] = await Promise.all([
    Contact.estimatedDocumentCount(),
    Contact.countDocuments({ createdAt: { $gt: new Date(Date.now() - DAY_MS) } }),
  ]);
  if (stored >= INBOX_MAX || lastDay >= DAILY_MAX) {
    console.warn(`[contact] refused: ${stored} stored, ${lastDay} in the last day (caps ${INBOX_MAX} / ${DAILY_MAX})`);
    return res.status(429).json({
      message: "The inbox can't take more messages right now. Please try again later.",
    });
  }

  await Contact.create(fields);

  // Only an acknowledgement goes back — echoing the stored document handed
  // its _id and timestamps to an anonymous caller for no reason.
  res.status(201).json({ message: 'Message received' });
});

// @route   GET /api/contact?limit=50&before=<cursor>
// @desc    One page of messages, newest first:
//          { messages, total, nextBefore }. Pass nextBefore back as `before`
//          for the next (older) page; null means there are no more.
// @access  Private (Admin only)
//
// It used to return every message in one response, so a flooded inbox could
// run the server out of memory when the Studio opened (audit fix #4).
router.get('/', protect, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || PAGE_MAX, 1), PAGE_MAX);

  // The cursor is "<createdAt ms>_<id>" of the last message shown: the next
  // page is everything older (ties on the same millisecond broken by _id).
  let filter = {};
  if (req.query.before !== undefined) {
    const m = typeof req.query.before === 'string' && /^(\d{1,15})_([0-9a-f]{24})$/i.exec(req.query.before);
    if (!m) return res.status(400).json({ message: 'Invalid page cursor' });
    const at = new Date(Number(m[1]));
    const id = new mongoose.Types.ObjectId(m[2]);
    filter = { $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }] };
  }

  // One extra row says whether there's another page.
  const [rows, total] = await Promise.all([
    Contact.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .select('name email message createdAt')
      .lean(),
    Contact.estimatedDocumentCount(),
  ]);
  const messages = rows.slice(0, limit);
  const last = messages[messages.length - 1];
  res.status(200).json({
    messages,
    total,
    nextBefore: rows.length > limit ? `${new Date(last.createdAt).getTime()}_${last._id}` : null,
  });
});

// @route   DELETE /api/contact/:id
// @desc    Delete a contact message
// @access  Private (Admin only)
//
// Added in Stage 4. There was no way to remove a message from anywhere in the
// app: the inbox only ever grew, and a single test submission would have sat
// in it permanently — which is why the contact round-trip went unverified
// through Stage 3.
//
// Shaped deliberately like DELETE /api/photos/:id minus the Cloudinary step:
// same `protect`, same find-then-404, same response body. A malformed id
// throws a CastError that errorHandler answers with a 400.
router.delete('/:id', protect, async (req, res) => {
  const message = await Contact.findById(req.params.id);

  if (!message) {
    return res.status(404).json({ message: 'Message not found' });
  }

  await message.deleteOne();

  res.json({ message: 'Message removed' });
});

export default router;
