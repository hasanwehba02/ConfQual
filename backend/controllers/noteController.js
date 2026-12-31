const noteRepo = require('../repositories/noteRepository');
const { asyncHandler } = require('../middleware/errorHandler');
const { requireEdition } = require('../repositories/analytics/helpers');
const { NotFoundError, ValidationError } = require('../utils/appError');

const listNotes = asyncHandler(async (req, res) => {
    const {
        paperId,
        participantId,
        editionId,
        reviewId,
        commentId,
        conferenceId,
        editionNoteId,
        topicId,
        targetAuthorId,
        researcherId,
        assignmentId,
        decisionPaperId
    } = req.query;

    const notes = await noteRepo.listNotes({
        paperId: paperId ? parseInt(paperId, 10) : undefined,
        participantId: participantId ? parseInt(participantId, 10) : undefined,
        editionId: editionId ? parseInt(editionId, 10) : undefined,
        reviewId: reviewId ? parseInt(reviewId, 10) : undefined,
        commentId: commentId ? parseInt(commentId, 10) : undefined,
        conferenceId: conferenceId ? (await requireEdition(conferenceId)).conference_id : undefined,
        editionNoteId: editionNoteId ? parseInt(editionNoteId, 10) : undefined,
        topicId: topicId ? parseInt(topicId, 10) : undefined,
        targetAuthorId: targetAuthorId ? parseInt(targetAuthorId, 10) : undefined,
        researcherId: researcherId ? parseInt(researcherId, 10) : undefined,
        assignmentId: assignmentId ? parseInt(assignmentId, 10) : undefined,
        decisionPaperId: decisionPaperId ? parseInt(decisionPaperId, 10) : undefined
    });
    res.json(notes);
});

const createNote = asyncHandler(async (req, res) => {
    const {
        text,
        paperId,
        participantId,
        reviewId,
        commentId,
        editionId,
        conferenceId,
        editionNoteId,
        topicId,
        targetAuthorId,
        researcherId,
        assignmentId,
        decisionPaperId,
        authorParticipantId
    } = req.body;

    if (!text || !text.trim()) throw new ValidationError('text required');

    const namedEdition = editionId || req.query.editionId || editionNoteId || conferenceId;
    const conference = conferenceId ? await requireEdition(conferenceId) : null;

    const note = await noteRepo.createNote({
        text: text.trim(),
        authorParticipantId: authorParticipantId ? parseInt(authorParticipantId, 10) : null,
        editionId: namedEdition ? (await requireEdition(namedEdition)).id : null,
        paperId: paperId ? parseInt(paperId, 10) : null,
        participantId: participantId ? parseInt(participantId, 10) : null,
        reviewId: reviewId ? parseInt(reviewId, 10) : null,
        commentId: commentId ? parseInt(commentId, 10) : null,
        conferenceId: conference?.conference_id,
        editionNoteId: editionNoteId ? parseInt(editionNoteId, 10) : null,
        topicId: topicId ? parseInt(topicId, 10) : null,
        targetAuthorId: targetAuthorId ? parseInt(targetAuthorId, 10) : null,
        researcherId: researcherId ? parseInt(researcherId, 10) : null,
        assignmentId: assignmentId ? parseInt(assignmentId, 10) : null,
        decisionPaperId: decisionPaperId ? parseInt(decisionPaperId, 10) : null
    });

    res.json(note);
});

const updateNote = asyncHandler(async (req, res) => {
    const { text } = req.body;
    if (!text || !text.trim()) throw new ValidationError('text required');
    const noteId = parseInt(req.params.id, 10);
    if (isNaN(noteId)) throw new ValidationError('Invalid note id');

    const note = await noteRepo.updateNote(noteId, text.trim());
    if (!note) throw new NotFoundError('Note not found');
    res.json(note);
});

const deleteNote = asyncHandler(async (req, res) => {
    const noteId = parseInt(req.params.id, 10);
    if (isNaN(noteId)) throw new ValidationError('Invalid note id');
    await noteRepo.deleteNote(noteId);
    res.json({ ok: true });
});

const deleteNotesByEdition = asyncHandler(async (req, res) => {
    await noteRepo.deleteNotesByEdition((await requireEdition(req.query.editionId, req.query.conferenceId)).id);
    res.json({ ok: true });
});

const deleteNotesByConference = asyncHandler(async (req, res) => {
    await noteRepo.deleteNotesByConferenceSeries((await requireEdition(req.params.id)).conference_id);
    res.json({ ok: true });
});

module.exports = {
    listNotes,
    createNote,
    updateNote,
    deleteNote,
    deleteNotesByEdition,
    deleteNotesByConference
};
