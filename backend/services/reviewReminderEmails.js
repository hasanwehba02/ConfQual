const db = require('../config/database');
const { emailSettings, sendEmail } = require('../utils/emailSender');
const { conflictSql } = require('./nativeAccess');
const { reviewProgressJoin } = require('./nativeReview');
const { renderNotification } = require('./notificationTemplates');

// shortcut: a fixed share of Brevo's 300 free emails a day, raise it with a paid plan. The rest is
// left for sign-in email from the same account.
const DAILY_LIMIT = 250;
// One conference cannot use up the share of the others.
const CONFERENCE_LIMIT = 150;
const MAX_ATTEMPTS = 8;

// Reviews that are still missing and can still be sent in.
const missingReviews = `native_review_assignment a
    JOIN native_reviewer_appointment p ON p.id = a.appointment_id AND p.revoked_at IS NULL
    JOIN native_reviewer_invitation i ON i.id = p.invitation_id
    JOIN native_submission s ON s.id = a.submission_id
    ${reviewProgressJoin}`;
const isMissing = `a.revoked_at IS NULL AND submitted.version IS NULL AND due.deadline > clock_timestamp()
    AND (SELECT status FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) = 'submitted'`;
const reviewerMayReview = `NOT ${conflictSql('s', 'p.reviewer_id', 'i.email')}`;
const notArchived = alias => `NOT EXISTS (SELECT 1 FROM native_conference_archive z WHERE z.draft_id = ${alias}.draft_id AND z.reopened_at IS NULL)`;

// Moving a deadline allows a new email, but not right after the last one.
const notJustSent = automatic => `NOT EXISTS (SELECT 1 FROM native_review_reminder_email sent WHERE sent.appointment_id = p.id AND sent.automatic = ${automatic}
    AND sent.status IN ('waiting', 'sending', 'sent', 'unclear') AND sent.created_at > clock_timestamp() - INTERVAL '20 hours')`;

function renderReminder({ name, year, reviews, deadline }, url) {
    return renderNotification('review_reminder', {
        conference_name: name.replace(/\s+/g, ' '), conference_year: year,
        reviews: reviews === 1 ? '1 review' : `${reviews} reviews`,
        due: `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(deadline))} UTC`,
        sign_in_link: url
    });
}

// What a chair may see and send: only reviews of papers they have no conflict with.
async function readReminders(client, draftId, track, actorId, actorEmail) {
    const { rows: recipients } = await client.query(`SELECT p.id AS appointment_id, i.email, due.deadline, count(*)::int AS reviews,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('status', e.status, 'automatic', e.automatic, 'at', COALESCE(e.tried_at, e.created_at)) ORDER BY e.created_at)
                FROM native_review_reminder_email e WHERE e.appointment_id = p.id AND e.deadline = due.deadline), '[]') AS emails
        FROM ${missingReviews}
        WHERE a.draft_id = $1 AND a.track = $4 AND ${isMissing} AND NOT ${conflictSql('s')} AND ${reviewerMayReview}
        GROUP BY p.id, i.email, due.deadline ORDER BY due.deadline, i.email`, [draftId, actorId, actorEmail, track]);
    const { rows: [conference] } = await client.query(`SELECT c.name, c.year, t.deadline, t.email_days_before
        FROM conference_publication c LEFT JOIN native_review_deadline t ON t.draft_id = c.draft_id AND t.track = $2
        WHERE c.draft_id = $1`, [draftId, track]);
    const settings = emailSettings();
    return {
        configured: Boolean(settings), deadline: conference.deadline, daysBefore: conference.email_days_before, recipients,
        example: recipients.length ? renderReminder({ ...conference, ...recipients[0] }, settings?.url ?? '') : null
    };
}

// Adds the emails a chair asked for. A reviewer who already got one for this deadline gets no second.
async function queueReminders(client, draftId, track, actorId, actorEmail, appointments) {
    const { rowCount } = await client.query(`INSERT INTO native_review_reminder_email (draft_id, appointment_id, deadline, automatic, requested_by)
        SELECT DISTINCT a.draft_id, p.id, due.deadline, false, $2::uuid FROM ${missingReviews}
        WHERE a.draft_id = $1 AND a.track = $4 AND p.id = ANY ($5::uuid[]) AND ${isMissing}
            AND NOT ${conflictSql('s')} AND ${reviewerMayReview} AND ${notJustSent(false)}
        ON CONFLICT DO NOTHING`, [draftId, actorId, actorEmail, track, appointments]);
    return rowCount;
}

