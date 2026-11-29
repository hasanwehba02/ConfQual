const importConference = require("./importers/conferenceImporter");
const importProgramCommittee = require("./importers/programCommitteeImporter");
const importSubmissions = require("./importers/submissionImporter");
const importAuthors = require("./importers/authorImporter");
const importAssignments = require("./importers/assignmentImporter");
const importBids = require("./importers/bidImporter");
const importConflicts = require("./importers/conflictImporter");
const importReviews = require("./importers/reviewImporter");
const importComments = require("./importers/commentImporter");
const importMetaReviews = require("./importers/metaReviewImporter");
const importTopics = require("./importers/topicImporter");
const client = require("../config/database");
const paperRepository = require("../repositories/paperRepository");
const participantRepository = require("../repositories/participantRepository");

const { runWithFileContext } = require("./workbookReader");

async function runImporter(filePath, meta = {}, layout, options = {}) {
    const workspaceId = client.getWorkspaceId();
    const checkpoint = () => {
        if (options.signal?.aborted) {
            const { ImportCancelledError } = require('../services/importStatusStore');
            throw new ImportCancelledError();
        }
    };
    const executeImport = async () => {
        console.log("Starting ConfQual import...\n");
        
        try {
            const result = await client.withTransaction(async () => {
                checkpoint();
                const conference = await importConference(meta);
                if (options.beforeCommit) {
                    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [7272, conference.id]);
                    const { rows: [edition] } = await client.query(`
                        SELECT EXISTS (SELECT 1 FROM paper WHERE edition_id = $1)
                            OR EXISTS (SELECT 1 FROM participant WHERE edition_id = $1)
                            OR EXISTS (SELECT 1 FROM import_run WHERE edition_id = $1 AND status = 'done') AS populated`, [conference.id]);
                    if (edition.populated) {
                        const { ImportFormatError } = require('../utils/appError');
                        throw new ImportFormatError('This edition already has data. Choose a different conference year or delete this edition before replacing it.');
                    }
                }

                console.log("");

                // Validate the paper layout before processing dependent sheets.
                checkpoint();
                await importSubmissions(conference, layout);
                for (const field of layout?.customFields ?? []) {
                    await client.query(
                        `INSERT INTO submission_custom_field (edition_id, name, type, visibility, paper_values)
                         VALUES ($1, $2, $3, $4, $5)
                         ON CONFLICT (workspace_id, edition_id, lower(name)) DO UPDATE SET
                           name = excluded.name, type = excluded.type, visibility = excluded.visibility,
                           paper_values = excluded.paper_values`,
                        [conference.id, field.name, field.type, field.visibility, field.paperValues]
                    );
                }
                checkpoint();
                await importProgramCommittee(conference);
                const summary = await importAuthors(conference, layout);

                // Build shared lookup maps ONCE after foundational tables are populated.
                // All downstream importers receive these maps to avoid redundant SELECT queries.
                const context = {
                    paperMap:       await paperRepository.getIdMap(conference.id),
                    participantMap: await participantRepository.getParticipantIdMap(conference.id),
                    deferSentiment: true
                };

                for (const importer of [importAssignments, importBids, importConflicts, importReviews,
                    importComments, importMetaReviews, importTopics]) {
                    checkpoint();
                    await importer(conference, context);
                }
                checkpoint();
                const { rows: [counts] } = await client.query(
                    `SELECT
                        (SELECT count(*)::int FROM paper WHERE edition_id = $1) AS papers,
                        (SELECT count(*)::int FROM participant WHERE edition_id = $1) AS participants,
                        (SELECT count(*)::int FROM paper_author_new pa JOIN paper p ON p.id = pa.paper_id WHERE p.edition_id = $1) AS author_links,
                        (SELECT count(*)::int FROM assignment a JOIN paper p ON p.id = a.paper_id WHERE p.edition_id = $1) AS assignments,
                        (SELECT count(*)::int FROM bid b JOIN paper p ON p.id = b.paper_id WHERE p.edition_id = $1) AS bids,
                        (SELECT count(*)::int FROM conflict c JOIN paper p ON p.id = c.paper_id WHERE p.edition_id = $1) AS conflicts,
                        (SELECT count(*)::int FROM review r JOIN paper p ON p.id = r.paper_id WHERE p.edition_id = $1) AS reviews,
                        (SELECT count(*)::int FROM comment c JOIN paper p ON p.id = c.paper_id WHERE p.edition_id = $1) AS comments,
                        (SELECT count(*)::int FROM meta_review m JOIN paper p ON p.id = m.paper_id WHERE p.edition_id = $1) AS metareviews`,
                    [conference.id]
                );
                const reconciliation = {
                    editionId: conference.id,
                    authorSummary: summary,
                    reconciliation: { totals: counts, authors: summary }
                };
                checkpoint();
                if (options.beforeCommit) await options.beforeCommit(reconciliation);
                return reconciliation;
            });
            console.log("\nImport Complete! All data committed to database.");
            try {
                const { scheduleImportedSentiment } = require('../services/sentimentJobs');
                scheduleImportedSentiment(workspaceId, result.editionId);
            } catch (error) {
                console.error('Could not schedule post-import sentiment analysis', error);
            }
            return result;
        } catch (error) {
            console.error("\nImport failed");
            throw error;
        }
    };

    if (filePath) {
        return runWithFileContext(filePath, executeImport, layout?.workbook);
    }
    return executeImport();
}

module.exports = runImporter;

if (require.main === module) {
    const args = process.argv.slice(2);
    runImporter(args[0]).then(() => {
        process.exit(0);
    }).catch(() => {
        console.error('Import failed');
        process.exit(1);
    });
}
