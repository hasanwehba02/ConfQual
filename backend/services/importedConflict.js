// Only call these SQL builders with static aliases and parameter placeholders. An inner
// alias equal to the caller's would hide it, so avoid the short names callers use.

// True when "person" is an author of the source paper or is named in a conflict with it.
const involved = source => `(
                EXISTS (SELECT 1 FROM paper_author_new a WHERE a.workspace_id = person.workspace_id
                    AND a.paper_id = ${source}.paper_id AND a.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM conflict declared WHERE declared.workspace_id = person.workspace_id
                    AND declared.paper_id = ${source}.paper_id AND declared.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM person_conflict pc
                    JOIN paper_author_new a ON a.workspace_id = pc.workspace_id
                        AND a.participant_id = pc.author_participant_id AND a.paper_id = ${source}.paper_id
                    WHERE pc.workspace_id = person.workspace_id AND pc.edition_id = person.edition_id
                        AND pc.evaluator_participant_id = person.id))`;

// The same people, found from the paper: its authors and everyone named in a conflict with it.
const involvedPeople = source => `(SELECT a.participant_id FROM paper_author_new a
                WHERE a.workspace_id = ${source}.workspace_id AND a.paper_id = ${source}.paper_id
            UNION ALL SELECT declared.participant_id FROM conflict declared
                WHERE declared.workspace_id = ${source}.workspace_id AND declared.paper_id = ${source}.paper_id
            UNION ALL SELECT pc.evaluator_participant_id FROM paper_author_new a
                JOIN person_conflict pc ON pc.workspace_id = a.workspace_id AND pc.author_participant_id = a.participant_id
                WHERE a.workspace_id = ${source}.workspace_id AND a.paper_id = ${source}.paper_id AND pc.edition_id = ${source}.edition_id)`;
const involvedPerson = source => `${involvedPeople(source)} named
                JOIN participant person ON person.id = named.participant_id
                    AND person.workspace_id = ${source}.workspace_id AND person.edition_id = ${source}.edition_id
                JOIN researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)`;

// A person the import gave no address and who claimed no imported paper. For use with involvedPerson.
const withoutIdentity = `COALESCE(lower(trim(r.email)), '') IN ('', 'hidden')
                    AND NOT EXISTS (SELECT 1 FROM native_import_continuation claim
                        JOIN participant claimant ON claimant.id = claim.participant_id
                        WHERE claimant.researcher_id = r.id AND claim.workspace_id = r.workspace_id AND claim.status IN ('claimed', 'linked'))`;

// Everyone a chair named for a row or person of this paper that the import could not identify.
const namedByChair = source => `(SELECT unnest(said.emails) AS address FROM import_conflict_settled said
            LEFT JOIN import_unmatched_row dropped ON dropped.id = said.row_id
            WHERE said.edition_id = ${source}.edition_id AND (dropped.paper_id = ${source}.paper_id
                OR (dropped.id IS NOT NULL AND dropped.paper_id IS NULL) OR said.participant_id IN ${involvedPeople(source)}))`;

function importedConflict(source, email) {
    // The last part covers a person an operator identified in the kept record.
    return `(EXISTS (
        SELECT 1 FROM ${involvedPerson(source)} WHERE lower(trim(r.email)) = ${email}
    ) OR EXISTS (
        SELECT 1 FROM ${namedByChair(source)} said WHERE said.address = ${email}
    ) OR EXISTS (
        SELECT 1 FROM native_import_continuation kept WHERE kept.workspace_id = ${source}.workspace_id
            AND kept.paper_id = ${source}.paper_id AND kept.source_conflicts IS NOT NULL AND import_conflict_key(kept.id, ${email}) = ANY (kept.source_conflicts)
    ))`;
}

