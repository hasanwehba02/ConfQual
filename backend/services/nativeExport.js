const { createHash } = require('node:crypto');
const db = require('../config/database');
const { conflictSql } = require('./nativeAccess');
const { ownReviewPendingSql } = require('./nativeDecisions');
const { eligibleSql, readPublishedProgram } = require('./nativeProgram');

// The export never contains more than the lead chair can already open in the app. Papers
// they have a conflict with or still have to review, and withdrawn papers, are left out with everything about them.
// Columns are listed one by one so that a new private column stays out until someone adds it.
// The format is documented in docs/NATIVE_EXPORT.md. Raise VERSION when it changes.
const FORMAT = 'confqual-native-export';
const VERSION = 1;
const reference = (column, table, key = 'id') => ({ column, table, key });
const visible = column => `${column} IN (SELECT id FROM visible)`;
const tables = [
    { name: 'conference_publication', columns: 'draft_id, name, year, published_at, research_version, demos_version', key: ['draft_id'], where: 't.draft_id = $1' },
    { name: 'draft_track_policy', columns: 'draft_id, track, version, deadline, time_zone, template', key: ['track', 'version'], where: 't.draft_id = $1',
        references: [reference('draft_id', 'conference_publication', 'draft_id')] },
    { name: 'native_chair_invitation', columns: 'id, email, status, expires_at, accepted_by, resolved_at', key: ['id'], where: 't.draft_id = $1' },
    { name: 'native_author_invitation', columns: 'id, email, status, expires_at, resolved_at', key: ['id'], where: 't.draft_id = $1' },
    { name: 'native_reviewer_invitation', columns: 'id, track, email, status, expires_at, resolved_at', key: ['id'], where: 't.draft_id = $1' },
    { name: 'native_reviewer_appointment', columns: 'id, track, invitation_id, accepted_at, revoked_at', key: ['id'], where: 't.draft_id = $1',
        references: [reference('invitation_id', 'native_reviewer_invitation')] },
    { name: 'native_submission', columns: 'id, track, policy_version', key: ['id'], where: visible('t.id') },
    // Authors of an anonymous track are named only once their acceptance is released, as in the program.
    { name: 'native_submission_revision', key: ['submission_id', 'version'], references: [reference('submission_id', 'native_submission')],
        columns: 'submission_id, version, status, accepted_at, receipt_id, title, abstract, file_id',
        computed: `, CASE WHEN v.named OR v.eligible THEN t.author_email END AS author_email,
            CASE WHEN v.named THEN t.coauthors WHEN v.eligible THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', c->'name')), '[]')
                FROM jsonb_array_elements(t.coauthors) c) END AS coauthors`,
        join: 'JOIN visible v ON (v.id, v.version) = (t.submission_id, t.version)', where: 'true' },
    { name: 'native_import_continuation', key: ['id'], where: visible('t.submission_id'), references: [reference('submission_id', 'native_submission')],
        columns: 'id, submission_id, track, edition_id, paper_id, source_submission_id, status, created_at, linked_at' },
    { name: 'native_review_assignment', key: ['id'], where: visible('t.submission_id'),
        columns: 'id, submission_id, appointment_id, track, assigned_by, assigned_at, revoked_at',
        references: [reference('submission_id', 'native_submission'), reference('appointment_id', 'native_reviewer_appointment')] },
    { name: 'native_submitted_review', key: ['review_id'], where: visible('t.submission_id'),
        columns: 'review_id, assignment_id, submission_id, version, form_version, submission_version, recommendation, confidence, ' +
            'comments_to_authors, comments_to_chairs, ai_use, submitted_at',
        references: [reference('assignment_id', 'native_review_assignment'), reference('submission_id', 'native_submission')] },
    { name: 'native_delegation_policy', columns: 'track, per_reviewer, per_paper, set_by, set_at', key: ['track'], where: 't.draft_id = $1' },
    { name: 'native_review_delegation', key: ['id'], references: [reference('assignment_id', 'native_review_assignment')],
        columns: 'id, assignment_id, email, status, proposed_at, approved_by, approved_at, expires_at, accepted_at, ended_at, contribution, contribution_paper_version, contributed_at',
        where: 't.assignment_id IN (SELECT asked.id FROM native_review_assignment asked JOIN visible v ON v.id = asked.submission_id)' },
    { name: 'native_decision', key: ['submission_id', 'version'], where: visible('t.submission_id'),
        columns: 'submission_id, version, outcome, rationale, message_to_authors, decided_by, decided_at', references: [reference('submission_id', 'native_submission')] },
    { name: 'native_decision_release', key: ['submission_id', 'decision_version'], where: visible('t.submission_id'),
        columns: 'submission_id, decision_version, released_by, released_at', references: [reference('submission_id', 'native_submission')] },
    { name: 'native_program_room', columns: 'id, name', key: ['id'], where: 't.draft_id = $1' },
    { name: 'native_program_session', columns: 'id, room_id, title, chair_name, starts_at, ends_at', key: ['id'], where: 't.draft_id = $1',
        references: [reference('room_id', 'native_program_room')] },
    { name: 'native_program_slot', key: ['id'], where: visible('t.submission_id'),
        columns: 'id, session_id, submission_id, author_name, presenter_name, starts_at, ends_at',
        references: [reference('session_id', 'native_program_session'), reference('submission_id', 'native_submission')] },
    { name: 'native_camera_ready', columns: 'id, submission_id, version, uploaded_at', key: ['id'], where: visible('t.submission_id'),
        references: [reference('submission_id', 'native_submission')] },
    { name: 'native_registration_setting', columns: 'capacity, is_open, updated_at', key: [], where: 't.draft_id = $1' },
    { name: 'native_registration', columns: 'id, email, name, registered_at, cancelled_at', key: ['id'], where: 't.draft_id = $1' },
    { name: 'native_conference_archive', columns: 'id, archived_by, archived_at, reopened_by, reopened_at', key: ['id'], where: 't.draft_id = $1' }
];

