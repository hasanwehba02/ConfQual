const { AppError } = require('../utils/appError');
const fs = require('fs').promises;

/**
 * Wraps an async route handler so rejections flow to the central error middleware.
 */
function asyncHandler(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// eslint-disable-next-line no-unused-vars
async function errorHandler(err, req, res, next) {
    if (req.file?.path) {
        await fs.unlink(req.file.path).catch(() => {});
    }
    // Raised by the refuse_archived_write trigger, whichever route made the change.
    if (err?.code === 'CQ001') err = new AppError('This conference is archived and read-only. The lead chair can reopen it.', 409);
    const isUploadLimit = err?.name === 'MulterError';
    const status = err instanceof AppError
        ? err.statusCode
        : isUploadLimit
            ? 400
            : Number.isInteger(err?.status) && err.status >= 400 && err.status < 500
                ? err.status
                : 500;
    const message = err instanceof AppError
        ? err.message
        : isUploadLimit
            ? 'Invalid or oversized upload'
            : status === 413
                ? 'Request payload is too large'
                : status < 500
                    ? 'Invalid request'
                    : 'Internal server error';

    if (status >= 500) {
        // URLs, error messages, and stack traces can contain tokens or records.
        console.error(`Request failed: ${req.method} ${status}`);
    }

    res.status(status).json({ error: message });
}

module.exports = { asyncHandler, errorHandler };
