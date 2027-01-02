const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { renderNotification } = require('../services/notificationTemplates');
const { resolveWorkspace } = require('../services/workspaceService');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { emailSettings, sendEmail } = require('../utils/emailSender');
const { uuid } = require('../utils/patterns');

// The accounts that decide about new customers, as IDs of the sign-in service.
const isOperator = userId => (process.env.CONFQUAL_OPERATORS ?? '').split(',').map(id => id.trim().toLowerCase()).includes(userId.toLowerCase());

function text(value, label, limit, required = true) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if ((required && !trimmed) || trimmed.length > limit) throw new ValidationError(`${label}: enter ${required ? 'between 1 and' : 'at most'} ${limit} characters.`);
    return trimmed;
}

// Asking to run conferences, and deciding about it. Approval creates an empty workspace, nothing else.
function createAccessRequestRouter({ send = sendEmail } = {}) {
    const router = express.Router();
    router.use(requireVerifiedEmail);

    const notify = async (to, template, variables = {}) => {
        const settings = emailSettings();
        if (!settings || !to) return false;
        const { subject, body } = renderNotification(template, { ...variables, sign_in_link: settings.url });
        return await send({ to, subject, text: body }, settings) === 'sent';
    };

    router.get('/own', asyncHandler(async (req, res) => {
        const { rows: [request] } = await db.query(`SELECT status, created_at, decided_at FROM access_request
            WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [req.user.sub]);
        res.json({ request: request ?? null, operator: isOperator(req.user.sub) });
    }));

    router.post('/', asyncHandler(async (req, res) => {
        const { name, organisation, message } = req.body ?? {};
        const values = [text(name, 'Your name', 120), text(organisation, 'University or organisation', 160), text(message, 'Message', 1000, false)];
        const { rows: [{ recent, member }] } = await db.query(`SELECT
            (SELECT count(*)::int FROM access_request WHERE user_id = $1 AND created_at > clock_timestamp() - INTERVAL '30 days') AS recent,
            EXISTS (SELECT 1 FROM workspace_member WHERE user_id = $1) AS member`, [req.user.sub]);
        if (member) throw new AppError('This account can already create conferences.', 409);
        if (recent >= 3) throw new AppError('You have asked several times already. Please wait for an answer.', 429);
        const { rows: [request] } = await db.query(`INSERT INTO access_request (user_id, email, name, organisation, message)
            VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING status, created_at`, [req.user.sub, req.verifiedEmail, ...values]);
        if (!request) throw new AppError('Your request is already waiting for an answer.', 409);
        void notify(process.env.CONFQUAL_OPERATOR_EMAIL, 'access_requested').catch(() => {});
        res.status(201).json({ request });
    }));

    // Everybody else gets the answer of an address that does not exist.
    router.use((req, _res, next) => next(isOperator(req.user.sub) ? undefined : new NotFoundError('API endpoint not found')));

    router.get('/', asyncHandler(async (_req, res) => {
        const { rows } = await db.query(`SELECT id, email, name, organisation, message, status, created_at, decided_at
            FROM access_request ORDER BY status = 'pending' DESC, created_at DESC LIMIT 200`);
        res.json(rows);
    }));

    router.post('/:id/:decision', asyncHandler(async (req, res) => {
        const { id, decision } = req.params;
        const status = { approve: 'approved', decline: 'declined' }[decision];
        if (!status || !uuid.test(id)) throw new NotFoundError('Request not found');
        const request = await db.withTransaction(async client => {
            const { rows: [decided] } = await client.query(`UPDATE access_request SET status = $2, decided_by = $3, decided_at = clock_timestamp()
                WHERE id = $1 AND status = 'pending' RETURNING user_id, email`, [id, status, req.user.sub]);
            if (!decided) throw new AppError('This request was already decided.', 409);
            if (status === 'approved') await resolveWorkspace({ sub: decided.user_id, email: decided.email });
            return decided;
        });
        const emailed = status === 'approved' && await notify(request.email, 'access_approved').catch(() => false);
        res.json({ status, emailed });
    }));

    return router;
}

module.exports = { createAccessRequestRouter };