// Reads everything except the PDFs. The caller holds the conference row, so the tables agree.
async function collectExport(client, draftId, req) {
    const { rows: [conference] } = await client.query('SELECT draft_id, name, year FROM conference_publication WHERE draft_id = $1', [draftId]);
    const visibleSql = `WITH visible AS (SELECT s.id, r.version, r.file_id, p.template->>'anonymous' = 'false' AS named, ${eligibleSql('s.id')} AS eligible
        FROM native_submission s JOIN draft_track_policy p ON (p.draft_id, p.track, p.version) = (s.draft_id, s.track, s.policy_version)
        JOIN LATERAL (SELECT version, status, file_id FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE s.draft_id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')} AND NOT ${ownReviewPendingSql})`;
    const params = [draftId, req.user.sub, req.verifiedEmail];
    const data = [];
    for (const { name, columns, computed = '', key, join = '', where, references = [] } of tables) {
        const { rows } = await client.query(`${visibleSql} SELECT ${columns.replace(/\w+/g, 't.$&')}${computed} FROM ${name} t ${join}
            WHERE ${where} ORDER BY ${[...key.map(column => `t.${column}`), '1'].join(', ')}`, params);
        data.push({ name, key, references, rows });
    }
    const { rows: files } = await client.query(`${visibleSql} SELECT file_id AS id, id AS submission_id, 'native_submission_file' AS source
        FROM visible WHERE file_id IS NOT NULL
        UNION ALL SELECT f.id, f.submission_id, 'native_camera_ready' FROM native_camera_ready f JOIN visible v ON v.id = f.submission_id ORDER BY 1`, params);
    const { rows: [{ omitted }] } = await client.query(`${visibleSql} SELECT count(*)::int AS omitted FROM native_submission s
        WHERE s.draft_id = $1 AND s.id NOT IN (SELECT id FROM visible)`, params);
    const { rows: present } = await client.query(`SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind = 'r' AND c.relname LIKE 'native\\_%' ORDER BY c.relname`);
    return {
        conference, data, files, omitted, exportedBy: req.user.sub,
        program: await readPublishedProgram(client, req.user.sub, draftId) ?? null,
        notExported: present.map(row => row.name).filter(name => !tables.some(table => table.name === name))
    };
}

// A plain ustar entry. Names are short ASCII, and files are at most 10 MiB.
function tarEntry(name, content) {
    const header = Buffer.alloc(512);
    const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0';
    header.write(name, 0, 100, 'ascii');
    header.write(octal(0o644, 8) + octal(0, 8) + octal(0, 8) + octal(content.length, 12) + octal(Math.floor(Date.now() / 1000), 12) + ' '.repeat(8) + '0', 100, 'ascii');
    header.write('ustar\x0000', 257, 'ascii');
    header.write(octal(header.reduce((sum, byte) => sum + byte, 0), 7) + ' ', 148, 'ascii');
    return Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512)]);
}

async function* exportTar({ conference, data, files, omitted, program, notExported, exportedBy }) {
    const describe = (path, content, extra) => ({ path, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), ...extra });
    const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
    const manifest = {
        format: FORMAT, version: VERSION, exported_at: new Date().toISOString(), exported_by: exportedBy, conference,
        omissions: { submissions: omitted, reason: 'Papers the exporting lead chair has or may have a conflict of interest with or still has to review, and withdrawn papers.', tables_not_exported: notExported },
        tables: [], program: null, files: []
    };
    for (const { name, key, references, rows } of data) {
        const path = `data/${name}.json`;
        const content = json(rows);
        manifest.tables.push(describe(path, content, { name, rows: rows.length, key, references }));
        yield tarEntry(path, content);
    }
    if (program) {
        const content = json(program);
        manifest.program = describe('data/published_program.json', content);
        yield tarEntry('data/published_program.json', content);
    }
    // Stored files never change, so each is read on its own after the lock is released.
    for (const file of files) {
        const { rows: [stored] } = await db.query(`SELECT content FROM ${file.source} WHERE id = $1 AND submission_id = $2`, [file.id, file.submission_id]);
        if (!stored) throw new Error('An exported file is no longer available');
        const path = `files/${file.id}.pdf`;
        manifest.files.push(describe(path, stored.content, { id: file.id, submission_id: file.submission_id, source: file.source }));
        yield tarEntry(path, stored.content);
    }
    yield tarEntry('manifest.json', json(manifest));
    yield Buffer.alloc(1024);
}

module.exports = { collectExport, exportTar };
