const { createHash } = require('node:crypto');
const express = require('express');
const multer = require('multer');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates, evaluateTrackPolicy } = require('../services/trackPolicy');
const { pdfNamesAuthor } = require('../utils/pdfAuthor');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { emailPattern, uuid } = require('../utils/patterns');
const { paperUploads } = require('../utils/slots');
const { readPublishedTrack } = require('../services/conferenceDraft');

// Every version is kept, so the number of them needs an end.
const MAX_FILES = 50;
const upload = multer({
    storage: multer.memoryStorage(),
    preservePath: true,
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 1, fieldSize: 64 * 1024, parts: 2 }
}).single('file');
const summary = `s.id, s.draft_id, s.track, s.policy_version,
    r.version, r.status, r.title, r.abstract, r.coauthors, r.author_email,
    r.accepted_at, r.request_id, r.receipt_id, r.file_id`;
const latest = `JOIN LATERAL (SELECT * FROM native_submission_revision
    WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true`;
const submissionPath = '/:draftId/tracks/:track/submissions';
const itemPath = `${submissionPath}/:submissionId`;

function getBody(req) {
    if (!req.is('multipart/form-data')) return req.body;
    try {
        return JSON.parse(req.body.submission);
    } catch {
        throw new ValidationError('Provide submission metadata as JSON.');
    }
}

function validPdf(buffer) {
    if (!/^%PDF-[12]\.[0-9](?:\r|\n)/.test(buffer.subarray(0, 12).toString('latin1'))) return false;
    const tail = buffer.subarray(-1024).toString('latin1');
    const trailer = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
    if (!trailer) return false;
    const xref = Number(trailer[1]);
    if (!Number.isSafeInteger(xref) || xref <= 0 || xref >= buffer.length) return false;
    const target = buffer.subarray(xref, xref + 4096).toString('latin1');
    return /^xref\s+\d+\s+\d+/.test(target) ||
        /^\d+\s+\d+\s+obj\s*<<[\s\S]*?\/Type\s*\/XRef\b/.test(target);
}

function readRequest(req, operation) {
    const body = getBody(req);
    const idKey = operation === 'create' ? 'submissionId' : 'requestId';
    const allowed = [idKey, ...(operation === 'create' ? [] : ['version']),
        ...(operation === 'withdraw' ? [] : ['title', 'abstract', 'coauthors'])];
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !allowed.includes(key)) ||
        typeof body[idKey] !== 'string' || !uuid.test(body[idKey])) {
        throw new ValidationError('Provide valid submission fields and a request ID.');
    }
    const requestId = body[idKey].toLowerCase();
    const version = operation === 'create' ? 0 : body.version;
    if (!Number.isInteger(version) || version < 0 || version >= 2147483647 ||
        (operation !== 'create' && version === 0)) {
        throw new ValidationError('Provide the current submission revision.');
    }
    let metadata = null;
    if (operation !== 'withdraw') {
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const abstract = typeof body.abstract === 'string' ? body.abstract.trim() : '';
        if (!title || title.length > 300 || title.includes('\0') || !abstract || abstract.length > 10000 || abstract.includes('\0') ||
            !Array.isArray(body.coauthors) || body.coauthors.length > 50) {
            throw new ValidationError('Provide a title, abstract, and up to 50 coauthors.');
        }
        const emails = new Set([req.verifiedEmail]);
        const coauthors = body.coauthors.map(coauthor => {
            const name = typeof coauthor?.name === 'string' ? coauthor.name.trim() : '';
            const email = typeof coauthor?.email === 'string' ? coauthor.email.trim().toLowerCase() : '';
            if (!name || name.length > 160 || name.includes('\0') || email.length > 254 || email.includes('\0') || !emailPattern.test(email) || emails.has(email) ||
                Object.keys(coauthor).some(key => key !== 'name' && key !== 'email')) {
                throw new ValidationError('Each coauthor needs a name and a unique email address.');
            }
            emails.add(email);
            return { name, email };
        });
        metadata = { title, abstract, coauthors };
    }
    const file = req.file;
    if (file && (operation === 'withdraw' || req.params.track !== 'research' ||
        file.mimetype !== 'application/pdf' || !/^[^/\\]+\.pdf$/i.test(file.originalname) ||
        Array.from(file.originalname).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
        file.originalname.length > 255 || !validPdf(file.buffer))) {
        throw new ValidationError('Upload a PDF with a safe filename, up to 10 MiB.');
    }
    const fileHash = file ? createHash('sha256').update(file.buffer).digest('hex') : null;
    const requestHash = createHash('sha256')
        .update(JSON.stringify({ operation, version, metadata, fileHash })).digest('hex');
    return { requestId, version, metadata, file, requestHash };
}

