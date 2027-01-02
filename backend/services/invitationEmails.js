const db = require('../config/database');
const { emailSettings, sendEmail } = require('../utils/emailSender');
const { renderNotification } = require('./notificationTemplates');

// shortcut: counted in memory for each server process, move it to the database with a second server.
// Nobody is emailed again and again, and invitations leave room for sign-in email and reminders.
const LIMITS = { account: 60, recipient: 3, all: 150 };
let today = '';
const counts = new Map();

function mayEmail(account, recipient) {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== today) counts.clear();
    today = day;
    const keys = { account: `account ${account}`, recipient: `recipient ${recipient}`, all: 'all' };
    if (Object.entries(keys).some(([kind, key]) => (counts.get(key) ?? 0) >= LIMITS[kind])) return false;
    for (const key of Object.values(keys)) counts.set(key, (counts.get(key) ?? 0) + 1);
    return true;
}

async function conferenceOf({ draftId, conferenceId }) {
    const { rows: [conference] } = draftId
        ? await db.query('SELECT name, year FROM conference_draft WHERE id = $1', [draftId])
        : await db.query('SELECT name, NULL AS year FROM conference_series WHERE id = $1', [conferenceId]);
    const name = [conference.name, conference.year].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    // A name is free text, and an email from us must not carry somebody else's link.
    return /:\/\/|www\.|\.[a-z]{2,}\//i.test(name) ? 'a conference' : name;
}

// Goes before a route that creates an invitation. Once the invitation is stored it emails the
// person, and adds to the answer whether that worked. An invitation never fails because of email.
// The email holds no secret: only an account with this confirmed address can accept.
function emailsInvitation(role, { send = sendEmail, settings = emailSettings } = {}) {
    return (req, res, next) => {
        const json = res.json.bind(res);
        const notify = async body => {
            const given = body?.email ?? req.body?.email;
            const to = typeof given === 'string' ? given.trim().toLowerCase() : '';
            const ready = settings();
            if (!ready || !to || !mayEmail(req.user.sub, to)) return false;
            const { subject, body: text } = renderNotification('invitation', {
                role, conference_name: await conferenceOf(req.params), recipient: to, sign_in_link: ready.url
            });
            return await send({ to, subject, text }, ready) === 'sent';
        };
        res.json = body => {
            res.json = json;
            if (res.statusCode >= 300) return json(body);
            notify(body).catch(() => false).then(emailed => json({ ...body, emailed }));
            return res;
        };
        next();
    };
}

module.exports = { emailsInvitation };
