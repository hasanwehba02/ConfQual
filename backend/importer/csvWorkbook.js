const ExcelJS = require('exceljs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { limits, withinLimit } = require('./workbookLimits');
const { ImportFormatError } = require('../utils/appError');

// Several CSV files travel through the upload as one file with this extension, so that hashing,
// clean-up and the importers treat them like one workbook.
const BUNDLE = '.csvs';

// Sheet names the importers read, with the other names a file may have.
const SHEETS = {
    'Submissions': [], 'Program committee': [], 'Authors': ['Authors sheet'],
    'Submission assignment': ['Assignments'], 'Bids': ['Paper bids', 'Paper bidding', 'Bidding'],
    'Conflicts of interest': ['Conflict of interest', 'Conflicts'],
    'Reviews': [], 'Superseded reviews': [], 'Comments': [], 'Metareviews': [],
    'PC topics': ['Reviewer topics'], 'Submission topics': ['Paper topics']
};
const normalize = name => name.toLowerCase().replace(/[\s_-]+/g, '').replace(/s$/, '');
const sheetNames = new Map(Object.entries(SHEETS).flatMap(([name, others]) => [name, ...others].map(label => [normalize(label), name])));

const shownName = file => file.originalname.replace(/\p{Cc}/gu, '').slice(0, 100);

function sheetNameFor(file) {
    // "Submissions (1).csv" is a repeated download, "CAiSE - Submissions.csv" a sheet saved from a spreadsheet app.
    const base = path.basename(file.originalname, path.extname(file.originalname)).replace(/\s*\(\d+\)$/, '');
    const name = sheetNames.get(normalize(base)) ?? sheetNames.get(normalize(base.split(' - ').pop()));
    if (!name) {
        throw new ImportFormatError(`${shownName(file)} is not named after a sheet. Rename it to one of: ${Object.keys(SHEETS).join(', ')}.`);
    }
    return name;
}

async function decode(file) {
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(file.path));
    } catch (error) {
        if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    }
    if (text === undefined || text.includes('\0')) {
        throw new ImportFormatError(`${shownName(file)} is not UTF-8 text. Save it again as "CSV UTF-8" and upload it once more.`);
    }
    return text.replace(/\r\n?/g, '\n');
}

async function combineCsvFiles(files) {
    withinLimit(files.reduce((total, file) => total + file.size, 0) <= limits.fileBytes &&
        files.every(file => file.size <= limits.partBytes), 'uploaded file size');
    const sheets = new Map();
    for (const file of files) {
        const name = sheetNameFor(file);
        if (sheets.has(name)) throw new ImportFormatError(`Two files hold the ${name} sheet. Upload one file for each sheet.`);
        sheets.set(name, await decode(file));
    }
    // The order of selection must not change the fingerprint of the upload.
    const combined = { path: files[0].path + BUNDLE, originalname: files.map(shownName).sort().join(', ') };
    await fs.writeFile(combined.path, JSON.stringify([...sheets].sort(([a], [b]) => a < b ? -1 : 1)), { mode: 0o600 });
    return combined;
}

function delimiterOf(text) {
    // A quoted heading can contain any of them.
    const heading = /^(?:"[^"]*"|[^"\n])*/.exec(text.slice(0, 65536))[0].replace(/"[^"]*"/g, '');
    const count = character => heading.split(character).length;
    return [',', ';', '\t'].reduce((best, character) => count(character) > count(best) ? character : best);
}

function cellReader(workbook, sheetName, budget) {
    const headings = [];
    return (value, index) => {
        withinLimit(index < limits.columns, 'worksheet dimensions');
        if (value === '') return undefined;
        withinLimit(++budget.cells <= limits.cells, 'workbook cell count');
        const text = value.trim();
        const row = workbook.getWorksheet(sheetName).rowCount + 1;
        if (row === 1) headings[index] = text.toLowerCase();
        else if (/^(submitted|last updated|date)$/.test(headings[index]) && /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/.test(text)) {
            // PostgreSQL would read 03/04/2026 as March 4, whatever the writer meant.
            throw new ImportFormatError(`${sheetName}, row ${row}: the order of day and month in ${text.slice(0, 20)} is unclear. Write dates as 2026-04-30.`);
        } else if (/^total score$/.test(headings[index]) && /^[+-]?\d+,\d+$/.test(text)) return Number(text.replace(',', '.'));
        // Spreadsheet apps save a ticked box as TRUE.
        else if (/^corresponding\??$/.test(headings[index]) && /^true$/i.test(text)) return true;
        // The review layout is recognized by its number cells. Only numbers that keep their exact text are converted.
        const number = Number(value);
        return Number.isFinite(number) && String(number) === value ? number : value;
    };
}

async function readCsvWorkbook(filePath) {
    const workbook = new ExcelJS.Workbook();
    const budget = { rows: 0, cells: 0 };
    for (const [sheetName, text] of JSON.parse(await fs.readFile(filePath, 'utf8'))) {
        try {
            const sheet = await workbook.csv.read(Readable.from([text]), {
                sheetName, map: cellReader(workbook, sheetName, budget),
                parserOptions: { delimiter: delimiterOf(text), maxRows: limits.sheetRows + 1 }
            });
            budget.rows += sheet.rowCount;
            withinLimit(sheet.rowCount <= limits.sheetRows && budget.rows <= limits.rows, 'worksheet row count');
        } catch (error) {
            if (error instanceof ImportFormatError) throw error;
            throw new ImportFormatError(`The ${sheetName} file is not valid CSV. Look for a quotation mark that is not closed, or save the file as CSV again.`);
        }
    }
    return workbook;
}

module.exports = { BUNDLE, combineCsvFiles, readCsvWorkbook };
