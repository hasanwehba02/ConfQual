import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import ExcelJS from 'exceljs';
import analytics from '../services/analyticsService.js';
import editions from '../repositories/editionRepository.js';
import runImporter from '../importer/runImporter.js';
import workbookReader from '../importer/workbookReader.js';
import { db, one, skip, start } from './nativeAnalyticsFixture.mjs';

// Everything except database numbers and the names of authors, in a fixed order.
function comparable(value) {
    if (Array.isArray(value)) return value.map(comparable).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => key === 'external_submission_id' ||
        !/^(id|.*_id|.*Id|authors|uploaded_at|review_time)$/.test(key)).map(([key, item]) => [key, comparable(item)]));
}

test('the same conference gives the same indicators, entered here or imported', { skip }, async t => {
    const f = await start(t);
    const otherWorkspace = (await one('SELECT workspace_id FROM conference_draft WHERE id = $1', [f.sibling])).workspace_id;
    const reviewers = ['reviewer1', 'reviewer2', 'reviewer3'];
    // Scores by reviewer. null: assigned, but no review was submitted.
    const plan = [
        { scores: [3, -2, 1], outcome: 'accept' }, { scores: [0, 0, 0], outcome: 'reject' }, { scores: [2, 1, 2], outcome: 'accept', bids: ['want', 'can', 'avoid'] },
        { scores: [-1, -3, -2], outcome: 'reject', talk: true }, { scores: [1, -2, null], outcome: 'reject' }, { scores: [3, 3, 2], outcome: 'accept', track: 'demos' }
    ];
    const number = { lead: 50, assistant: 40, reviewer1: 31, reviewer2: 22, reviewer3: 13, stranger: 77 };
    const sheets = {
        'Submissions': [['#', 'Title', 'Authors', 'Submitted', 'Last updated', 'Form', 'Keywords', 'Decision']],
        'Program committee': [['#', 'Person #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Role'],
            ...['lead', 'assistant', ...reviewers].map(name => [number[name], number[name], f.email(name), '', f.email(name), null, null, reviewers.includes(name) ? 'PC member' : 'chair'])],
        'Authors': [['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #', 'Corresponding?']],
        'Submission assignment': [['Member #', 'Submission #']],
        'Paper bidding': [['Member #', 'Submission #', 'Bid']],
        'Conflicts of interest': [['Member #', 'Submission #']],
        'Reviews': [['#', 'Submission #', 'Member #', 'Member name', 'Review #', 'Version', 'Review', 'Scores', 'Total score', 'Subreviewer person #', 'Subreviewer first name', 'Subreviewer last name', 'Subreviewer email', 'Date', 'Time']],
        'Comments': [['Submission #', 'Member #', 'Member name', 'Comment', 'Date', 'Time']],
        'Metareviews': [['Submission #', 'Member #', 'Recommendation', 'Text', 'Date', 'Time']]
    };
    const papers = [];
    for (const [i, { scores, outcome, track = 'research', bids = [], talk }] of plan.entries()) {
        const paperNumber = i + 1;
        const title = `Paper number ${paperNumber}`;
        const id = await f.paper({ title, track });
        papers.push(id);
        await f.settle(id, outcome);
        sheets['Submissions'].push([paperNumber, title, null, '2028-01-01 10:00', '2028-01-01 10:00', null, null, outcome]);
        sheets['Authors'].push([paperNumber, 'Author', String(paperNumber), `writer${paperNumber}@example.test`, null, null, 100 + i, 'yes']);
        for (const [r, score] of scores.entries()) {
            const name = reviewers[r];
            const assignment = await f.assign(id, name, { track });
            sheets['Submission assignment'].push([number[name], paperNumber]);
            if (bids[r]) {
                await db.query('INSERT INTO native_review_bid (appointment_id, submission_id, bid) VALUES ($1, $2, $3)', [await f.appoint(name, track, f.draft), id, bids[r]]);
                sheets['Paper bidding'].push([number[name], paperNumber, { want: 'yes', can: 'maybe', avoid: 'no' }[bids[r]]]);
            }
            if (score === null) continue;
            const text = `${Array(20 + 30 * r + i).fill(score > 0 ? 'convincing' : 'weak').join(' ')}.`;
            await f.review(assignment, score, text);
            const helped = i === 2 && r === 0;
            if (helped) await db.query(`INSERT INTO native_review_delegation (draft_id, assignment_id, email, status, approved_by, approved_at, expires_at, accepted_by, accepted_at, contribution, contribution_paper_version, contributed_at)
                VALUES ($1, $2, $3, 'accepted', $4, now(), now() + INTERVAL '1 day', $5, now(), 'PRIVATE-CONTRIBUTION', 1, now())`, [f.draft, assignment, f.email('stranger'), f.actors.lead, f.actors.stranger]);
            sheets['Reviews'].push([sheets['Reviews'].length, paperNumber, number[name], null, r + 1, 1, text, null, score,
                ...(helped ? [number.stranger, f.email('stranger'), '', f.email('stranger')] : [null, null, null, null]), new Date().toISOString().slice(0, 10), '10:00:00']);
        }
        if (talk) {
            for (const [name, role] of [['reviewer1', 'reviewer'], ['lead', 'chair']]) {
                await db.query('INSERT INTO native_discussion_message (submission_id, author_id, author_role, request_id, body) VALUES ($1, $2, $3, $4, $5)', [id, f.actors[name], role, randomUUID(), `Message by ${name}`]);
                sheets['Comments'].push([paperNumber, number[name], null, `Message by ${name}`, '2028-02-02', '10:00:00']);
            }
            await db.query("INSERT INTO native_stage_entry (submission_id, stage, version, request_id, body, written_by) VALUES ($1, 'meta_review', 1, $2, 'Summary', $3), ($1, 'rebuttal', 1, $4, 'PRIVATE-REBUTTAL', $5)",
                [id, randomUUID(), f.actors.assistant, randomUUID(), f.actors.author]);
            sheets['Metareviews'].push([paperNumber, number.assistant, null, 'Summary', '2028-02-02', '10:00:00']);
        }
    }
    // Declared after the review was written, so the review stands and the integrity alert reports it.
    await f.conflict(papers[1], 'reviewer2');
    sheets['Conflicts of interest'].push([number.reviewer2, 2]);

    const shown = await f.show();
    assert.deepEqual([shown.status, shown.body.shown?.papers, shown.body.leftOut], [200, 6, 0], shown.text);
    const workbook = new ExcelJS.Workbook();
    for (const [name, rows] of Object.entries(sheets)) workbook.addWorksheet(name).addRows(rows);
    const imported = await db.withWorkspace(otherWorkspace, () => workbookReader.runWithFileContext(null, () => runImporter(null, { name: 'Decisions', year: 2028 }), workbook));
    await f.scored(otherWorkspace);
    await f.scored(f.workspace);

    const collect = (workspace, editionId) => db.withWorkspace(workspace, async () => {
        const { rows: people } = await db.query(`SELECT p.id, r.email FROM participant p JOIN researcher r ON r.id = p.researcher_id
            WHERE p.edition_id = $1 AND r.email = ANY ($2)`, [editionId, Object.keys(number).map(f.email)]);
        // Alerts name reviewers by database number.
        const names = new Map(people.map(({ id, email }) => [id, email]));
        assert.ok([...names.keys()].every(id => id > plan.length), 'reviewer numbers must not look like paper numbers');
        const parts = {
            dashboard: await analytics.getDashboardData(editionId),
            health: await analytics.getConferenceHealth(editionId),
            papers: await analytics.getPapers({ editionId, includeUnreviewed: true }),
            reviewers: await analytics.getReviewers({ editionId }),
            reviewerQuality: await analytics.getReviewerQuality({ editionId }),
            submissions: await analytics.getSubmissions({ editionId }),
            system: await analytics.getSystemAnalytics(null, editionId),
            profile: await analytics.getAcademicQualityProfile(null, editionId),
            mismatches: await analytics.getExpertiseMismatches(editionId),
            alerts: await analytics.getAlerts(null, editionId),
            comparison: await editions.getComparisonMetrics(),
            paperDetails: await Promise.all(plan.map((_, i) => analytics.getPaperDetails(i + 1, editionId))),
            reviewerDetails: await Promise.all(people.map(({ id }) => analytics.getReviewerDetails(id, editionId)))
        };
        return JSON.parse(JSON.stringify(parts), (key, value) => key === 'affectedIds' ? value.map(id => names.get(id) ?? id)
            : key === 'evidenceIds' ? value.map(id => String(id).replace(/\d+$/, '#')) : value);
    });
    const [here, there] = [await collect(f.workspace, shown.body.shown.edition_id), await collect(otherWorkspace, imported.editionId)];
    for (const part of Object.keys(there)) await t.test(part, () => {
        const text = value => JSON.stringify(comparable(value), null, 1);
        assert.equal(text(here[part]), text(there[part]));
    });
    // Guards against comparing two empty results.
    assert.equal(Number(here.health.total_reviews), 17);
    assert.equal(Number(here.reviewers.items.find(row => row.email === f.email('reviewer1')).sub_reviewer_count), 1);
    assert.ok(here.reviewers.items.some(row => row.calibration_index !== null));
    assert.ok(here.alerts.length > 2);

    const everything = JSON.stringify(here);
    for (const secret of ['SECRET', 'PRIVATE']) assert.equal(everything.includes(secret), false, secret);
    const naming = here.paperDetails.filter(paper => JSON.stringify(paper).includes(f.email('author'))).map(paper => paper.external_submission_id);
    assert.deepEqual(naming, [6], 'only the demo track names its authors');
});
