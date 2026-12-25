'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const Busboy = require('busboy');
const { MAX_UPLOAD_BYTES, UPLOADS_DIR, UPLOADS_PROJECT } = require('../config');
const indexService = require('../services/indexService');
const repo = require('../repositories/sessionRepo');
const { makeStoredFilename } = require('../services/uploadNaming');
const log = require('../log').scope('uploads');

const MIB = 1024 * 1024;
const MAX_UPLOAD_LABEL = MAX_UPLOAD_BYTES % MIB === 0 ? `${MAX_UPLOAD_BYTES / MIB} MiB` : `${MAX_UPLOAD_BYTES} bytes`;

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function waitForIndexed(sessionId, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        if (repo.getSession(sessionId)) return resolve(true);
      } catch {
        // The worker may be committing the row; keep polling until the deadline.
      }
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 100);
    };
    check();
  });
}

function createParser(headers) {
  try {
    // busboy flags a file as truncated once it reaches fileSize, so one extra byte admits a file of exactly the maximum
    return Busboy({ headers, limits: { files: 1, fileSize: MAX_UPLOAD_BYTES + 1 } });
  } catch {
    throw new UploadError(400, 'Expected a multipart file upload');
  }
}

/** Start streaming the file part to a temporary file; the caller either publishes it or discards it */
function startWrite(file, originalName) {
  const storedFilename = makeStoredFilename(originalName, randomUUID());
  const temporaryPath = path.join(UPLOADS_DIR, `.upload-${randomUUID()}.part`);
  const output = fs.createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 });
  return {
    file,
    output,
    temporaryPath,
    destination: path.join(UPLOADS_DIR, storedFilename),
    sessionId: storedFilename.slice(0, -'.jsonl'.length),
    originalFilename: path.basename(String(originalName)),
    closed: new Promise((resolve) => { output.once('close', resolve); }),
    written: pipeline(file, output),
  };
}

async function publish(upload) {
  await upload.written;
  if (upload.file.truncated) throw new UploadError(413, `File is too large (maximum ${MAX_UPLOAD_LABEL})`);
  await fsp.rename(upload.temporaryPath, upload.destination);
}

/** Never rejects: a failed cleanup must not replace the error that caused it */
async function discard(upload) {
  upload.output.destroy();
  // A pending open would recreate the file after the removal, so wait until the descriptor is closed
  await upload.closed;
  try {
    await fsp.rm(upload.temporaryPath, { force: true });
  } catch (err) {
    log.warn(`could not remove ${upload.temporaryPath}: ${err.message}`);
  }
}

function receiveUpload(req) {
  const parser = createParser(req.headers);
  return new Promise((resolve, reject) => {
    let upload = null;
    let rejection = null;
    let isSettled = false;

    const abort = async (err) => {
      if (isSettled) return;
      isSettled = true;
      req.unpipe(parser);
      req.resume();
      parser.destroy();
      if (upload) await discard(upload);
      reject(err);
    };
    const abortIncomplete = () => abort(new UploadError(400, 'Upload is incomplete or malformed'));

    parser.on('file', (fieldName, file, info) => {
      // busboy destroys the part with an error on truncated input, which is an uncaught exception without a listener
      file.on('error', () => {});
      try {
        if (fieldName !== 'file') throw new Error('Upload exactly one file in the file field');
        upload = startWrite(file, info.filename);
      } catch (err) {
        rejection = new UploadError(400, err.message);
        file.resume();
        return;
      }
      upload.written.catch((err) => (parser.errored ? abortIncomplete() : abort(err)));
    });
    parser.on('filesLimit', () => { rejection ??= new UploadError(400, 'Upload exactly one file'); });
    parser.on('error', abortIncomplete);
    parser.on('finish', async () => {
      try {
        if (rejection) throw rejection;
        if (!upload) throw new UploadError(400, 'Choose a .jsonl file');
        await publish(upload);
        isSettled = true;
        resolve(upload);
      } catch (err) {
        abort(err);
      }
    });
    // pipe() does not forward a client disconnect to the parser
    req.on('close', () => { if (!req.complete) abortIncomplete(); });

    req.pipe(parser);
  });
}

async function handleUpload(req, res) {
  try {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const uploaded = await receiveUpload(req);
    indexService.ingestPath(uploaded.destination);
    const indexed = await waitForIndexed(uploaded.sessionId);
    res.status(indexed ? 201 : 202).json({
      sessionId: uploaded.sessionId,
      filename: uploaded.originalFilename,
      project: UPLOADS_PROJECT,
      indexed,
    });
  } catch (err) {
    const status = err instanceof UploadError ? err.status : 500;
    if (status >= 500) log.error(`upload failed: ${err?.message || err}`);
    res.status(status).json({ error: status >= 500 ? 'Upload failed' : err.message });
  }
}

module.exports = require('express').Router().post('/api/upload', handleUpload);
