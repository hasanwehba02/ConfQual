import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import activationModule from '../services/activationProofService.js';

const { createActivationProofService } = activationModule;
const scopeId = randomUUID();
const issuerUserId = randomUUID();
const subjectUserId = randomUUID();
const otherSubjectId = randomUUID();
const factorId = randomUUID();
const sessionId = randomUUID();
const otherSessionId = randomUUID();
const otherFactorId = randomUUID();
const email = 'reviewer@example.test';

function fakeDatabase() {
    const proofs = [];
    const factors = [];
    const queries = [];
    const client = {
        async query(sql, params) {
            const normalized = sql.replace(/\s+/g, ' ').trim();
            queries.push({ sql: normalized, params });
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET revoked_at') && normalized.includes('claimed_by = $1')) {
                const matched = proofs.filter(row => !row.completed_at && !row.revoked_at &&
                    (row.claimed_by === params[0] || row.recipient_email === params[1]));
                for (const row of matched) row.revoked_at = new Date();
                return { rowCount: matched.length, rows: [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET claimed_session_id')) {
                const row = proofs.find(candidate => candidate.id === params[0]);
                row.claimed_session_id = params[1];
                return { rowCount: 1, rows: [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET revoked_at') && params.length === 3) {
                let rowCount = 0;
                for (const row of proofs) {
                    if (row.scope_kind === params[0] && row.scope_id === params[1] &&
                        row.recipient_email === params[2] && !row.completed_at && !row.revoked_at) {
                        row.revoked_at = new Date();
                        rowCount += 1;
                    }
                }
                return { rowCount, rows: [] };
            }
            if (normalized.startsWith('INSERT INTO public.trusted_activation_proof')) {
                const row = {
                    id: randomUUID(), scope_kind: params[0], scope_id: params[1],
                    recipient_email: params[2], issuer_user_id: params[3],
                    proof_digest: params[4], expires_at: params[5], claimed_by: null,
                    claimed_at: null, activation_expires_at: null, completed_factor_id: null,
                    completed_at: null, revoked_at: null, created_at: new Date()
                };
                proofs.push(row);
                return { rowCount: 1, rows: [{ id: row.id }] };
            }
            if (normalized.startsWith('SELECT id, expires_at, claimed_by')) {
                const row = proofs.find(candidate => candidate.scope_kind === params[0] &&
                    candidate.scope_id === params[1] && candidate.recipient_email === params[2] &&
                    Buffer.isBuffer(candidate.proof_digest) && candidate.proof_digest.equals(params[3]));
                return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET claimed_by')) {
                const row = proofs.find(candidate => candidate.id === params[0] &&
                    !candidate.claimed_at && !candidate.completed_at && !candidate.revoked_at);
                if (row) {
                    row.claimed_by = params[1];
                    row.claimed_at = new Date();
                    row.activation_expires_at = params[2];
                    row.claimed_session_id = params[3];
                }
                return { rowCount: row ? 1 : 0, rows: [] };
            }
            if (normalized.startsWith('SELECT id, scope_kind, scope_id, recipient_email')) {
                const selected = proofs.filter(row => row.claimed_by === params[0] && row.claimed_at &&
                    !row.completed_at && !row.revoked_at && row.activation_expires_at > params[1] &&
                    row.claimed_session_id === params[2]);
                return { rowCount: selected.length, rows: selected.map(({ id, scope_kind, scope_id,
                    recipient_email, issuer_user_id, claimed_at, activation_expires_at }) => ({ id,
                    scope_kind, scope_id, recipient_email, issuer_user_id, claimed_at, activation_expires_at })) };
            }
            if (normalized.startsWith('SELECT id, activation_expires_at')) {
                const row = proofs.filter(candidate => candidate.scope_kind === params[0] &&
                    candidate.scope_id === params[1] && candidate.claimed_by === params[2] && !candidate.revoked_at &&
                    candidate.claimed_session_id === params[3])
                    .sort((a, b) => b.created_at - a.created_at)[0];
                return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
            }
            if (normalized.startsWith('SELECT factor_id, activation_proof_id FROM public.trusted_user_factor')) {
                const row = factors.find(candidate => candidate.user_id === params[0] && !candidate.revoked_at);
                return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
            }
            if (normalized.startsWith('INSERT INTO public.trusted_user_factor')) {
                const conflict = factors.some(candidate => candidate.user_id === params[0] && !candidate.revoked_at) ||
                    factors.some(candidate => candidate.activation_proof_id === params[2]);
                if (conflict) return { rowCount: 0, rows: [] };
                factors.push({ id: randomUUID(), user_id: params[0], factor_id: params[1],
                    activation_proof_id: params[2], revoked_at: null, revocation_reason: null });
                return { rowCount: 1, rows: [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET completed_factor_id')) {
                const row = proofs.find(candidate => candidate.id === params[0] &&
                    candidate.claimed_by === params[2] && !candidate.completed_at && !candidate.revoked_at);
                if (row) {
                    row.completed_factor_id = params[1];
                    row.completed_at = new Date();
                }
                return { rowCount: row ? 1 : 0, rows: [] };
            }
            if (normalized.startsWith('SELECT factor_id FROM public.trusted_user_factor')) {
                const row = factors.find(candidate => candidate.user_id === params[0] && !candidate.revoked_at);
                return { rowCount: row ? 1 : 0, rows: row ? [{ factor_id: row.factor_id }] : [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_user_factor SET revoked_at')) {
                const row = factors.find(candidate => candidate.user_id === params[0] && !candidate.revoked_at);
                if (row) {
                    row.revoked_at = new Date();
                    row.revocation_reason = params[1];
                }
                return { rowCount: row ? 1 : 0, rows: [] };
            }
            if (normalized.startsWith('UPDATE public.trusted_activation_proof SET revoked_at')) {
                let rowCount = 0;
                for (const row of proofs) {
                    if (row.scope_kind === params[0] && row.scope_id === params[1] &&
                        !row.completed_at && !row.revoked_at) {
                        row.revoked_at = new Date();
                        rowCount += 1;
                    }
                }
                return { rowCount, rows: [] };
            }
            throw new Error(`Unexpected query: ${normalized}`);
        }
    };
    const database = {
        async withTransaction(callback) { return callback(client); }
    };
    return { database, client, proofs, factors, queries };
}

function setup({ current = new Date('2026-12-25T12:00:00.000Z') } = {}) {
    const fake = fakeDatabase();
    let currentTime = new Date(current);
    let byte = 1;
    const service = createActivationProofService({
        database: fake.database,
        now: () => new Date(currentTime),
        randomBytes(size) { return Buffer.alloc(size, byte++); }
    });
    return { service, ...fake, setNow: value => { currentTime = new Date(value); } };
}

test('issue stores only a SHA-256 digest and returns the high-entropy proof once', async () => {
    const { service, proofs, queries } = setup();
    const issued = await service.issue({
        scopeKind: 'native_reviewer_invitation', scopeId, email: ' Reviewer@Example.Test ',
        issuerUserId, expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });

    assert.match(issued.proof, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(issued.expiresAt.toISOString(), '2026-12-25T13:00:00.000Z');
    assert.equal(proofs.length, 1);
    assert.equal(proofs[0].recipient_email, email);
    assert.equal(proofs[0].issuer_user_id, issuerUserId);
    assert.deepEqual(proofs[0].proof_digest, createHash('sha256').update(Buffer.from(issued.proof, 'base64url')).digest());
    assert.equal(proofs[0].proof_digest.length, 32);
    assert.equal(queries.some(query => query.params.includes(issued.proof)), false);
});

test('replacement revokes the previous uncompleted proof for the same invitation scope', async () => {
    const { service, proofs } = setup();
    const first = await service.issue({
        scopeKind: 'conference_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    const second = await service.issue({
        scopeKind: 'conference_invitation', scopeId, email: ` ${email.toUpperCase()} `, issuerUserId,
        expiresAt: new Date('2026-12-25T12:30:00.000Z')
    });

    assert.notEqual(first.proof, second.proof);
    assert.ok(proofs[0].revoked_at instanceof Date);
    assert.equal(proofs[1].revoked_at, null);
    assert.deepEqual(await service.claim({
        scopeKind: 'conference_invitation', scopeId, email, subjectUserId, sessionId, proof: first.proof
    }), { claimed: false, alreadyClaimed: false, completed: false });
});

test('claim is single-use, resumes for the same subject, and exposes pending work only to that subject', async () => {
    const { service, queries } = setup();
    const issued = await service.issue({
        scopeKind: 'native_chair_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    const input = { scopeKind: 'native_chair_invitation', scopeId, email, proof: issued.proof };

    assert.deepEqual(await service.claim({ ...input, subjectUserId, sessionId }), { claimed: true, alreadyClaimed: false, completed: false });
    assert.deepEqual(await service.claim({ ...input, subjectUserId, sessionId }), { claimed: true, alreadyClaimed: true, completed: false });
    assert.deepEqual(await service.claim({ ...input, subjectUserId: otherSubjectId, sessionId }), { claimed: false, alreadyClaimed: false, completed: false });
    const pending = await service.getPending(subjectUserId, sessionId);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].scope_id, scopeId);
    assert.equal('proof_digest' in pending[0], false);
    assert.equal((await service.getPending(otherSubjectId, sessionId)).length, 0);
    assert.ok(queries.some(query => query.sql.includes('FOR UPDATE')));
});

test('claim rejects wrong proof, scope, recipient, expiry, and revocation', async () => {
    const { service, setNow } = setup();
    const issued = await service.issue({
        scopeKind: 'workspace_provision', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    const input = { scopeKind: 'workspace_provision', scopeId, email, subjectUserId, sessionId, proof: issued.proof };

    assert.deepEqual(await service.claim({ ...input, proof: 'invalid' }), { claimed: false, alreadyClaimed: false, completed: false });
    assert.deepEqual(await service.claim({ ...input, scopeId: randomUUID() }), { claimed: false, alreadyClaimed: false, completed: false });
    assert.deepEqual(await service.claim({ ...input, email: 'other@example.test' }), { claimed: false, alreadyClaimed: false, completed: false });
    setNow(new Date('2026-12-25T14:00:00.000Z'));
    assert.deepEqual(await service.claim(input), { claimed: false, alreadyClaimed: false, completed: false });

    setNow(new Date('2026-12-25T12:00:00.000Z'));
    const revoked = await service.issue({
        scopeKind: 'native_reviewer_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    await service.revokeScope({ scopeKind: 'native_reviewer_invitation', scopeId });
    assert.deepEqual(await service.claim({
        scopeKind: 'native_reviewer_invitation', scopeId, email, subjectUserId, sessionId, proof: revoked.proof
    }), { claimed: false, alreadyClaimed: false, completed: false });
});

test('claimed activation resumes only within its activation window', async () => {
    const { service, setNow } = setup();
    const issued = await service.issue({
        scopeKind: 'native_chair_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    const input = { scopeKind: 'native_chair_invitation', scopeId, email, subjectUserId, sessionId, proof: issued.proof };
    assert.equal((await service.claim(input)).claimed, true);
    setNow(new Date('2026-12-25T12:16:00.000Z'));
    assert.deepEqual(await service.getPending(subjectUserId, sessionId), []);
    assert.deepEqual(await service.complete({ scopeKind: input.scopeKind, scopeId, subjectUserId, sessionId, factorId }),
        { completed: false, alreadyCompleted: false });
    assert.deepEqual(await service.claim(input), { claimed: false, alreadyClaimed: true, completed: false });
});

test('complete records one exact active factor and supports transaction-client retry', async () => {
    const { service, client, factors } = setup();
    const issued = await service.issue({
        scopeKind: 'native_chair_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    await service.claim({ scopeKind: 'native_chair_invitation', scopeId, email, subjectUserId, sessionId, proof: issued.proof });
    const input = { scopeKind: 'native_chair_invitation', scopeId, subjectUserId, sessionId, factorId };

    assert.deepEqual(await service.complete(input, client), { completed: true, alreadyCompleted: false });
    assert.deepEqual(await service.complete(input), { completed: true, alreadyCompleted: true });
    assert.deepEqual(await service.complete({ ...input, factorId: otherFactorId }), { completed: false, alreadyCompleted: false });
    assert.equal(await service.getPinnedFactorId(subjectUserId), factorId);
    assert.equal(factors.length, 1);
    assert.deepEqual(await service.getPending(subjectUserId, sessionId), []);
});

test('a user cannot complete another active factor binding without explicit revocation', async () => {
    const { service, factors } = setup();
    const first = await service.issue({
        scopeKind: 'native_chair_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    await service.claim({ scopeKind: 'native_chair_invitation', scopeId, email, subjectUserId, sessionId, proof: first.proof });
    await service.complete({ scopeKind: 'native_chair_invitation', scopeId, subjectUserId, sessionId, factorId });

    const nextScopeId = randomUUID();
    const second = await service.issue({
        scopeKind: 'conference_invitation', scopeId: nextScopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    await service.claim({ scopeKind: 'conference_invitation', scopeId: nextScopeId, email, subjectUserId, sessionId, proof: second.proof });
    assert.deepEqual(await service.complete({
        scopeKind: 'conference_invitation', scopeId: nextScopeId, subjectUserId, sessionId, factorId: otherFactorId
    }), { completed: false, alreadyCompleted: false });
    assert.equal(await service.getPinnedFactorId(subjectUserId), factorId);
    assert.equal(factors.filter(row => !row.revoked_at).length, 1);
});

test('factor revocation is explicit and does not occur when an invitation scope is revoked', async () => {
    const { service, factors } = setup();
    const issued = await service.issue({
        scopeKind: 'native_chair_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    });
    await service.claim({ scopeKind: 'native_chair_invitation', scopeId, email, subjectUserId, sessionId, proof: issued.proof });
    await service.complete({ scopeKind: 'native_chair_invitation', scopeId, subjectUserId, sessionId, factorId });
    assert.equal(await service.revokeScope({ scopeKind: 'native_chair_invitation', scopeId }), 0);
    assert.equal(await service.getPinnedFactorId(subjectUserId), factorId);
    assert.equal(await service.revokeUserFactor(subjectUserId, ' lost_factor '), 1);
    assert.equal(factors[0].revocation_reason, 'lost_factor');
    assert.equal(await service.getPinnedFactorId(subjectUserId), null);
});

test('invalid activation parameters fail before storage is touched', async () => {
    const { service, queries } = setup();
    await assert.rejects(service.issue({
        scopeKind: 'unsupported', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    }), /Unsupported activation scope/);
    await assert.rejects(service.issue({
        scopeKind: 'conference_invitation', scopeId, email: 'not-email', issuerUserId,
        expiresAt: new Date('2026-12-25T13:00:00.000Z')
    }), /valid recipient email/);
    await assert.rejects(service.issue({
        scopeKind: 'conference_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T11:00:00.000Z')
    }), /expiry must be in the future/);
    await assert.rejects(service.issue({
        scopeKind: 'conference_invitation', scopeId, email, issuerUserId,
        expiresAt: new Date('2026-12-25T14:00:00.000Z')
    }), /lifetime cannot exceed one hour/);
    assert.equal(queries.length, 0);
});

test('only the session that presented the code can finish activation', async () => {
    const { service } = setup();
    const scope = { scopeKind: 'conference_invitation', scopeId };
    const issued = await service.issue({ ...scope, email, issuerUserId, expiresAt: new Date('2026-12-25T13:00:00.000Z') });
    await service.claim({ ...scope, email, subjectUserId, sessionId, proof: issued.proof });

    assert.deepEqual(await service.getPending(subjectUserId, otherSessionId), []);
    assert.deepEqual(await service.complete({ ...scope, subjectUserId, sessionId: otherSessionId, factorId: otherFactorId }),
        { completed: false, alreadyCompleted: false });
    assert.equal(await service.getPinnedFactorId(subjectUserId), null);

    // Signing in again and presenting the code moves the activation to the new session.
    assert.deepEqual(await service.claim({ ...scope, email, subjectUserId, sessionId: otherSessionId, proof: issued.proof }),
        { claimed: true, alreadyClaimed: true, completed: false });
    assert.deepEqual(await service.getPending(subjectUserId, sessionId), []);
    assert.equal((await service.complete({ ...scope, subjectUserId, sessionId: otherSessionId, factorId })).completed, true);
});

test('recovery revokes every outstanding code for the account', async () => {
    const { service } = setup();
    const expiresAt = new Date('2026-12-25T13:00:00.000Z');
    const claimedScope = { scopeKind: 'conference_invitation', scopeId };
    const unusedScope = { scopeKind: 'native_chair_invitation', scopeId };
    const claimed = await service.issue({ ...claimedScope, email, issuerUserId, expiresAt });
    const unused = await service.issue({ ...unusedScope, email, issuerUserId, expiresAt });
    const unrelated = await service.issue({ ...unusedScope, scopeId: otherFactorId, email: 'other@example.test', issuerUserId, expiresAt });
    await service.claim({ ...claimedScope, email, subjectUserId, sessionId, proof: claimed.proof });

    await service.revokeUserFactor(subjectUserId, 'operator_factor_recovery', { email: ' Reviewer@Example.Test ' });
    assert.deepEqual(await service.getPending(subjectUserId, sessionId), []);
    assert.equal((await service.complete({ ...claimedScope, subjectUserId, sessionId, factorId })).completed, false);
    assert.equal((await service.claim({ ...unusedScope, email, subjectUserId, sessionId, proof: unused.proof })).claimed, false);
    assert.equal((await service.claim({ ...unusedScope, scopeId: otherFactorId, email: 'other@example.test',
        subjectUserId: otherSubjectId, sessionId, proof: unrelated.proof })).claimed, true);
});
