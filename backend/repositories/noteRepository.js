const db = require('../config/database');
const { NotFoundError, ValidationError } = require('../utils/appError');

// What a note can be attached to, first match wins: its link table and column, and how to find
// the edition the target belongs to. Topics, researchers and conferences belong to no single one.
const TARGETS = {
    paperId: ['paper_note', 'paper_id', 'SELECT edition_id FROM paper WHERE id = $1'],
    participantId: ['participant_note', 'participant_id', 'SELECT edition_id FROM participant WHERE id = $1'],
    conferenceId: ['conference_note', 'conference_id', 'SELECT NULL AS edition_id FROM conference_series WHERE id = $1'],
    editionNoteId: ['edition_note', 'edition_id', 'SELECT id AS edition_id FROM edition WHERE id = $1'],
    topicId: ['topic_note', 'topic_id', 'SELECT NULL AS edition_id FROM topic WHERE id = $1'],
    targetAuthorId: ['author_note', 'author_participant_id', 'SELECT edition_id FROM participant WHERE id = $1'],
    researcherId: ['researcher_note', 'researcher_id', 'SELECT NULL AS edition_id FROM researcher WHERE id = $1'],
    assignmentId: ['assignment_note', 'assignment_id', 'SELECT p.edition_id FROM assignment a JOIN paper p ON p.id = a.paper_id WHERE a.id = $1'],
    reviewId: ['review_note', 'review_id', 'SELECT p.edition_id FROM review r JOIN paper p ON p.id = r.paper_id WHERE r.id = $1'],
    commentId: ['comment_note', 'comment_id', 'SELECT p.edition_id FROM comment c JOIN paper p ON p.id = c.paper_id WHERE c.id = $1'],
    decisionPaperId: ['decision_note', 'paper_id', 'SELECT edition_id FROM paper WHERE id = $1']
};

// `conferenceId` is a conference series here, never an edition.
async function createNote({ text, authorParticipantId, editionId, ...targets }) {
    return db.withTransaction(async client => {
        const kind = Object.keys(TARGETS).find(key => targets[key]);
        const [table, column, findEdition] = TARGETS[kind] ?? [];
        let targetEdition = null;
        if (kind) {
            const { rows: [target] } = await client.query(findEdition, [targets[kind]]);
            if (!target) throw new NotFoundError('The item this note is about was not found');
            targetEdition = target.edition_id;
        }
        const noteEdition = editionId || targetEdition;
        if (!noteEdition) throw new ValidationError('editionId required');
        const { rows: [edition] } = await client.query('SELECT id, conference_id FROM edition WHERE id = $1', [noteEdition]);
        if (!edition) throw new NotFoundError('Edition not found');
        if ((targetEdition && targetEdition !== edition.id) ||
            (kind === 'conferenceId' && targets.conferenceId !== edition.conference_id)) {
            throw new ValidationError('The note and the item it is about belong to different editions');
        }
        const { rows: [note] } = await client.query(
            'INSERT INTO note (text, author_participant_id, edition_id) VALUES ($1,$2,$3) RETURNING *',
            [text, authorParticipantId || null, edition.id]
        );
        if (kind) await client.query(`INSERT INTO ${table} (note_id, ${column}) VALUES ($1,$2)`, [note.id, targets[kind]]);
        return note;
    });
}