function checkScope(req) {
    const { draftId, track, submissionId } = req.params;
    if (!uuid.test(draftId) || !Object.hasOwn(trackTemplates, track) || (submissionId && !uuid.test(submissionId))) {
        throw new NotFoundError('Submission not found');
    }
}

async function lockSubmission(client, req) {
    const { draftId, track, submissionId } = req.params;
    const { rows: [submission] } = await client.query(`SELECT * FROM native_submission
        WHERE id = $1 AND draft_id = $2 AND track = $3 FOR UPDATE`, [submissionId, draftId, track]);
    if (!submission) throw new NotFoundError('Submission not found');
    return submission;
}

async function readRevisions(client, id) {
    const { rows } = await client.query(`SELECT ${summary}
        FROM native_submission s JOIN native_submission_revision r ON r.submission_id = s.id
        WHERE s.id = $1 ORDER BY r.version DESC`, [id]);
    return rows;
}

async function accessFor(client, submission, actor) {
    if (submission.author_id === actor) return 'owner';
    const { rowCount } = await client.query(`SELECT 1 FROM native_submission_coauthor
        WHERE submission_id = $1 AND account_id = $2`, [submission.id, actor]);
    if (rowCount) return 'coauthor';
    throw new NotFoundError('Submission not found');
}

async function retryRevision(client, submission, request) {
    const { rows: [existing] } = await client.query(`SELECT ${summary}, r.request_hash
        FROM native_submission s JOIN native_submission_revision r ON r.submission_id = s.id
        WHERE s.id = $1 AND r.request_id = $2`, [submission.id, request.requestId]);
    if (!existing) return null;
    const { request_hash: hash, ...receipt } = existing;
    if (hash !== request.requestHash) throw new AppError('This request ID was already used with different submission data.', 409);
    return receipt;
}

