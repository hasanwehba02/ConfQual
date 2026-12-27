// Only call these SQL builders with static aliases and parameter placeholders.
function importedConflict(source, email) {
    return `EXISTS (
        SELECT 1 FROM participant person
        JOIN researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)
        WHERE person.workspace_id = ${source}.workspace_id AND person.edition_id = ${source}.edition_id
            AND lower(trim(r.email)) = ${email}
            AND (
                EXISTS (SELECT 1 FROM paper_author_new a WHERE a.workspace_id = person.workspace_id
                    AND a.paper_id = ${source}.paper_id AND a.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM conflict c WHERE c.workspace_id = person.workspace_id
                    AND c.paper_id = ${source}.paper_id AND c.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM person_conflict pc
                    JOIN paper_author_new a ON a.workspace_id = pc.workspace_id
                        AND a.participant_id = pc.author_participant_id AND a.paper_id = ${source}.paper_id
                    WHERE pc.workspace_id = person.workspace_id AND pc.edition_id = person.edition_id
                        AND pc.evaluator_participant_id = person.id)
            )
    )`;
}

function importedSourceMissing(source) {
    return `NOT EXISTS (SELECT 1 FROM paper p WHERE p.workspace_id = ${source}.workspace_id
        AND p.edition_id = ${source}.edition_id AND p.id = ${source}.paper_id AND NOT COALESCE(p.is_deleted, false))`;
}

// For one named chair: uses the conflicts kept by migration 024 once the source is
// deleted. A deleted source with nothing kept is unknown, so it still counts.
function importedConflictKept(source, email) {
    return `(${importedConflict(source, email)} OR (NOT EXISTS (SELECT 1 FROM paper p
        WHERE p.workspace_id = ${source}.workspace_id AND p.id = ${source}.paper_id) AND
        COALESCE(encode(sha256(convert_to(${source}.id::text || ${email}::text, 'UTF8')), 'hex')
            = ANY(${source}.source_conflicts), true)))`;
}

module.exports = { importedConflict, importedSourceMissing, importedConflictKept };
