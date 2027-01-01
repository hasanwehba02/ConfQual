const { AppError } = require('../utils/appError');

// The address the sign-in service has confirmed, in the form the database stores addresses.
// Access rules compare against it, so never use an address the account merely claims.
function verifiedEmail(authUser) {
    if (!authUser?.email_confirmed_at || typeof authUser.email !== 'string') return null;
    const email = authUser.email.trim().toLowerCase();
    return email.length >= 3 && email.length <= 254 && email.includes('@') ? email : null;
}

function requireVerifiedEmail(req, _res, next) {
    req.verifiedEmail = verifiedEmail(req.authUser);
    next(req.verifiedEmail ? undefined : new AppError('A verified email is required.', 403));
}

module.exports = { requireVerifiedEmail, verifiedEmail };
