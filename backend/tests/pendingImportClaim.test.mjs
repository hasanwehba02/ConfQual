import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startImportedConference } from './importedConflictFixture.mjs';
import { skip } from './nativeOperationsFixture.mjs';

test('a pending imported-author claim holds new assignments and applies the imported conflicts', { skip }, async t => {
    const { db, workspace, draft, actors, emails, addPaper, call, chairUrl, nominationsUrl, post, appointments, assign, edition, importedAuthor, person,
        importPaper, nominate, claimNomination, revoke, reviewerAnswers, reviewerAll, chairAnswers, chairAll, counts } = await startImportedConference(t);
    const conflicted = [await person(emails.reviewer), await person(emails.assistant)];
    const imported = await importPaper('Imported: A Study, of Things', conflicted);
    const paper = await addPaper('Renamed since the import');
    const others = {
        sameAuthor: await addPaper('Another paper by the nominee'),
        sameTitle: await addPaper('Imported - a study of  THINGS', { by: 'coauthor' }),
        unrelated: await addPaper('Unrelated', { by: 'coauthor' })
    };
    for (const id of [paper, ...Object.values(others)]) for (const name of ['reviewer', 'outsider']) assert.equal((await assign(id, name)).status, 201);
    const unassignSpare = () => db.query('DELETE FROM native_review_assignment WHERE submission_id = $1 AND appointment_id = $2', [paper, appointments.coauthor]);

    const check = async (step, { applies, hold }) => {
        assert.deepEqual(await reviewerAnswers('reviewer', paper), reviewerAll(!applies), `${step}: conflicted reviewer`);
        assert.deepEqual(await reviewerAnswers('outsider', paper), reviewerAll(true), `${step}: the unconflicted reviewer keeps the paper`);
        assert.deepEqual(await chairAnswers('assistant', paper), chairAll(!applies), `${step}: conflicted chair`);
        assert.deepEqual(await chairAnswers('lead', paper), chairAll(true), `${step}: unconflicted chair`);
        assert.equal((await call(`/native-reviewers/${draft}/assignments/${others.unrelated}`, { actor: 'reviewer' })).status, 200, `${step}: an unrelated paper`);
        const spare = await assign(paper, 'coauthor');
        assert.equal(spare.status, hold ? 409 : 201, `${step}: new assignment`);
        if (hold) assert.match(spare.body.error, /imported paper/);
        await unassignSpare();
        assert.equal((await assign(paper, 'coauthor', 'assistant')).status, applies ? 404 : 201, `${step}: assignment by the conflicted chair`);
        await unassignSpare();
    };
    await check('assigned', { applies: false, hold: false });

    const first = await nominate(imported);
    assert.equal(first.status, 201, first.text);
    await check('nominated', { applies: true, hold: true });
    // Any of the nominee's papers can still be claimed, and an equal title may be a coauthor's copy.
    for (const id of [others.sameAuthor, others.sameTitle]) {
        assert.deepEqual(await reviewerAnswers('reviewer', id), reviewerAll(false));
        assert.deepEqual(await reviewerAnswers('outsider', id), reviewerAll(true));
    }
    assert.deepEqual(await counts('lead'), { track: 'research', blocked: 0, on_hold: 3 });
    assert.equal(await counts('assistant'), null, 'a conflicted chair learns nothing from the count');
    const suggested = await post(`${chairUrl}/reviewers/research/suggestions`, 'lead', { reviewersPerPaper: 3, maxPerReviewer: 10 });
    assert.equal(suggested.body.on_hold, 3);
    assert.ok(!suggested.text.includes(paper));
    const applied = await post(`${chairUrl}/reviewers/research/suggestions/apply`, 'lead',
        { maxPerReviewer: 10, assignments: [{ submissionId: paper, appointmentId: appointments.coauthor }] });
    assert.equal(applied.status, 409);
    assert.match(applied.body.error, /imported paper/);

    await db.query("UPDATE native_import_continuation SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id = $1", [first.body.id]);
    await check('expired', { applies: false, hold: false });
    const second = await nominate(imported);
    await check('nominated again', { applies: true, hold: true });
    assert.equal((await revoke(second.body.id)).status, 204);
    await check('revoked', { applies: false, hold: false });

    const third = await nominate(imported);
    const claimed = await claimNomination(third.body.id, paper);
    assert.equal(claimed.status, 200, claimed.text);
    await check('claimed', { applies: true, hold: true });
    for (const id of [others.sameAuthor, others.sameTitle]) assert.deepEqual(await reviewerAnswers('reviewer', id), reviewerAll(true), 'freed by the claim');
    assert.equal((await post(`${nominationsUrl}/${third.body.id}/confirm`, 'lead')).status, 200);
    await check('confirmed', { applies: true, hold: false });

    await t.test('another nomination of the same author leaves a claimed paper alone', async () => {
        // Imported titles have no length limit, so the title index must take a very long one.
        const other = await nominate(await importPaper(`Second import ${Array.from({ length: 250 }, () => randomUUID()).join(' ')}`));
        assert.equal(other.status, 201, other.text);
        assert.equal((await assign(paper, 'coauthor')).status, 201);
        assert.equal((await assign(others.sameAuthor, 'coauthor')).status, 409);
        assert.equal((await revoke(other.body.id)).status, 204);
        await unassignSpare();
    });
    await t.test('a nominee who submitted under an earlier address is still recognised', async () => {
        const current = emails.author;
        emails.author = 'earlier@example.test';
        const earlier = await addPaper('Submitted under an earlier address');
        emails.author = current;
        const nomination = await nominate(await importPaper('Third import', conflicted));
        // The account proved the nominated address with its other papers in this conference.
        assert.equal((await assign(earlier, 'reviewer')).status, 409);
        assert.equal((await revoke(nomination.body.id)).status, 204);
        assert.equal((await assign(earlier, 'reviewer')).status, 201);
    });
    await t.test('an unidentified conflict stops a nomination, and closes the candidates of an open one', async () => {
        const unnamed = await person(null);
        const candidate = others.sameAuthor;
        const source = await importPaper('GAP-TITLE', [unnamed]);
        const setEmail = address => db.query('UPDATE researcher SET email = $2 WHERE id = $1', [unnamed.researcher, address]);
        const refused = await nominate(source);
        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /does not say who it belongs to/);
        assert.ok(!refused.text.includes('GAP-TITLE'));

        // Correcting the imported person is enough to nominate it. It can still go wrong again later.
        await setEmail('someone@example.test');
        const nominated = await nominate(source);
        assert.equal(nominated.status, 201, nominated.text);
        await setEmail(null);
        assert.deepEqual(await reviewerAnswers('outsider', candidate), reviewerAll(false));
        assert.deepEqual(await chairAnswers('lead', candidate), chairAll(false));
        assert.equal((await call(`/native-reviewers/${draft}/assignments/${others.unrelated}`, { actor: 'outsider' })).status, 200);

        // Once claimed, dropping the claim would only hide the open question.
        assert.equal((await claimNomination(nominated.body.id, candidate)).status, 200);
        for (const answer of [await post(`${nominationsUrl}/${nominated.body.id}/confirm`, 'lead'), await revoke(nominated.body.id)]) {
            assert.equal(answer.status, 409);
            assert.match(answer.body.error, /does not say who it belongs to/);
        }
        const listed = await call(nominationsUrl);
        assert.equal(listed.body.find(row => row.id === nominated.body.id).unidentifiedConflict, true);
        assert.ok(!listed.text.includes('GAP-TITLE'));
        await db.query(`UPDATE native_import_continuation SET source_conflicts = array_replace(import_conflict_keys(id),
            'unknown:' || $2::int, import_conflict_key(id, $3)) WHERE id = $1`, [nominated.body.id, unnamed.id, emails.reviewer]);
        assert.equal((await call(`${chairUrl}/submissions/${candidate}`)).status, 200);
        assert.equal((await revoke(nominated.body.id)).status, 204);

        // The operator's correction also counts for the next nomination of the same paper.
        const again = await nominate(source);
        assert.equal(again.status, 201, again.text);
        assert.equal((await call(`${chairUrl}/submissions/${candidate}`)).status, 200);
        assert.equal((await call(`/native-reviewers/${draft}/assignments/${candidate}`, { actor: 'reviewer' })).status, 404, 'the person named');
        assert.equal((await revoke(again.body.id)).status, 204);
    });
    await t.test('import readiness hides papers the lead has a conflict with or that are unidentified', async () => {
        const readiness = async () => (await call(`/drafts/${draft}/import-readiness/${edition.id}`)).body;
        const former = await person('lead-former@example.test');
        const claimant = await person('lead-claimed@example.test');
        const [byAddress, byAccount, gap] = [await importPaper('Former address', [former]), await importPaper('Claimed account', [claimant]), await importPaper('Gap', [await person(' ')])];
        const listed = async () => (await readiness()).papers.map(paper => paper.paperId);
        const before = await listed();
        assert.ok(before.includes(byAddress) && before.includes(byAccount), 'nothing links the lead to these yet');
        assert.ok(!before.includes(gap));
        assert.ok(!JSON.stringify(await readiness()).includes('"Gap"'));
        assert.equal((await readiness()).withheld, 1);

        // The lead reviewed under an earlier address, and claimed an imported paper of their own.
        await db.query(`INSERT INTO native_author_invitation (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
            VALUES ($1, 'lead-former@example.test', $2, now() + INTERVAL '1 day', 'accepted', $2, now())`, [draft, actors.lead]);
        const own = await addPaper('Own', { by: 'lead' });
        const { rows: [source] } = await db.query('INSERT INTO paper (workspace_id, edition_id, external_submission_id, title) VALUES ($1, $2, 900, $3) RETURNING id', [workspace, edition.id, 'Own']);
        await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track,
                nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
            VALUES ($1, $2, 2028, $3, $4, $5, 'Own', 'research', 'lead-claimed@example.test', $6, now(), 'linked', $6, $7, now(), $6, now())`,
        [draft, workspace, edition.id, source.id, claimant.id, actors.lead, own]);
        const after = await listed();
        assert.ok(!after.includes(byAddress), 'an earlier address of the lead');
        assert.ok(!after.includes(byAccount), 'the lead identified by account');
    });
    await t.test('nominating and assigning at the same time wait for each other', async () => {
        const source = await importPaper('Raced');
        const candidate = others.sameAuthor;
        const settled = promise => Promise.race([promise.then(() => true), new Promise(resolve => setTimeout(resolve, 300, false))]);
        let assigning;
        await db.withTransaction(async client => {
            await client.query('SELECT 1 FROM conference_draft WHERE id = $1 FOR UPDATE', [draft]);
            await client.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track,
                    nominated_email, nominated_by, expires_at) VALUES ($1, $2, 2028, $3, $4, $5, 'Raced', 'research', $6, $7, now() + INTERVAL '1 day')`,
            [draft, workspace, edition.id, source, importedAuthor.id, emails.author, actors.lead]);
            assigning = assign(candidate, 'coauthor');
            assert.equal(await settled(assigning), false, 'the assignment waits for the nomination');
        });
        assert.equal((await assigning).status, 409);
        await db.query("UPDATE native_import_continuation SET status = 'revoked' WHERE paper_id = $1", [source]);

        let nominating;
        await db.withTransaction(async client => {
            await client.query('SELECT 1 FROM conference_draft WHERE id = $1 FOR SHARE', [draft]);
            nominating = nominate(source);
            assert.equal(await settled(nominating), false, 'the nomination waits for the assignment');
        });
        assert.equal((await nominating).status, 201);
        assert.equal((await assign(candidate, 'coauthor')).status, 409);
    });
});
