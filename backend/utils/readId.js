const { ValidationError } = require('./appError');

function readId(value) {
    const id = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id) || id > 2147483647) {
        throw new ValidationError('Invalid conference or edition ID');
    }
    return id;
}

module.exports = readId;
