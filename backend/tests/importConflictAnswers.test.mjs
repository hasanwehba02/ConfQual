import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startImportedConference } from './importedConflictFixture.mjs';
import { skip } from './nativeOperationsFixture.mjs';

test('chairs answer who an imported conflict without a name belongs to', { skip }, async t => {
    const { db, workspace, draft, emails, addPaper, call, chairUrl, post, assign, edition, person, importPaper, link,
        reviewerAnswers, reviewerAll, chairAnswers, chairAll, addConference } = await startImportedConference(t);
    const url = `${chairUrl}/import-conflicts`;
    const list = async (actor = 'lead') => (await call(url, { actor })).body;
    const answer = (actor, entries, emailList, reason = '') => post(`${url}/answers`, actor, { entries, emails: emailList, reason });
    const confirm = (actor, id) => post(`${url}/answers/${id}/confirmation`, actor);
    const undo = (actor, id) => call(`${url}/answers/${id}`, { actor, method: 'DELETE' });
    // One chair answers and the other confirms, which is what opens a paper.
    const settle = async (actor, entries, emailList, reason) => {
        const second = actor === 'lead' ? 'assistant' : 'lead';
        assert.equal((await answer(actor, entries, emailList, reason)).status, 204);
        for (const { id, answer: given } of (await list(second)).entries) if (entries.includes(id)) assert.equal((await confirm(second, given.id)).status, 204);
    };
    const row = async (paperId, rowNumber, member = '99') => {
        if (paperId) await db.query('UPDATE paper SET conflicts_complete = false WHERE id = $1', [paperId]);
        const { rows: [{ id }] } = await db.query(`INSERT INTO import_unmatched_row (workspace_id, edition_id, paper_id, sheet, row_number, member_number)
            VALUES ($1, $2, $3, 'Conflicts', $4, $5) RETURNING id`, [workspace, edition.id, paperId, rowNumber, member]);
        return `row-${id}`;
    };
    const opened = async (id, expected) => {
        assert.deepEqual(await reviewerAnswers('reviewer', id), reviewerAll(expected.reviewer), 'reviewer');
        for (const actor of ['lead', 'assistant']) assert.deepEqual(await chairAnswers(actor, id), chairAll(expected[actor]), actor);
    };
    const shut = { reviewer: false, lead: false, assistant: false };
    const all = { reviewer: true, lead: true, assistant: true };

    const first = await addPaper('SECRET-TITLE');
    const paper = await importPaper('SECRET-IMPORTED-TITLE');
    const continuation = await link(paper, first);
    assert.equal((await assign(first, 'reviewer')).status, 201);
    const entry = await row(paper, 7);
    await opened(first, shut);

    await t.test('the list shows where the gap is, and nothing about the paper', async () => {
        for (const actor of ['lead', 'assistant']) {
            const { text, body } = await call(url, { actor });
            assert.deepEqual(body.entries, [{ id: entry, sheet: 'Conflicts', row: 7, member: '99', submissions: [1], answer: null }]);
            assert.ok(!/SECRET|example\.test|Synthetic/.test(text));
        }
        for (const actor of ['reviewer', 'author', 'outsider']) {
            assert.equal((await call(url, { actor })).status, 404, actor);
            assert.equal((await answer(actor, [entry], ['x@example.test'])).status, 404, actor);
        }
        assert.equal((await call(url, { headers: { 'x-mfa': 'false' } })).status, 403);
    });

    await t.test('a named reviewer stays out and everyone else gets in, until the answer is undone', async () => {
        for (const bad of [[], ['not an address'], undefined, 'x@example.test']) assert.equal((await answer('lead', [entry], bad)).status, 400);
        assert.equal((await answer('lead', ['row-0'], ['x@example.test'])).status, 404);
        assert.equal((await answer('assistant', [entry], [` ${emails.reviewer.toUpperCase()} `])).status, 204);
        await opened(first, shut);
        const waiting = (await list()).entries[0].answer;
        assert.equal((await confirm('assistant', waiting.id)).status, 403, 'one chair alone cannot open the paper with any address');
        assert.equal((await confirm('lead', waiting.id)).status, 204);
        await opened(first, { ...all, reviewer: false });
        assert.equal((await answer('lead', [entry], ['x@example.test'])).status, 409, 'one answer at a time');
        const { answer: given } = (await list()).entries[0];
        assert.deepEqual([given.emails, given.mine, given.waiting], [[emails.reviewer], false, false]);
        assert.equal((await confirm('lead', given.id)).status, 409);
        assert.equal((await undo('lead', given.id)).status, 204);
        assert.equal((await undo('lead', given.id)).status, 404);
        await opened(first, shut);
    });

    await t.test('"nobody" needs a reason and a second chair', async () => {
        assert.equal((await answer('lead', [entry], null)).status, 400);
        assert.equal((await answer('lead', [entry], null, 'An empty line in the file')).status, 204);
        await opened(first, shut);
        const { answer: given } = (await list('assistant')).entries[0];
        assert.equal(given.waiting, true);
        assert.equal((await confirm('lead', given.id)).status, 403, 'not by the same chair');
        await opened(first, shut);
        assert.equal((await confirm('assistant', given.id)).status, 204);
        await opened(first, all);
        assert.equal((await undo('assistant', given.id)).status, 204);
        await opened(first, shut);
        const { rows } = await db.query('SELECT count(*)::int AS n FROM import_conflict_answer WHERE edition_id = $1 AND undone_at IS NOT NULL', [edition.id]);
        assert.equal(rows[0].n, 2, 'undone answers stay in the log');
    });

    await t.test('a chair who is named loses the entry at once, whether or not the row names a paper', async () => {
        for (const pick of [() => entry, () => row(null, 5)]) {
            const id = await pick();
            assert.equal((await answer('lead', [id], [emails.assistant])).status, 204);
            const given = (await list()).entries.find(item => item.id === id).answer;
            assert.ok(!(await list('assistant')).entries.some(item => item.id === id));
            for (const refused of [await undo('assistant', given.id), await confirm('assistant', given.id), await answer('assistant', [id], ['nobody@example.test'])]) {
                assert.equal(refused.status, 404);
            }
            await opened(first, shut);
            // Another chair confirms. The named chair stays out and everyone else gets in.
            await db.query('UPDATE import_conflict_answer SET confirmed_by = gen_random_uuid(), confirmed_at = now() WHERE id = $1', [given.id]);
            if (id === entry) await opened(first, { ...all, assistant: false });
            assert.equal((await undo('assistant', given.id)).status, 404);
            assert.equal((await undo('lead', given.id)).status, 204);
            await db.query('DELETE FROM import_unmatched_row WHERE edition_id = $1 AND paper_id IS NULL', [edition.id]);
        }
    });

    await t.test('every row has to be answered, including one that could concern any paper', async () => {
        const [second, anywhere] = [await row(paper, 8), await row(null, 9)];
        await settle('lead', [entry, second], ['x@example.test']);
        await opened(first, shut);
        assert.deepEqual((await list()).entries[0], { id: anywhere, sheet: 'Conflicts', row: 9, member: '99', submissions: null, answer: null });
        await settle('lead', [anywhere], [emails.reviewer]);
        await opened(first, { ...all, reviewer: false });
    });

    await t.test('a person without an email is answered the same way', async () => {
        const unnamed = await person(null);
        const id = await addPaper('Another');
        const other = await importPaper('Another imported', [unnamed]);
        await link(other, id);
        assert.equal((await assign(id, 'reviewer')).status, 409);
        await settle('lead', [`person-${unnamed.id}`], [emails.outsider]);
        // The row that could concern any paper names the reviewer, so only the other two may be assigned.
        assert.deepEqual([(await assign(id, 'reviewer')).status, (await assign(id, 'outsider')).status, (await assign(id, 'coauthor')).status], [409, 409, 201]);
    });

    await t.test('the answers outlive the import, without addresses', async () => {
        await db.withWorkspace(workspace, () => db.query('DELETE FROM paper WHERE id = $1', [paper]));
        const { rows: [{ kept }] } = await db.query('SELECT source_conflicts::text AS kept FROM native_import_continuation WHERE id = $1', [continuation]);
        assert.ok(!kept.includes('unknown') && !kept.includes('@'));
        const { rows: [{ found }] } = await db.query('SELECT import_conflict_key($1, $2) = ANY(source_conflicts) AS found FROM native_import_continuation WHERE id = $1', [continuation, emails.reviewer]);
        assert.equal(found, true);
    });

    await t.test('an archived conference takes no answers, and an assisting chair sees no unrelated import', async () => {
        const fresh = await row(null, 20);
        await db.query('INSERT INTO native_conference_archive (draft_id, archived_by) VALUES ($1, (SELECT lead_user_id FROM conference_draft WHERE id = $1))', [draft]);
        assert.equal((await answer('lead', [fresh], ['x@example.test'])).status, 409);
        await db.query('UPDATE native_conference_archive SET reopened_at = now(), reopened_by = archived_by WHERE draft_id = $1', [draft]);
        const sibling = randomUUID();
        await addConference(sibling, 'Another conference of the same year');
        await db.query(`INSERT INTO native_chair_invitation (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
            SELECT $1, email, invited_by, expires_at, status, accepted_by, resolved_at FROM native_chair_invitation WHERE draft_id = $2`, [sibling, draft]);
        assert.deepEqual((await call(`/native-chair/${sibling}/import-conflicts`, { actor: 'assistant' })).body.entries, []);
        assert.ok((await call(`/native-chair/${sibling}/import-conflicts`)).body.entries.length, 'the lead owns the import');
    });
});