async function listNotes({
    paperId,
    participantId,
    editionId,
    reviewId,
    commentId,
    conferenceId,
    topicId,
    editionNoteId,
    targetAuthorId,
    researcherId,
    assignmentId,
    decisionPaperId
}) {
    let q = `SELECT n.*,
        pn.paper_id, p.title AS paper_title, p.external_submission_id,
        rn.review_id, cn.comment_id, c.comment_text,
        ptn.participant_id, edn.edition_id AS edition_note_id, tn.topic_id,
        an.author_participant_id, rnn.researcher_id, asn.assignment_id, dn.paper_id AS decision_paper_id,
        cfn.conference_id,
        e.year AS note_edition_year,
        pn_ed.year AS participant_edition_year
        FROM note n
        LEFT JOIN edition e ON e.id = n.edition_id
        LEFT JOIN conference_note cfn ON cfn.note_id=n.id
        LEFT JOIN paper_note pn ON pn.note_id=n.id LEFT JOIN paper p ON p.id=pn.paper_id
        LEFT JOIN review_note rn ON rn.note_id=n.id
        LEFT JOIN comment_note cn ON cn.note_id=n.id LEFT JOIN comment c ON c.id=cn.comment_id
        LEFT JOIN participant_note ptn ON ptn.note_id=n.id LEFT JOIN participant pt ON pt.id=ptn.participant_id LEFT JOIN edition pn_ed ON pn_ed.id=pt.edition_id
        LEFT JOIN edition_note edn ON edn.note_id=n.id
        LEFT JOIN topic_note tn ON tn.note_id=n.id
        LEFT JOIN author_note an ON an.note_id=n.id
        LEFT JOIN researcher_note rnn ON rnn.note_id=n.id
        LEFT JOIN assignment_note asn ON asn.note_id=n.id
        LEFT JOIN decision_note dn ON dn.note_id=n.id
        WHERE 1=1`;
    const vals = [];

    if (paperId) {
        vals.push(paperId);
        q += ` AND pn.paper_id = $${vals.length}`;
    }
    if (participantId) {
        vals.push(participantId);
        q += ` AND ptn.participant_id IN (
            SELECT pt.id FROM participant pt
            JOIN edition ed2 ON ed2.id = pt.edition_id
            WHERE pt.researcher_id = (SELECT researcher_id FROM participant WHERE id=$${vals.length})
              AND ed2.conference_id = (SELECT ed3.conference_id FROM edition ed3 JOIN participant pt3 ON pt3.edition_id=ed3.id WHERE pt3.id=$${vals.length})
        )`;
    }
    if (reviewId) {
        vals.push(reviewId);
        q += ` AND rn.review_id = $${vals.length}`;
    }
    if (commentId) {
        vals.push(commentId);
        q += ` AND cn.comment_id = $${vals.length}`;
    }
    if (editionId && !paperId && !participantId && !reviewId && !commentId && !conferenceId && !topicId && !editionNoteId && !targetAuthorId && !researcherId && !assignmentId && !decisionPaperId) {
        vals.push(editionId);
        q += ` AND n.edition_id = $${vals.length}`;
    } else if (editionId && !conferenceId && !editionNoteId) {
        vals.push(editionId);
        q += ` AND n.edition_id = $${vals.length}`;
    }
    if (conferenceId) {
        vals.push(conferenceId);
        q += ` AND EXISTS (
            SELECT 1 FROM conference_note cn2
            WHERE cn2.note_id = n.id AND cn2.conference_id = $${vals.length}
        )`;
    }
    if (topicId) {
        vals.push(topicId);
        q += ` AND tn.topic_id = $${vals.length}`;
    }
    if (editionNoteId) {
        vals.push(editionNoteId);
        q += ` AND edn.edition_id = $${vals.length}`;
    }
    if (targetAuthorId) {
        vals.push(targetAuthorId);
        q += ` AND an.author_participant_id IN (
            SELECT pt.id FROM participant pt JOIN edition ed2 ON ed2.id=pt.edition_id
            WHERE pt.researcher_id = (SELECT researcher_id FROM participant WHERE id=$${vals.length})
        )`;
    }
    if (researcherId) {
        vals.push(researcherId);
        q += ` AND rnn.researcher_id = $${vals.length}`;
    }
    if (assignmentId) {
        vals.push(assignmentId);
        q += ` AND asn.assignment_id = $${vals.length}`;
    }
    if (decisionPaperId) {
        vals.push(decisionPaperId);
        q += ` AND dn.paper_id = $${vals.length}`;
    }

    q += ` ORDER BY n.created_at ASC`;
    const res = await db.query(q, vals);
    return res.rows;
}

async function updateNote(id, text) {
    const res = await db.query(
        'UPDATE note SET text = $1 WHERE id = $2 RETURNING *',
        [text, id]
    );
    return res.rows[0] || null;
}

async function deleteNote(id) {
    const res = await db.query('DELETE FROM note WHERE id = $1 RETURNING *', [id]);
    return res.rows[0] || null;
}

// Conference-wide notes also carry the edition they were written in. They are not that edition's.
async function deleteNotesByEdition(editionId) {
    const res = await db.query(`DELETE FROM note n WHERE n.edition_id = $1
        AND NOT EXISTS (SELECT 1 FROM conference_note c WHERE c.note_id = n.id) RETURNING *`, [editionId]);
    return res.rows;
}

async function deleteNotesByConferenceSeries(conferenceId) {
    const res = await db.query('DELETE FROM note WHERE id IN (SELECT note_id FROM conference_note WHERE conference_id = $1) RETURNING *', [conferenceId]);
    return res.rows;
}

module.exports = {
    createNote,
    listNotes,
    updateNote,
    deleteNote,
    deleteNotesByEdition,
    deleteNotesByConferenceSeries
};