// Conflicts are checked when the email is sent: here they would be checked for every pair each minute.
async function queueAutomatic() {
    await db.query(`INSERT INTO native_review_reminder_email (draft_id, appointment_id, deadline, automatic)
        SELECT DISTINCT a.draft_id, p.id, due.deadline, true FROM ${missingReviews}
        JOIN conference_draft d ON d.id = a.draft_id
        JOIN workspace_member lead ON lead.workspace_id = d.workspace_id AND lead.user_id = d.lead_user_id AND lead.role = 'admin'
        WHERE track_deadline.email_days_before IS NOT NULL AND ${isMissing} AND ${notArchived('a')} AND ${notJustSent(true)}
            AND due.deadline <= clock_timestamp() + track_deadline.email_days_before * INTERVAL '1 day'
        ON CONFLICT DO NOTHING`);
}

// Takes one email and commits that before sending, so a crash or a second server never repeats it.
async function sendNext(send, settings) {
    const { rows: [job] } = await db.query(`UPDATE native_review_reminder_email SET status = 'sending', attempts = attempts + 1, tried_at = clock_timestamp()
        WHERE id = (SELECT e.id FROM native_review_reminder_email e WHERE e.status = 'waiting' AND e.next_attempt_at <= clock_timestamp() AND ${notArchived('e')}
            AND (SELECT count(*) FROM native_review_reminder_email WHERE status IN ('sending', 'sent', 'unclear') AND tried_at > clock_timestamp() - INTERVAL '1 day') < $1
            AND (SELECT count(*) FROM native_review_reminder_email own WHERE own.draft_id = e.draft_id AND own.status IN ('sending', 'sent', 'unclear') AND own.tried_at > clock_timestamp() - INTERVAL '1 day') < $2
            ORDER BY e.next_attempt_at, e.id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, attempts`, [DAILY_LIMIT, CONFERENCE_LIMIT]);
    if (!job) return false;
    // A submitted, withdrawn or reassigned review and a moved deadline drop out here.
    const { rows: [current] } = await db.query(`SELECT i.email, c.name, c.year, due.deadline, count(*)::int AS reviews
        FROM ${missingReviews}
        JOIN native_review_reminder_email e ON e.appointment_id = p.id AND e.deadline = due.deadline
        JOIN conference_publication c ON c.draft_id = e.draft_id
        WHERE e.id = $1 AND ${isMissing} AND ${reviewerMayReview}
        GROUP BY i.email, c.name, c.year, due.deadline`, [job.id]);
    let status = 'cancelled';
    if (current) {
        const { subject, body } = renderReminder(current, settings.url);
        status = await send({ to: current.email, subject, text: body }, settings);
        if (status === 'retry') status = job.attempts < MAX_ATTEMPTS ? 'waiting' : 'failed';
    }
    await db.query(`UPDATE native_review_reminder_email SET status = $2,
            next_attempt_at = clock_timestamp() + power(2, attempts) * INTERVAL '5 minutes' WHERE id = $1`, [job.id, status]);
    return true;
}

async function runReminders({ send = sendEmail, settings = emailSettings() } = {}) {
    if (!settings) return;
    await db.query(`UPDATE native_review_reminder_email e SET status = 'unclear'
        WHERE status = 'sending' AND tried_at < clock_timestamp() - INTERVAL '10 minutes' AND ${notArchived('e')}`);
    await queueAutomatic();
    while (await sendNext(send, settings));
}

function startReminders() {
    if (!emailSettings()) return;
    let running = false;
    setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await runReminders();
        } catch (error) {
            console.error('Review reminder emails stopped for now:', error.code || error.name);
        } finally {
            running = false;
        }
    }, 60_000).unref();
}

module.exports = { queueReminders, readReminders, runReminders, startReminders };
