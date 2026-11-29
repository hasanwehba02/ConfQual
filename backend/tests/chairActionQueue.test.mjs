import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const db = require('../config/database');
const actionQueue = require('../services/actionQueueService');
const alertRules = require('../services/alertRuleService');
const { getAlerts } = require('../services/analytics/alertService');
const { requireRole } = require('../middleware/auth');

const canRun = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS === 'true' && Boolean(process.env.DATABASE_URL);

function checkRole(role, allowed) {
    let nextCalled = false;
    let statusCode = 200;
    let body;
    requireRole('admin', 'chair')(
        { user: { sub: randomUUID() }, workspaceRole: role },
        {
            status(code) { statusCode = code; return this; },
            json(value) { body = value; return this; }
        },
        () => { nextCalled = true; }
    );
    assert.equal(nextCalled, allowed);
    if (!allowed) {
        assert.equal(statusCode, 403);
        assert.equal(body.error, 'Forbidden');
    }
}

test('P2-05 chair rules and action queue preserve history and permissions', { skip: !canRun }, async () => {
    const workspaceId = randomUUID();
    const adminId = randomUUID();
    const chairId = randomUUID();
    const otherChairId = randomUUID();
    const viewerId = randomUUID();

    checkRole('viewer', false);
    checkRole('chair', true);
    checkRole('admin', true);

    await db.query(
        `INSERT INTO workspace (id, name) VALUES ($1, $2)`,
        [workspaceId, `P2-05 ${workspaceId}`]
    );
    await db.query(
        `INSERT INTO workspace_member (workspace_id, user_id, role)
         VALUES ($1,$2,'admin'), ($1,$3,'chair'), ($1,$4,'chair'), ($1,$5,'viewer')`,
        [workspaceId, adminId, chairId, otherChairId, viewerId]
    );

    try {
        await db.withWorkspace(workspaceId, async () => {
            const { rows: seriesRows } = await db.query(
                `INSERT INTO conference_series (name, acronym)
                 VALUES ($1, 'P205') RETURNING id`,
                [`P2-05 ${workspaceId}`]
            );
            const { rows: editionRows } = await db.query(
                `INSERT INTO edition (conference_id, year)
                 VALUES ($1, 2099) RETURNING id`,
                [seriesRows[0].id]
            );
            const editionId = editionRows[0].id;

            const initial = await alertRules.listRules(editionId);
            assert.equal(initial.length > 0, true);
            await alertRules.updateRules(editionId, [{
                key: 'paper.high_spread_min', value: 0, enabled: true
            }], chairId);
            await assert.rejects(
                alertRules.updateRules(editionId, [{
                    key: 'paper.high_spread_min', value: -0.1, enabled: true
                }], chairId),
                /between 0 and 20/
            );

            const prefetched = {
                coiViolations: [],
                papers: [{ external_submission_id: 9, score_spread: 3, total_comments: 0 }],
                mismatches: { totalMismatches: 0, details: [] },
                missingMetareviews: [],
                reviewers: [],
                sentimentMismatches: []
            };
            const beforeDisable = await getAlerts(prefetched, editionId, { is_anonymized: false });
            assert.equal(beforeDisable.some(alert => alert.category === 'DISCUSSION'), true);

            await alertRules.updateRules(editionId, [{
                key: 'paper.high_spread_min', value: 0, enabled: false
            }], adminId);
            const refreshed = await alertRules.listRules(editionId);
            assert.equal(refreshed.find(rule => rule.key === 'paper.high_spread_min').enabled, false);
            const afterDisable = await getAlerts(prefetched, editionId, { is_anonymized: false });
            assert.equal(afterDisable.some(alert => alert.category === 'DISCUSSION'), false);

            const ruleHistory = await alertRules.listHistory(editionId);
            assert.equal(ruleHistory.length, 2);
            assert.equal(ruleHistory[0].actorUserId, adminId);
            assert.equal(ruleHistory[0].oldEnabled, true);
            assert.equal(ruleHistory[0].newEnabled, false);

            const baseAlert = {
                severity: 'HIGH',
                category: 'INTEGRITY',
                title: '1 Sentiment/Score Mismatch Detected',
                customTitle: 'Sentiment Mismatches',
                message: 'Review evidence conflicts with its score.',
                action: 'Inspect review.',
                affectedIds: [44],
                evidenceIds: ['review:1001'],
                target: 'tab-papers',
                filterKey: 'paper',
                emailContext: { recipients: [{ id: 77 }] }
            };
            const firstSync = await actionQueue.syncCurrentAlerts(editionId, [baseAlert]);
            const firstId = firstSync[0].actionItem.id;
            assert.equal(firstSync[0].actionItem.status, 'open');

            const assignees = await actionQueue.listAssignees(chairId);
            assert.equal(assignees.some(item => item.userId === viewerId), false);
            assert.equal(assignees.some(item => item.userId === otherChairId), true);
            assert.equal(assignees.find(item => item.userId === chairId).isCurrentUser, true);

            const assigned = await actionQueue.transition(firstId, 'assign', {
                actorUserId: chairId,
                assigneeUserId: otherChairId
            });
            assert.equal(assigned.status, 'assigned');
            assert.equal(assigned.assigneeUserId, otherChairId);
            await assert.rejects(
                actionQueue.transition(firstId, 'assign', {
                    actorUserId: chairId,
                    assigneeUserId: viewerId
                }),
                /chair or administrator/
            );

            const resolved = await actionQueue.transition(firstId, 'resolve', { actorUserId: otherChairId });
            assert.equal(resolved.status, 'resolved');
            const stableSync = await actionQueue.syncCurrentAlerts(editionId, [baseAlert]);
            assert.equal(stableSync[0].actionItem.id, firstId);
            assert.equal(stableSync[0].actionItem.status, 'resolved');

            const reopened = await actionQueue.transition(firstId, 'reopen', { actorUserId: chairId });
            assert.equal(reopened.status, 'assigned');
            await actionQueue.transition(firstId, 'resolve', { actorUserId: chairId });

            const changedEvidence = { ...baseAlert, evidenceIds: ['review:1002'] };
            const changedSync = await actionQueue.syncCurrentAlerts(editionId, [changedEvidence]);
            assert.notEqual(changedSync[0].actionItem.id, firstId);
            assert.equal(changedSync[0].actionItem.status, 'open');

            const firstHistory = await actionQueue.getHistory(firstId);
            assert.deepEqual(
                firstHistory.events.map(event => event.type),
                ['detected', 'assigned', 'resolved', 'reopened', 'resolved', 'cleared']
            );

            const secondId = changedSync[0].actionItem.id;
            await actionQueue.syncCurrentAlerts(editionId, []);
            const returnedSync = await actionQueue.syncCurrentAlerts(editionId, [changedEvidence]);
            assert.notEqual(returnedSync[0].actionItem.id, secondId);
            assert.equal(returnedSync[0].actionItem.status, 'open');
        });
    } finally {
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
    }
});
