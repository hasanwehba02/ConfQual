const { readWorkbook } = require("../workbookReader");
const editionRepository = require("../../repositories/editionRepository");
const db = require('../../config/database');
const { ImportFormatError } = require('../../utils/appError');

async function importConference(meta = {}) {
    const workbook = await readWorkbook();
    const sheet = workbook.getWorksheet("Submissions");

    let conferenceName = meta.name || "Imported conference";
    let shortName = meta.shortName || null;
    let year = meta.year || null;

    // Only auto-detect if user didn't provide a name
    if (!meta.name) {
        // Try to extract conference name from the workbook title property
        if (workbook.title && typeof workbook.title === 'string' && workbook.title.trim() && workbook.title.trim() !== '#') {
            conferenceName = workbook.title.trim();
        } else if (workbook.subject && typeof workbook.subject === 'string' && workbook.subject.trim()) {
            conferenceName = workbook.subject.trim();
        } else if (workbook.description && typeof workbook.description === 'string' && workbook.description.trim()) {
            conferenceName = workbook.description.trim();
        } else if (sheet) {
            let found = false;
            for (let rowNum = 1; rowNum <= 5; rowNum++) {
                const cell = sheet.getCell(`A${rowNum}`).value;
                if (cell && typeof cell === 'string' && cell.trim() && cell.trim() !== '#') {
                    conferenceName = cell.trim();
                    found = true;
                    break;
                }
            }
            if (!found && sheet.name && sheet.name !== 'Submissions') {
                conferenceName = sheet.name;
            }
        }

        const yearMatch = conferenceName.match(/\b(20\d{2})\b/);
        if (yearMatch) year = parseInt(yearMatch[1]);
        shortName = conferenceName.replace(/\s*\d{4}\s*.*/, "").trim() || conferenceName;
    }

    // edition.year is NOT NULL in the schema; fall back to the current year
    // when no year was provided or could be auto-detected.
    if (!year) {
        year = new Date().getFullYear();
    }

    // Create or find conference series
    const series = meta.seriesId ? (await db.query(
        'SELECT id, name, acronym FROM conference_series WHERE id = $1', [meta.seriesId]
    )).rows[0] : await editionRepository.findOrCreateConferenceSeries({
        name: conferenceName,
        acronym: shortName
    });
    if (!series) throw new ImportFormatError('The selected conference no longer exists.');

    // Create or find edition
    const edition = await editionRepository.findOrCreateEdition({
        conferenceId: series.id,
        year: year
    });
    if (edition.native_draft_id && !meta.fromConference) {
        throw new ImportFormatError('This edition shows a conference run in ConfQual. Use another name or year for the import.');
    }

    console.log('Conference imported');

    // Seed alert rules for this edition
    try {
        const { ensureAlertRulesForEdition } = require("../../repositories/analytics/helpers");
        await ensureAlertRulesForEdition(edition.id);
    } catch {
        console.warn('Could not seed alert rules');
    }

    // Return edition object with series info for use by other importers
    return {
        ...edition,
        conferenceName: series.name,
        shortName: series.acronym,
        conferenceId: series.id
    };
}

module.exports = importConference;
