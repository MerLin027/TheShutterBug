/**
 * Central error handling.
 *
 * Express 5 auto-forwards a rejected promise from an async route handler, so
 * routes do NOT need their own try/catch just to turn an error into a
 * response. Before this file existed, all eleven handlers carried a
 * copy-pasted `catch` that each re-derived the same three mappings — and got
 * them slightly different every time (only some logged, only some handled
 * CastError, one leaked `error.message` straight to the client).
 *
 * Routes now throw (or `next(err)`) and this decides the status code. A route
 * that wants a *deliberate* 4xx still returns it inline — that is business
 * logic, not error handling. To raise one from deeper code, set `err.status`.
 */

/**
 * JSON 404 for unmatched paths — Express's default is an HTML page. A fixed
 * message: it used to repeat the method and URL back, which reflects
 * whatever a caller put in the path (hardening, 2026-11-30).
 */
export const notFound = (req, res) => {
  res.status(404).json({ message: 'Not found' });
};

/**
 * Errors from express.json (body-parser) carry a `type` and a message that
 * quotes the caller's input or the parser's internals ("Unexpected token }
 * in JSON at position 5"). Say what went wrong in our own words instead.
 */
const BODY_ERRORS = {
  'entity.parse.failed': 'The request body is not valid JSON',
  'entity.too.large': 'The request is too large',
  'encoding.unsupported': 'Unsupported request encoding',
  'charset.unsupported': 'Unsupported request charset',
  'request.aborted': 'The request was cut short',
};

// The 4-argument signature is what marks this as an error handler to Express —
// it must keep all four even though `next` is only reached in one branch.
export const errorHandler = (err, req, res, next) => {
  // Something already started writing (e.g. a stream failed mid-response).
  // Express's default handler is the only thing that can close this cleanly.
  if (res.headersSent) {
    return next(err);
  }

  // Bad ObjectId in a path param or a query filter.
  if (err.name === 'CastError') {
    return res.status(400).json({ message: 'Invalid id' });
  }

  // Mongoose schema validation — surface the field messages, which are
  // written for humans ('Name is required', 'Please enter a valid email
  // address') and safe to return.
  if (err.name === 'ValidationError' && err.errors) {
    const messages = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({ message: messages.join(', ') });
  }

  // multer. Checked by name rather than `instanceof MulterError` so this
  // module doesn't have to import multer.
  if (err.name === 'MulterError') {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Image is too large — maximum size is 10 MB'
        : `Upload failed — ${err.code}`;
    return res.status(400).json({ message });
  }

  // Cloudinary refused the file (its errors carry `http_code`, not
  // `status`). These are about the image, so say so instead of answering a
  // bare 500: the plan caps size and resolution (config/cloudinary.js).
  if (err.http_code && err.http_code >= 400 && err.http_code < 500) {
    const text = String(err.message || '');
    let message = "The image host didn't accept this file. Try exporting it as a JPEG.";
    if (/file size too large/i.test(text)) {
      message = 'Image is too large — maximum size is 10 MB. Export a smaller JPEG and try again.';
    } else if (/resolution|megapixel|too large/i.test(text)) {
      message = 'Image resolution is too high — maximum is 25 megapixels (for example 6000 × 4000). Export it smaller and try again.';
    } else if (/invalid image|unsupported|format/i.test(text)) {
      message = "The image host couldn't read this file. Export it as a JPEG, PNG or WebP and try again.";
    }
    console.error('[cloudinary] upload refused:', text);
    return res.status(400).json({ message });
  }

  // A 4xx raised upstream. Body-parser's get a fixed message (BODY_ERRORS);
  // the rest are ours (e.g. the Cloudinary fileFilter), written for people.
  const status = err.status || err.statusCode;
  if (status && status < 500) {
    if (typeof err.type === 'string') {
      return res.status(status).json({ message: BODY_ERRORS[err.type] || 'Bad request' });
    }
    return res.status(status).json({ message: err.message || 'Bad request' });
  }

  // Anything else is a genuine server fault. The detail goes to the Render
  // log; the client gets a fixed string. `err.message` on a driver or
  // mongoose failure can carry schema internals and connection detail, and
  // this used to be returned verbatim.
  console.error(err.stack || err);
  res.status(500).json({ message: 'Server Error' });
};
