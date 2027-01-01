const express = require('express');
const multer = require('multer');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { conflictSql, withNativeChair } = require('../services/nativeAccess');
const { eligibleSql, memberSql, conferenceSql } = require('../services/nativeProgram');
const { ownReviewPendingSql } = require('../services/nativeDecisions');
const { validPdf } = require('./nativeSubmissionRoutes');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { uuid } = require('../utils/patterns');

const { paperUploads } = require('../utils/slots');

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 1, fieldSize: 100, parts: 2 }
}).single('file');
const paperSql = `SELECT s.id AS submission_id, s.track, r.title, ${eligibleSql('s.id')} AS eligible, s.author_id = $2 AS can_upload,
        ARRAY(SELECT jsonb_build_object('version', f.version, 'uploaded_at', f.uploaded_at) FROM native_camera_ready f
            WHERE f.submission_id = s.id ORDER BY f.version DESC) AS versions
    FROM native_submission s JOIN LATERAL (SELECT title FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
    WHERE s.draft_id = $1`;
// A released acceptance is a decision, so a chair who still has to review the paper does not see it.
const chairSql = `${eligibleSql('s.id')} AND NOT ${conflictSql('s')} AND NOT ${ownReviewPendingSql}`;
const ownSql = `(s.author_id = $2 OR EXISTS (SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id AND c.account_id = $2))`;

