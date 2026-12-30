const { createHash } = require('node:crypto');
const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError } = require('../utils/appError');
const { uuid, conflictSql, withNativeChair } = require('../services/nativeAccess');
const { eligibleSql, publicView, publishedSql, readPublishedProgram } = require('../services/nativeProgram');

const latest = `JOIN LATERAL (SELECT * FROM native_submission_revision
    WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true`;
const local = (column, zone) => `to_char(${column} AT TIME ZONE ${zone}, 'YYYY-MM-DD"T"HH24:MI')`;

// An error the form shows next to the named field.
class FieldError extends AppError {
    constructor(field, message, status = 409) {
        super(message, status);
        this.field = field;
    }
}

function readText(body, field, label, max, required = true) {
    const value = typeof body?.[field] === 'string' ? body[field].normalize('NFC').trim().replace(/\s+/g, ' ') : '';
    if ((required && !value) || value.length > max || value.includes('\0')) {
        throw new FieldError(field, `Enter ${label} of up to ${max} characters.`, 400);
    }
    return value;
}

function readId(body, field, message) {
    if (typeof body?.[field] !== 'string' || !uuid.test(body[field])) throw new FieldError(field, message, 400);
    return body[field];
}

// Times arrive as wall-clock values in the conference time zone.
async function readTimes(client, zone, body) {
    for (const field of ['startsAt', 'endsAt']) {
        const value = body?.[field];
        const date = /^(?:19|[2-9]\d)\d\d-\d\d-\d\dT\d\d:\d\d$/.test(value) ? new Date(`${value}:00Z`) : new Date(NaN);
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 16) !== value) {
            throw new FieldError(field, 'Enter a valid date and time.', 400);
        }
    }
    const { rows: [time] } = await client.query(`SELECT t.starts_at, t.ends_at,
            t.starts_at AT TIME ZONE $3 = $1::timestamp AS start_exists, t.ends_at AT TIME ZONE $3 = $2::timestamp AS end_exists
        FROM (SELECT $1::timestamp AT TIME ZONE $3 AS starts_at, $2::timestamp AT TIME ZONE $3 AS ends_at) t`,
    [body.startsAt, body.endsAt, zone]);
    for (const [field, exists] of [['startsAt', time.start_exists], ['endsAt', time.end_exists]]) {
        if (!exists) throw new FieldError(field, `This time is skipped by a clock change in ${zone}.`, 400);
    }
    if (time.ends_at <= time.starts_at) throw new FieldError('endsAt', 'The end must be after the start.', 400);
    return time;
}

const span = row => `from ${row.starts_local.replace('T', ' ')} to ${row.ends_local.replace('T', ' ')}`;
const sameName = (a, b) => a !== '' && a.toLowerCase() === b.toLowerCase();

async function readConference(client, draftId, lock = '') {
    const { rows: [conference] } = await client.query(`SELECT p.name, p.year, t.time_zone FROM conference_publication p
        JOIN draft_track_policy t ON t.draft_id = p.draft_id AND t.track = 'research' AND t.version = p.research_version
        WHERE p.draft_id = $1 ${lock}`, [draftId]);
    return conference;
}

async function readSchedule(client, draftId, zone) {
    const { rows: sessions } = await client.query(`SELECT n.id, n.title, n.chair_name, n.room_id, m.name AS room,
            n.starts_at, n.ends_at, ${local('n.starts_at', '$2')} AS starts_local, ${local('n.ends_at', '$2')} AS ends_local
        FROM native_program_session n JOIN native_program_room m ON m.id = n.room_id
        WHERE n.draft_id = $1 ORDER BY n.starts_at, m.name, n.id`, [draftId, zone]);
    const { rows: slots } = await client.query(`SELECT o.id, o.session_id, o.submission_id, r.title, o.author_name,
            o.presenter_name, r.coauthors, o.starts_at, o.ends_at, ${eligibleSql('s.id')} AS eligible,
            CASE WHEN o.presenter_email = r.author_email THEN 0 ELSE (SELECT c.position::int
                FROM jsonb_array_elements(r.coauthors) WITH ORDINALITY c(person, position)
                WHERE c.person->>'email' = o.presenter_email LIMIT 1) END AS presenter,
            ${local('o.starts_at', '$2')} AS starts_local, ${local('o.ends_at', '$2')} AS ends_local
        FROM native_program_slot o JOIN native_submission s ON s.id = o.submission_id ${latest}
        WHERE o.draft_id = $1 ORDER BY o.starts_at, r.title, o.id`, [draftId, zone]);
    return sessions.map(session => ({ ...session, slots: slots.filter(slot => slot.session_id === session.id)
        .map(({ coauthors, ...slot }) => ({ ...slot, authors: [slot.author_name, ...coauthors.map(person => person.name)] })) }));
}