function createNativeSubmissionRouter() {
    const router = express.Router();
    router.use(requireVerifiedEmail);

    // The submission link of a conference. The chair gives it to authors, and nobody else sees the conference.
    router.post('/:draftId/join', asyncHandler(async (req, res) => {
        const { draftId } = req.params;
        if (!uuid.test(draftId)) throw new NotFoundError('This submission link is not valid.');
        const { rows: [conference] } = await db.query(`SELECT p.draft_id, p.name, p.year FROM conference_publication p
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE p.draft_id = $1 AND NOT EXISTS (SELECT 1 FROM native_conference_archive a WHERE a.draft_id = p.draft_id AND a.reopened_at IS NULL)`, [draftId]);
        if (!conference) throw new NotFoundError('This submission link is not valid.');
        await db.query('INSERT INTO native_conference_author (draft_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [draftId, req.user.sub]);
        res.json(conference);
    }));

    router.get('/tracks', asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT p.draft_id, p.name, p.year, d.website, d.place, d.contact_email,
            d.starts_on::text, d.ends_on::text, t.track, t.version,
            t.deadline, t.time_zone, t.template, clock_timestamp() AS at,
            EXISTS (SELECT 1 FROM native_author_invitation i WHERE i.draft_id = p.draft_id
                AND i.accepted_by = $1 AND i.status = 'accepted') AS invited
            FROM conference_publication p JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN native_published_track t ON t.draft_id = p.draft_id
            WHERE (t.template->>'admission' = 'open' AND EXISTS (SELECT 1 FROM native_conference_author j
                    WHERE j.draft_id = p.draft_id AND j.account_id = $1)) OR EXISTS (SELECT 1 FROM native_author_invitation i
                WHERE i.draft_id = p.draft_id AND i.accepted_by = $1 AND i.status = 'accepted') OR
                EXISTS (SELECT 1 FROM native_submission s WHERE s.draft_id = p.draft_id AND s.track = t.track
                    AND (s.author_id = $1 OR EXISTS (SELECT 1 FROM native_submission_coauthor c
                        WHERE c.submission_id = s.id AND c.account_id = $1)))
            ORDER BY p.name, p.year, t.track`, [req.user.sub]);
        res.json(rows.map(({ at, invited, ...policy }) => ({ ...policy, ...evaluateTrackPolicy(policy, {
            actor: 'author', at, invited
        }) })));
    }));

    router.get(submissionPath, asyncHandler(async (req, res) => {
        checkScope(req);
        const { draftId, track } = req.params;
        const { rows } = await db.query(`SELECT ${summary},
            CASE WHEN s.author_id = $3 THEN 'owner' ELSE 'coauthor' END AS access
            FROM native_submission s ${latest}
            WHERE s.draft_id = $1 AND s.track = $2 AND (s.author_id = $3 OR EXISTS (
                SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id AND c.account_id = $3))
            ORDER BY r.accepted_at DESC, s.id`, [draftId, track, req.user.sub]);
        res.json(rows);
    }));

    router.get(itemPath, asyncHandler(async (req, res) => {
        checkScope(req);
        res.json(await db.withTransaction(async client => {
            const submission = await lockSubmission(client, req);
            const access = await accessFor(client, submission, req.user.sub);
            const history = await readRevisions(client, submission.id);
            return { ...history[0], access, revisions: access === 'owner' ? history : history.slice(0, 1) };
        }));
    }));

    async function mutate(req, res, operation) {
        checkScope(req);
        const request = readRequest(req, operation);
        const { draftId, track } = req.params;
        const result = await db.withTransaction(async client => {
            const policy = await readPublishedTrack(client, draftId, track);
            let created = false;
            if (operation === 'create') {
                req.params.submissionId = request.requestId;
                const { rowCount } = await client.query(`INSERT INTO native_submission
                    (id, draft_id, track, policy_version, author_id) VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT DO NOTHING`, [request.requestId, draftId, track, policy.version, req.user.sub]);
                created = rowCount > 0;
            }
            const submission = await lockSubmission(client, req);
            if (submission.author_id !== req.user.sub) throw new NotFoundError('Submission not found');
            const existing = await retryRevision(client, submission, request);
            if (existing) return { receipt: existing, created: false, anonymous: policy.template.anonymous };
            const [current] = await readRevisions(client, submission.id);
            if ((!created && operation === 'create') || current?.status === 'withdrawn' ||
                (current?.version ?? 0) !== request.version || policy.version !== submission.policy_version) {
                throw new AppError('Submission changed. Reload the latest revision.', 409);
            }
            const { rowCount } = await client.query(`SELECT 1 FROM native_author_invitation
                WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted' FOR SHARE`, [draftId, req.user.sub]);
            const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS at');
            const decision = evaluateTrackPolicy(policy, { actor: 'author', at: clock.at, invited: rowCount > 0 });
            if (!decision.allowed) throw new AppError(decision.reason === 'invitation_required'
                ? 'An accepted author invitation is required.' : 'The submission deadline has passed.', 409);
            let fileId = current?.file_id ?? null;
            if (policy.template.form !== 'short_abstract' && !fileId && !request.file) {
                throw new ValidationError('A PDF is required for Research Papers.');
            }
            if (request.file) {
                const { rows: [{ files }] } = await client.query('SELECT count(*)::int AS files FROM native_submission_file WHERE submission_id = $1', [submission.id]);
                if (files >= MAX_FILES) throw new AppError(`A paper can have at most ${MAX_FILES} uploaded PDF versions. You can still change its text.`, 409);
                const { rows: [file] } = await client.query(`INSERT INTO native_submission_file
                    (submission_id, content) VALUES ($1, $2) RETURNING id`, [submission.id, request.file.buffer]);
                fileId = file.id;
            }
            const metadata = request.metadata ?? current;
            const status = operation === 'withdraw' ? 'withdrawn' : 'submitted';
            await client.query(`INSERT INTO native_submission_revision
                (submission_id, version, request_id, request_hash, accepted_at, status,
                 author_email, title, abstract, coauthors, file_id)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [submission.id, request.version + 1, request.requestId, request.requestHash, clock.at, status,
                req.verifiedEmail, metadata.title, metadata.abstract, JSON.stringify(metadata.coauthors), fileId]);
            await client.query(`DELETE FROM native_submission_coauthor WHERE submission_id = $1
                AND ($2 = 'withdrawn' OR email <> ALL($3::text[]))`,
            [submission.id, status, metadata.coauthors.map(coauthor => coauthor.email)]);
            const [receipt] = await readRevisions(client, submission.id);
            return { receipt, created, anonymous: policy.template.anonymous };
        });
        const pdfNamesYou = Boolean(result.anonymous && request.file && pdfNamesAuthor(request.file.buffer));
        res.status(result.created ? 201 : 200).json({ ...result.receipt, access: 'owner', pdf_names_author: pdfNamesYou });
    }

    router.post(submissionPath, paperUploads, upload, asyncHandler((req, res) => mutate(req, res, 'create')));
    router.put(itemPath, paperUploads, upload, asyncHandler((req, res) => mutate(req, res, 'edit')));
    router.post(`${itemPath}/withdraw`, asyncHandler((req, res) => mutate(req, res, 'withdraw')));

    router.get(`${itemPath}/revisions/:version/file`, asyncHandler(async (req, res) => {
        checkScope(req);
        const version = Number(req.params.version);
        if (!Number.isInteger(version) || version < 1 || version > 2147483647) throw new NotFoundError('File not found');
        const content = await db.withTransaction(async client => {
            const submission = await lockSubmission(client, req);
            await accessFor(client, submission, req.user.sub);
            const { rows: [file] } = await client.query(`SELECT f.content FROM native_submission s ${latest}
                JOIN native_submission_file f ON f.id = r.file_id AND f.submission_id = s.id
                WHERE s.id = $1 AND r.version = $2 AND r.status = 'submitted'`, [submission.id, version]);
            if (!file) throw new NotFoundError('File not found');
            return file.content;
        });
        res.type('application/pdf').attachment('submission.pdf').send(content);
    }));

    router.get('/coauthor-claims', asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT s.id AS submission_id, s.draft_id, s.track, p.name, p.year
            FROM native_submission s ${latest} JOIN conference_publication p ON p.draft_id = s.draft_id
            WHERE r.status = 'submitted' AND s.author_id <> $1 AND r.coauthors @> $2::jsonb
                AND NOT EXISTS (SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id
                    AND (c.email = $3 OR c.account_id = $1))
            ORDER BY p.name, p.year, s.id`, [req.user.sub, JSON.stringify([{ email: req.verifiedEmail }]), req.verifiedEmail]);
        res.json(rows);
    }));

    router.post(`${itemPath}/coauthor-claim`, asyncHandler(async (req, res) => {
        checkScope(req);
        await db.withTransaction(async client => {
            const submission = await lockSubmission(client, req);
            const [current] = await readRevisions(client, submission.id);
            if (submission.author_id === req.user.sub || current?.status !== 'submitted' ||
                !current.coauthors.some(coauthor => coauthor.email === req.verifiedEmail)) {
                throw new NotFoundError('Coauthor claim not found');
            }
            const { rowCount } = await client.query(`INSERT INTO native_submission_coauthor (submission_id, email, account_id)
                VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [submission.id, req.verifiedEmail, req.user.sub]);
            if (!rowCount) throw new AppError('This coauthor claim has already been accepted.', 409);
            await client.query(`INSERT INTO native_submission_conflict (submission_id, account_id)
                VALUES ($1, $2) ON CONFLICT DO NOTHING`, [submission.id, req.user.sub]);
        });
        res.status(204).end();
    }));
    return router;
}

module.exports = { createNativeSubmissionRouter, validPdf };
