const express = require('express');
const { requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { ValidationError } = require('../utils/appError');
const { getSentimentStatus, requestSentiment, setSentimentEnabled } = require('../services/sentimentJobs');

const router = express.Router();
const chairsOnly = requireRole('admin', 'chair');

function editionId(req) {
    const value = Number(req.query.conferenceId);
    if (!Number.isInteger(value) || value <= 0 || value > 2147483647) throw new ValidationError('Choose a valid conference edition');
    return value;
}

router.get('/', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.supportAccess || !['admin', 'chair'].includes(req.workspaceRole)) return res.json({ permitted: false });
    res.json({ permitted: true, ...await getSentimentStatus(editionId(req)) });
}));

router.put('/', chairsOnly, asyncHandler(async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') throw new ValidationError('Choose whether to enable local sentiment analysis');
    res.json({ permitted: true, ...await setSentimentEnabled(editionId(req), req.body.enabled) });
}));

router.post('/retry', chairsOnly, asyncHandler(async (req, res) => {
    res.status(202).json({ permitted: true, ...await requestSentiment(editionId(req), { retry: true }) });
}));

module.exports = router;