// The only fields that leave the chair editor. submission_id is stripped by publicView.
function buildContent(conference, schedule) {
    const content = {
        conference: conference.name, year: conference.year, time_zone: conference.time_zone,
        sessions: schedule.map(session => ({
            title: session.title, room: session.room, session_chair: session.chair_name,
            starts_at: session.starts_at, ends_at: session.ends_at,
            starts_local: session.starts_local, ends_local: session.ends_local,
            papers: session.slots.filter(slot => slot.eligible).map(slot => ({
                submission_id: slot.submission_id, title: slot.title, authors: slot.authors, presenter: slot.presenter_name,
                starts_at: slot.starts_at, ends_at: slot.ends_at, starts_local: slot.starts_local, ends_local: slot.ends_local
            }))
        }))
    };
    return { content, digest: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}

async function saveSession(client, draftId, zone, body, id = null) {
    const title = readText(body, 'title', 'a session title', 200);
    const chairName = readText(body, 'chairName', 'a session chair name', 160, false);
    const roomId = readId(body, 'roomId', 'Choose a room.');
    const time = await readTimes(client, zone, body);
    const { rows: [room] } = await client.query('SELECT name FROM native_program_room WHERE id = $1 AND draft_id = $2', [roomId, draftId]);
    if (!room) throw new FieldError('roomId', 'Choose a room of this conference.', 400);
    const { rows: overlapping } = await client.query(`SELECT title, room_id, chair_name,
            ${local('starts_at', '$5')} AS starts_local, ${local('ends_at', '$5')} AS ends_local
        FROM native_program_session WHERE draft_id = $1 AND id IS DISTINCT FROM $2::uuid AND starts_at < $4 AND ends_at > $3
        ORDER BY starts_at, id`, [draftId, id, time.starts_at, time.ends_at, zone]);
    const busyRoom = overlapping.find(other => other.room_id === roomId.toLowerCase());
    if (busyRoom) throw new FieldError('roomId', `${room.name} is already used by “${busyRoom.title}” ${span(busyRoom)}.`);
    const busyChair = overlapping.find(other => sameName(chairName, other.chair_name));
    if (busyChair) throw new FieldError('chairName', `${chairName} already chairs “${busyChair.title}” ${span(busyChair)}.`);
    if (!id) {
        const { rows: [created] } = await client.query(`INSERT INTO native_program_session
            (draft_id, title, chair_name, room_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [draftId, title, chairName, roomId, time.starts_at, time.ends_at]);
        return created;
    }
    const { rows: [outside] } = await client.query(`SELECT r.title, ${local('o.starts_at', '$5')} AS starts_local,
            ${local('o.ends_at', '$5')} AS ends_local
        FROM native_program_slot o JOIN native_submission s ON s.id = o.submission_id ${latest}
        WHERE o.session_id = $1 AND o.draft_id = $2 AND (o.starts_at < $3 OR o.ends_at > $4) ORDER BY o.starts_at LIMIT 1`,
    [id, draftId, time.starts_at, time.ends_at, zone]);
    if (outside) throw new FieldError('startsAt', `“${outside.title}” is scheduled ${span(outside)}, outside these session times. Move it first.`);
    const { rowCount } = await client.query(`UPDATE native_program_session SET title = $3, chair_name = $4, room_id = $5,
        starts_at = $6, ends_at = $7 WHERE id = $1 AND draft_id = $2`,
    [id, draftId, title, chairName, roomId, time.starts_at, time.ends_at]);
    if (!rowCount) throw new NotFoundError('Program session not found');
    return { id };
}

async function saveSlot(client, draftId, zone, body, id = null) {
    const sessionId = readId(body, 'sessionId', 'Choose a session.');
    const submissionId = readId(body, 'submissionId', 'Choose an accepted paper.').toLowerCase();
    const authorName = readText(body, 'authorName', 'the submitting author’s name', 160);
    const { rows: [session] } = await client.query(`SELECT title, starts_at, ends_at, ${local('starts_at', '$3')} AS starts_local,
        ${local('ends_at', '$3')} AS ends_local FROM native_program_session WHERE id = $1 AND draft_id = $2`, [sessionId, draftId, zone]);
    if (!session) throw new FieldError('sessionId', 'Choose a session of this conference.', 400);
    // The same answer for every other state, so this never shows whether a paper was decided or rejected.
    const { rows: [paper] } = await client.query(`SELECT r.title, r.author_email, r.coauthors FROM native_submission s ${latest}
        WHERE s.id = $1 AND s.draft_id = $2 AND ${eligibleSql('s.id')}`, [submissionId, draftId]);
    if (!paper) throw new FieldError('submissionId', 'Only accepted papers that are not withdrawn can be scheduled.');
    const presenter = [{ name: authorName, email: paper.author_email }, ...paper.coauthors][
        Number.isInteger(body.presenter) ? body.presenter : -1];
    if (!presenter) throw new FieldError('presenter', 'Choose one of the paper’s authors as presenter.', 400);
    const time = await readTimes(client, zone, body);
    if (time.starts_at < session.starts_at || time.ends_at > session.ends_at) {
        throw new FieldError(time.starts_at < session.starts_at ? 'startsAt' : 'endsAt', `“${session.title}” runs ${span(session)}. Choose a time inside it.`);
    }
    const { rows: others } = await client.query(`SELECT o.submission_id, o.presenter_email = $7 AND o.starts_at < $4 AND o.ends_at > $3 AS overlaps,
            n.title AS session, r.title, ${local('o.starts_at', '$6')} AS starts_local, ${local('o.ends_at', '$6')} AS ends_local
        FROM native_program_slot o JOIN native_program_session n ON n.id = o.session_id
        JOIN native_submission s ON s.id = o.submission_id ${latest}
        WHERE o.draft_id = $1 AND o.id IS DISTINCT FROM $2::uuid AND (o.submission_id = $5 OR o.presenter_email = $7)
        ORDER BY o.starts_at, o.id`, [draftId, id, time.starts_at, time.ends_at, submissionId, zone, presenter.email]);
    const twice = others.find(other => other.submission_id === submissionId);
    if (twice) throw new FieldError('submissionId', `“${paper.title}” is already scheduled in “${twice.session}” ${span(twice)}.`);
    const busy = others.find(other => other.overlaps);
    if (busy) throw new FieldError('presenter', `${presenter.name} already presents “${busy.title}” ${span(busy)}.`);
    const values = [draftId, sessionId, submissionId, authorName, presenter.name, presenter.email, time.starts_at, time.ends_at];
    if (!id) {
        const { rows: [created] } = await client.query(`INSERT INTO native_program_slot (draft_id, session_id, submission_id,
            author_name, presenter_name, presenter_email, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, values);
        return created;
    }
    const { rowCount } = await client.query(`UPDATE native_program_slot SET session_id = $2, submission_id = $3, author_name = $4,
        presenter_name = $5, presenter_email = $6, starts_at = $7, ends_at = $8 WHERE draft_id = $1 AND id = $9`, [...values, id]);
    if (!rowCount) throw new NotFoundError('Program entry not found');
    return { id };
}

function createNativeProgramRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        next(req.verifiedEmail ? undefined : new AppError('A verified email is required.', 403));
    };
    const chairRoute = [requireCreatorMfa, verifiedRoute];
    const program = '/native-chair/:draftId/program';

    // One change at a time per conference, so two requests cannot both pass a clash check.
    const change = (status, callback) => asyncHandler(async (req, res) => {
        const { itemId } = req.params;
        if (itemId && !uuid.test(itemId)) throw new NotFoundError('Program item not found');
        const result = await withNativeChair(req, async (client, draftId) => callback(client, draftId,
            await readConference(client, draftId, 'FOR NO KEY UPDATE OF p'), req));
        if (status === 204) return res.status(204).end();
        res.status(status).json(result);
    });

    // Demo default: every chair schedules every released acceptance, conflicted or not. They see
    // only what the program will publish. The author's email needs a chair without a conflict.
    router.get(program, ...chairRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async (client, draftId) => {
            const conference = await readConference(client, draftId);
            const { rows: rooms } = await client.query('SELECT id, name FROM native_program_room WHERE draft_id = $1 ORDER BY name', [draftId]);
            const sessions = await readSchedule(client, draftId, conference.time_zone);
            const { rows: papers } = await client.query(`SELECT s.id, s.track, r.title,
                    ARRAY(SELECT c->>'name' FROM jsonb_array_elements(r.coauthors) c) AS coauthors,
                    CASE WHEN NOT ${conflictSql('s')} THEN r.author_email END AS author_email
                FROM native_submission s ${latest}
                WHERE s.draft_id = $1 AND ${eligibleSql('s.id')} ORDER BY r.title, s.id`,
            [draftId, req.user.sub, req.verifiedEmail]);
            const { rows: [published] } = await client.query(`SELECT version, published_at, digest FROM native_program_publication
                WHERE draft_id = $1 ORDER BY version DESC LIMIT 1`, [draftId]);
            const { content, digest } = buildContent(conference, sessions);
            return { time_zone: conference.time_zone, rooms, sessions, papers,
                published: published ? { version: published.version, published_at: published.published_at, current: published.digest === digest } : null,
                preview: publicView(content), digest };
        }));
    }));

    router.post(`${program}/rooms`, ...chairRoute, change(201, async (client, draftId, _conference, req) => {
        const name = readText(req.body, 'name', 'a room name', 100);
        const { rows: [room] } = await client.query(`INSERT INTO native_program_room (draft_id, name) VALUES ($1, $2)
            ON CONFLICT DO NOTHING RETURNING id, name`, [draftId, name]);
        if (!room) throw new FieldError('name', `There is already a room called ${name}.`);
        return room;
    }));
    router.delete(`${program}/rooms/:itemId`, ...chairRoute, change(204, async (client, draftId, _conference, req) => {
        const { rows: [used] } = await client.query(`SELECT title FROM native_program_session WHERE room_id = $1 AND draft_id = $2
            ORDER BY starts_at LIMIT 1`, [req.params.itemId, draftId]);
        if (used) throw new FieldError('name', `This room is used by “${used.title}”. Move or remove that session first.`);
        const { rowCount } = await client.query('DELETE FROM native_program_room WHERE id = $1 AND draft_id = $2', [req.params.itemId, draftId]);
        if (!rowCount) throw new NotFoundError('Room not found');
    }));

    for (const [name, table, save] of [['sessions', 'native_program_session', saveSession], ['slots', 'native_program_slot', saveSlot]]) {
        router.post(`${program}/${name}`, ...chairRoute, change(201, (client, draftId, conference, req) =>
            save(client, draftId, conference.time_zone, req.body)));
        router.put(`${program}/${name}/:itemId`, ...chairRoute, change(200, (client, draftId, conference, req) =>
            save(client, draftId, conference.time_zone, req.body, req.params.itemId)));
        router.delete(`${program}/${name}/:itemId`, ...chairRoute, change(204, async (client, draftId, _conference, req) => {
            const { rowCount } = await client.query(`DELETE FROM ${table} WHERE id = $1 AND draft_id = $2`, [req.params.itemId, draftId]);
            if (!rowCount) throw new NotFoundError('Program item not found');
        }));
    }

    router.post(`${program}/publication`, ...chairRoute, change(201, async (client, draftId, conference, req) => {
        const { content, digest } = buildContent(conference, await readSchedule(client, draftId, conference.time_zone));
        if (!content.sessions.length) throw new AppError('Add a session before publishing the program.', 409);
        if (req.body?.digest !== digest) throw new AppError('The program changed after your preview. Preview it again before publishing.', 409);
        const { rows: [published] } = await client.query(`INSERT INTO native_program_publication (draft_id, version, digest, content, published_by)
            SELECT $1, COALESCE(max(version), 0) + 1, $2, $3, $4 FROM native_program_publication WHERE draft_id = $1
            RETURNING version, published_at`, [draftId, digest, content, req.user.sub]);
        return published;
    }));

    router.get('/native-program', verifiedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT p.draft_id, p.name, p.year ${publishedSql} ORDER BY p.name, p.year`, [req.user.sub]);
        res.json(rows);
    }));
    router.get('/native-program/:draftId', verifiedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.draftId)) throw new NotFoundError('Program not found');
        const published = await readPublishedProgram(db, req.user.sub, req.params.draftId);
        if (!published) throw new NotFoundError('Program not found');
        res.json(published);
    }));

    router.use((error, _req, res, next) => {
        if (!(error instanceof FieldError)) return next(error);
        res.status(error.statusCode).json({ error: error.message, field: error.field });
    });
    return router;
}

module.exports = { createNativeProgramRouter };
