const { ValidationError } = require('../utils/appError');
const { uuid } = require('../utils/patterns');

function text(value, max, message, required = false) {
    const trimmed = value === undefined && !required ? '' : typeof value === 'string' ? value.trim() : null;
    if (trimmed === null || trimmed.length > max || trimmed.includes('\0') || (required && !trimmed)) throw new ValidationError(message);
    return trimmed;
}

function readRequestId(body) {
    if (typeof body?.requestId !== 'string' || !uuid.test(body.requestId)) throw new ValidationError('Provide a request ID.');
    return body.requestId.toLowerCase();
}

// `version` is the version the caller last saw, 0 for none. A newer one means somebody else wrote first.
function readVersioned(body) {
    const requestId = readRequestId(body);
    if (!Number.isInteger(body.version) || body.version < 0 || body.version >= 2147483647) {
        throw new ValidationError('Provide the version you are replacing.');
    }
    return { requestId, version: body.version };
}

module.exports = { text, readRequestId, readVersioned };