// Camera-ready files (P6-03) and attendee registration (P6-04).
function createNativeOperationsRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = requireVerifiedEmail;
    const chairRoute = [requireCreatorMfa, verifiedRoute];

    // Runs the callback for someone who belongs to the conference.
    const withMember = (req, callback) => db.withTransaction(async client => {
        const { draftId } = req.params;
        if (!uuid.test(draftId)) throw new NotFoundError('Conference not found');
        const { rowCount } = await client.query(`SELECT 1 ${conferenceSql} WHERE p.draft_id = $2 AND ${memberSql}`, [req.user.sub, draftId]);
        if (!rowCount) throw new NotFoundError('Conference not found');
        return callback(client, draftId);
    });
    async function sendFile(client, res, req, accessSql, params) {
        const { submissionId } = req.params;
        const version = Number(req.params.version);
        if (!uuid.test(submissionId) || !Number.isInteger(version) || version < 1 || version > 2147483647) throw new NotFoundError('File not found');
        const { rows: [file] } = await client.query(`SELECT f.content FROM native_camera_ready f JOIN native_submission s ON s.id = f.submission_id
            WHERE s.draft_id = $1 AND ${accessSql} AND s.id = $${params.length + 1} AND f.version = $${params.length + 2}`, [...params, submissionId, version]);
        if (!file) throw new NotFoundError('File not found');
        res.type('application/pdf').attachment('camera-ready.pdf').send(file.content);
    }

    router.get('/native-operations', verifiedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT p.draft_id, p.name, p.year, (d.lead_user_id = $1 OR EXISTS (SELECT 1 FROM native_chair_invitation i
                WHERE i.draft_id = p.draft_id AND i.accepted_by = $1 AND i.status = 'accepted')) AS is_chair
            ${conferenceSql} WHERE ${memberSql} ORDER BY p.name, p.year`, [req.user.sub]);
        res.json(rows);
    }));

    router.get('/native-camera-ready/:draftId', verifiedRoute, asyncHandler(async (req, res) => {
        res.json(await withMember(req, async (client, draftId) => {
            const { rows } = await client.query(`SELECT * FROM (${paperSql} AND ${ownSql}) paper
                WHERE eligible OR cardinality(versions) > 0 ORDER BY title, submission_id`, [draftId, req.user.sub]);
            return rows;
        }));
    }));
    router.get('/native-camera-ready/:draftId/:submissionId/:version', verifiedRoute, asyncHandler((req, res) =>
        withMember(req, (client, draftId) => sendFile(client, res, req, ownSql, [draftId, req.user.sub]))));
    router.post('/native-camera-ready/:draftId/:submissionId', verifiedRoute, paperUploads, upload, asyncHandler(async (req, res) => {
        const { submissionId } = req.params;
        if (!uuid.test(submissionId)) throw new NotFoundError('Accepted paper not found');
        if (!/^\d{1,9}$/.test(req.body?.version ?? '')) throw new ValidationError('Provide the current camera-ready version.');
        if (req.file?.mimetype !== 'application/pdf' || !validPdf(req.file.buffer)) throw new ValidationError('Upload a PDF of up to 10 MiB.');
        res.status(201).json(await withMember(req, async (client, draftId) => {
            const { rowCount } = await client.query(`SELECT 1 FROM native_submission s WHERE s.id = $1 AND s.draft_id = $2 AND s.author_id = $3
                AND ${eligibleSql('s.id')} FOR UPDATE OF s`, [submissionId, draftId, req.user.sub]);
            if (!rowCount) throw new NotFoundError('Accepted paper not found');
            const { rows: [current] } = await client.query('SELECT COALESCE(max(version), 0) AS version FROM native_camera_ready WHERE submission_id = $1', [submissionId]);
            if (current.version !== Number(req.body.version)) throw new AppError('A newer version was uploaded. Reload before uploading again.', 409);
            if (current.version >= 50) throw new AppError('A paper can have at most 50 final versions.', 409);
            const { rows: [saved] } = await client.query(`INSERT INTO native_camera_ready (submission_id, version, content, uploaded_by)
                VALUES ($1, $2, $3, $4) RETURNING version, uploaded_at`, [submissionId, current.version + 1, req.file.buffer, req.user.sub]);
            return saved;
        }));
    }));

    router.get('/native-chair/:draftId/camera-ready', ...chairRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async (client, draftId) => {
            const { rows } = await client.query(`${paperSql} AND ${chairSql} ORDER BY r.title, s.id`,
                [draftId, req.user.sub, req.verifiedEmail]);
            return rows.map(({ can_upload: _own, ...row }) => row);
        }));
    }));
    router.get('/native-chair/:draftId/camera-ready/:submissionId/:version', ...chairRoute, asyncHandler((req, res) =>
        withNativeChair(req, (client, draftId) => sendFile(client, res, req, chairSql,
            [draftId, req.user.sub, req.verifiedEmail]))));

    // Locking the setting makes the count and the new registration one step, so the last place goes once.
    async function readRegistration(client, draftId, lock = '') {
        const { rows: [setting] } = await client.query(`SELECT capacity, is_open FROM native_registration_setting WHERE draft_id = $1 ${lock}`, [draftId]);
        const { rows: [{ count }] } = await client.query('SELECT count(*)::int AS count FROM native_registration WHERE draft_id = $1 AND cancelled_at IS NULL', [draftId]);
        return { capacity: setting?.capacity ?? null, is_open: setting?.is_open ?? false, count };
    }
    async function ownRegistration(client, draftId, account) {
        const { is_open: isOpen, capacity, count } = await readRegistration(client, draftId);
        const { rows: [mine] } = await client.query(`SELECT name, email, registered_at FROM native_registration
            WHERE draft_id = $1 AND account_id = $2 AND cancelled_at IS NULL`, [draftId, account]);
        return { is_open: isOpen, full: capacity !== null && count >= capacity, mine: mine ?? null };
    }
    router.route('/native-registration/:draftId')
        .get(verifiedRoute, asyncHandler(async (req, res) => {
            res.json(await withMember(req, (client, draftId) => ownRegistration(client, draftId, req.user.sub)));
        }))
        .post(verifiedRoute, asyncHandler(async (req, res) => {
            const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
            if (!name || name.length > 160 || name.includes('\0')) throw new ValidationError('Enter your name, up to 160 characters.');
            res.status(201).json(await withMember(req, async (client, draftId) => {
                const { is_open: isOpen, capacity, count } = await readRegistration(client, draftId, 'FOR UPDATE');
                const { mine } = await ownRegistration(client, draftId, req.user.sub);
                if (mine) throw new AppError('You are already registered.', 409);
                if (!isOpen) throw new AppError('Registration is closed.', 409);
                if (count >= capacity) throw new AppError('This conference is full.', 409);
                await client.query('INSERT INTO native_registration (draft_id, account_id, email, name) VALUES ($1, $2, $3, $4)',
                    [draftId, req.user.sub, req.verifiedEmail, name]);
                return ownRegistration(client, draftId, req.user.sub);
            }));
        }))
        .delete(verifiedRoute, asyncHandler(async (req, res) => {
            await withMember(req, async (client, draftId) => {
                const { rowCount } = await client.query(`UPDATE native_registration SET cancelled_at = clock_timestamp()
                    WHERE draft_id = $1 AND account_id = $2 AND cancelled_at IS NULL`, [draftId, req.user.sub]);
                if (!rowCount) throw new NotFoundError('You are not registered.');
            });
            res.status(204).end();
        }));

    async function chairRegistration(client, draftId) {
        const { rows: attendees } = await client.query(`SELECT name, email, registered_at FROM native_registration
            WHERE draft_id = $1 AND cancelled_at IS NULL ORDER BY registered_at, id`, [draftId]);
        return { ...await readRegistration(client, draftId), attendees };
    }
    router.route('/native-chair/:draftId/registration')
        .get(...chairRoute, asyncHandler(async (req, res) => {
            res.json(await withNativeChair(req, chairRegistration));
        }))
        .put(...chairRoute, asyncHandler(async (req, res) => {
            const { capacity, isOpen } = req.body ?? {};
            if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000 || typeof isOpen !== 'boolean') {
                throw new ValidationError('Enter a capacity from 1 to 100000 and whether registration is open.');
            }
            res.json(await withNativeChair(req, async (client, draftId) => {
                await client.query(`INSERT INTO native_registration_setting (draft_id, capacity, is_open, updated_by) VALUES ($1, $2, $3, $4)
                    ON CONFLICT (draft_id) DO UPDATE SET capacity = $2, is_open = $3, updated_by = $4, updated_at = clock_timestamp()`,
                [draftId, capacity, isOpen, req.user.sub]);
                const saved = await chairRegistration(client, draftId);
                if (saved.count > capacity) throw new AppError(`${saved.count} people are already registered. The capacity cannot be lower.`, 409);
                return saved;
            }));
        }));
    return router;
}

module.exports = { createNativeOperationsRouter };
