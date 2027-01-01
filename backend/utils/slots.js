const { AppError } = require('./appError');

const busy = () => new AppError('The server is busy. Try again in a moment.', 503);

// Runs at most "limit" tasks at once. "waiting" more may queue, and the next is refused.
function createSlots({ limit, waiting }) {
    let running = 0;
    const queue = [];
    return async function inSlot(task) {
        if (running >= limit) {
            if (queue.length >= waiting) throw busy();
            await new Promise(resolve => queue.push(resolve)); // the finished task passes its slot on
        } else running += 1;
        try {
            return await task();
        } finally {
            const next = queue.shift();
            if (next) next(); else running -= 1;
        }
    };
}

// Express middleware for uploads that are read into memory: a few for one account and some for the
// whole server, so that neither one person nor many can fill it. Goes before the file is read.
function limitUploads({ account, total }) {
    const open = new Map();
    let all = 0;
    return (req, res, next) => {
        const key = req.user.sub;
        const own = open.get(key) ?? 0;
        if (own >= account || all >= total) return next(busy());
        open.set(key, own + 1);
        all += 1;
        res.once('close', () => {
            all -= 1;
            if (open.get(key) > 1) open.set(key, open.get(key) - 1); else open.delete(key);
        });
        next();
    };
}

const paperUploads = limitUploads({ account: 2, total: 12 });

module.exports = { createSlots, limitUploads, paperUploads };