// The same for a person known by account: claiming an imported paper proved who they are,
// even if their address is missing from this one.
function importedAccountConflict(source, account) {
    return `(EXISTS (
        SELECT 1 FROM native_import_continuation claim
        JOIN participant claimant ON claimant.workspace_id = claim.workspace_id AND claimant.id = claim.participant_id
        JOIN participant person ON person.workspace_id = claimant.workspace_id AND person.researcher_id = claimant.researcher_id
        WHERE claim.claimed_by = ${account} AND claim.status IN ('claimed', 'linked')
            AND person.workspace_id = ${source}.workspace_id AND person.edition_id = ${source}.edition_id
            AND ${involved(source)}
    ) OR EXISTS (
        SELECT 1 FROM native_import_continuation kept WHERE kept.workspace_id = ${source}.workspace_id
            AND kept.paper_id = ${source}.paper_id AND kept.source_conflicts IS NOT NULL AND import_conflict_key(kept.id, ${account}::text) = ANY (kept.source_conflicts)
    ))`;
}

// Everyone the two functions above find in the live import, as one list of addresses and account
// IDs. For checking many people at once: join it instead of testing each pair.
const importedIdentities = source => `(SELECT lower(trim(r.email)) AS identity FROM ${involvedPerson(source)}
    UNION ALL SELECT said.address FROM ${namedByChair(source)} said
    UNION ALL SELECT claim.claimed_by::text FROM ${involvedPerson(source)}
        JOIN participant claimant ON (claimant.workspace_id, claimant.researcher_id) = (person.workspace_id, person.researcher_id)
        JOIN native_import_continuation claim ON (claim.workspace_id, claim.participant_id) = (claimant.workspace_id, claimant.id)
            AND claim.status IN ('claimed', 'linked'))`;

function importedSourceMissing(source) {
    return `NOT EXISTS (SELECT 1 FROM paper p WHERE p.workspace_id = ${source}.workspace_id
        AND p.edition_id = ${source}.edition_id AND p.id = ${source}.paper_id AND NOT COALESCE(p.is_deleted, false))`;
}

// True when the import still has the paper but lists nobody as its author.
function importedWithoutAuthors(source) {
    return `(NOT ${importedSourceMissing(source)} AND NOT EXISTS (SELECT 1 FROM paper_author_new a
        WHERE a.workspace_id = ${source}.workspace_id AND a.paper_id = ${source}.paper_id))`;
}

// True when the record does not say who one of its conflicts belongs to, or nothing is left of
// it. The source needs a source_conflicts column. What was kept or corrected there settles the
// question, then a correction made for an earlier nomination, and then the live import with the
// answers of its chairs, read by the same rule as import_conflict_keys in migration 043.
function importedUnidentified(source) {
    return `(CASE WHEN ${source}.source_conflicts IS NOT NULL
        THEN array_to_string(${source}.source_conflicts, ' ') LIKE '%unknown:%'
        ELSE (NOT EXISTS (SELECT 1 FROM paper sound WHERE sound.workspace_id = ${source}.workspace_id
                AND sound.id = ${source}.paper_id AND (sound.conflicts_complete OR import_rows_settled(sound.id)))
            OR NOT EXISTS (SELECT 1 FROM paper_author_new a WHERE a.workspace_id = ${source}.workspace_id AND a.paper_id = ${source}.paper_id)
            OR EXISTS (SELECT 1 FROM ${involvedPerson(source)}
                WHERE ${withoutIdentity}
                    AND NOT EXISTS (SELECT 1 FROM import_conflict_settled said WHERE said.participant_id = person.id)))
            AND NOT EXISTS (SELECT 1 FROM native_import_continuation settled WHERE settled.workspace_id = ${source}.workspace_id
                AND settled.paper_id = ${source}.paper_id AND array_to_string(settled.source_conflicts, ' ') NOT LIKE '%unknown:%')
        END)`;
}

module.exports = { importedConflict, importedAccountConflict, importedSourceMissing, importedUnidentified, importedWithoutAuthors, importedIdentities, involvedPerson, withoutIdentity };
