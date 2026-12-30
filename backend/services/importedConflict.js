// Only call these SQL builders with static aliases and parameter placeholders. An inner
// alias equal to the caller's would hide it, so avoid the short names callers use.
function importedConflict(source, email) {
    // The second part covers a person an operator identified in the kept record.
    return `(EXISTS (
        SELECT 1 FROM participant person
        JOIN researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)
        WHERE person.workspace_id = ${source}.workspace_id AND person.edition_id = ${source}.edition_id
            AND lower(trim(r.email)) = ${email}
            AND (
                EXISTS (SELECT 1 FROM paper_author_new a WHERE a.workspace_id = person.workspace_id
                    AND a.paper_id = ${source}.paper_id AND a.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM conflict declared WHERE declared.workspace_id = person.workspace_id
                    AND declared.paper_id = ${source}.paper_id AND declared.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM person_conflict pc
                    JOIN paper_author_new a ON a.workspace_id = pc.workspace_id
                        AND a.participant_id = pc.author_participant_id AND a.paper_id = ${source}.paper_id
                    WHERE pc.workspace_id = person.workspace_id AND pc.edition_id = person.edition_id
                        AND pc.evaluator_participant_id = person.id)
            )
    ) OR EXISTS (
        SELECT 1 FROM native_import_continuation kept WHERE kept.workspace_id = ${source}.workspace_id
            AND kept.paper_id = ${source}.paper_id AND import_conflict_key(kept.id, ${email}) = ANY (kept.source_conflicts)
    ))`;
}

function importedSourceMissing(source) {
    return `NOT EXISTS (SELECT 1 FROM paper p WHERE p.workspace_id = ${source}.workspace_id
        AND p.edition_id = ${source}.edition_id AND p.id = ${source}.paper_id AND NOT COALESCE(p.is_deleted, false))`;
}

module.exports = { importedConflict, importedSourceMissing };
