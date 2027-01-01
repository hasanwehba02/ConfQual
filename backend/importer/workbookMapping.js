const mapPaper = require('./mappers/paperMapper');
const mapAuthor = require('./mappers/authorMapper');
const mapCommitteeMember = require('./mappers/programCommitteeMapper');
const { extractValue } = require('../utils/excelHelper');
const { ValidationError } = require('../utils/appError');
const { authorWarning } = require('../utils/authorWarning');
const { createHash } = require('node:crypto');
const { ValueType } = require('exceljs');

const AUTHOR_SHEETS = ['Authors', 'authors', 'Author', 'author', 'Authors sheet'];
const FIELDS = {
    submissions: [
        { key: 'submissionId', label: 'Submission number', headers: ['#', 'submission #', 'submission id', 'paper #', 'paper id', 'id'] },
        { key: 'title', label: 'Title', headers: ['title', 'paper title', 'submission title'] }
    ],
    authors: [
        { key: 'submissionId', label: 'Submission number', headers: ['submission #', 'submission id', 'paper #', 'paper id'] },
        { key: 'personId', label: 'Author person number', headers: ['person #', 'member #', 'person id', 'author id'] }
    ]
};

function validateCustomFields(fields) {
    if (!Array.isArray(fields) || fields.length > 16) throw new ValidationError('Choose up to 16 custom fields.');
    const columns = new Set();
    const names = new Set();
    for (const field of fields) {
        if (!field || Object.keys(field).some(key => !['column', 'name', 'type', 'visibility'].includes(key)) ||
            !Number.isInteger(field.column) || field.column < 1 || field.column > 128 ||
            !['text', 'number', 'boolean'].includes(field.type) || !['chairs', 'workspace'].includes(field.visibility)) {
            throw new ValidationError('Choose a source column, type and visibility for each custom field.');
        }
        const name = typeof field.name === 'string' ? field.name.trim() : '';
        if (!name || name.length > 80 || /\p{Cc}/u.test(name)) throw new ValidationError('Enter a field name of 1 to 80 characters.');
        if (names.has(name.toLowerCase()) || columns.has(field.column)) {
            throw new ValidationError('Give each custom field its own name and source column.');
        }
        field.name = name;
        names.add(name.toLowerCase());
        columns.add(field.column);
    }
}

function parseMapping(value) {
    if (value === undefined) return undefined;
    try {
        const mapping = JSON.parse(value);
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error();
        for (const [sheetKey, columns] of Object.entries(mapping)) {
            if (sheetKey === 'customFields') {
                validateCustomFields(columns);
                continue;
            }
            if (!Object.hasOwn(FIELDS, sheetKey) || !columns || typeof columns !== 'object' || Array.isArray(columns)) {
                throw new Error();
            }
            for (const [key, index] of Object.entries(columns)) {
                if (!FIELDS[sheetKey].some(field => field.key === key) ||
                    (index !== null && (!Number.isInteger(index) || index < 1))) throw new Error();
            }
        }
        return mapping;
    } catch (error) {
        if (error instanceof ValidationError) throw error;
        throw new ValidationError('Invalid workbook mapping. Preview the workbook again and choose columns from the list.');
    }
}

function externalId(value) {
    const text = String(value ?? '').trim();
    const number = Number(text);
    return /^\d+$/.test(text) && number > 0 && number <= 2147483647 ? String(number) : null;
}

function headerMapFor(sheet) {
    const headers = Object.create(null);
    sheet.getRow(1).eachCell((cell, index) => {
        const name = cell.text.trim().toLowerCase();
        if (name) headers[name] = Object.hasOwn(headers, name) ? null : index;
    });
    return headers;
}

function describeSheet(sheet, fields, requested) {
    const columnCount = sheet.columnCount;
    if (columnCount > 128) {
        throw new ValidationError('Preview supports up to 128 columns per sheet. Remove unused columns and try again.');
    }
    const headers = headerMapFor(sheet);
    const selected = {};
    const issues = [];
    for (const field of fields) {
        const matches = field.headers.map(label => headers[label]).filter(index => index !== undefined);
        const index = Object.hasOwn(requested, field.key)
            ? requested[field.key]
            : matches.length === 1 ? matches[0] : null;
        selected[field.key] = index && index <= columnCount ? index : null;
    }
    const indexes = Object.values(selected).filter(Boolean);
    const complete = indexes.length === fields.length && new Set(indexes).size === indexes.length;

    const examples = [];
    let populated = 0;
    sheet.eachRow((row, number) => {
        if (number < 2) return;
        populated++;
        if (examples.length < 3) examples.push(row);
    });

    if (populated || fields === FIELDS.submissions) {
        for (const field of fields) {
            if (!selected[field.key]) issues.push(`Choose a column for ${field.label.toLowerCase()}.`);
        }
        if (new Set(indexes).size !== indexes.length) issues.push('Choose a different column for each required field.');
    }

    const columns = Array.from({ length: columnCount }, (_, position) => {
        const index = position + 1;
        return {
            index,
            label: sheet.getRow(1).getCell(index).text.trim().slice(0, 120),
            samples: examples.map(row => row.getCell(index).text.slice(0, 120))
        };
    });
    return { selected, issues, columns, complete, populated, headers };
}

function paperColumns(headers, selected) {
    const auto = header => {
        const index = headers[header];
        return index !== selected.submissionId && index !== selected.title ? index : undefined;
    };
    return {
        ...selected,
        submittedAt: auto('submitted'),
        lastUpdatedAt: auto('last updated'),
        decision: auto('decision'),
        notified: auto('notified'),
        reviewsSent: auto('reviews sent'),
        deleted: auto('deleted')
    };
}

function customCellValue(cell, type) {
    if (cell.type === ValueType.Formula || cell.type === ValueType.Error) return undefined;
    const text = cell.text.trim();
    if (!text) return null;
    if (type === 'text') return text.includes('\0') ? undefined : text;
    if (type === 'number') {
        const value = Number(text);
        return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(value) ? value : undefined;
    }
    if (/^(true|yes|1|✓|✔)$/i.test(text)) return true;
    if (/^(false|no|0)$/i.test(text)) return false;
    return undefined;
}

function collectMappedPapers(sheet, columns, exclude, customFields, issues) {
    const papers = new Map();
    const invalidFields = new Set();
    sheet.eachRow((row, number) => {
        if (number < 2) return;
        const paper = mapPaper(row, null, undefined, columns);
        const id = externalId(paper.externalSubmissionId);
        if (!id) exclude(number, 'Missing or invalid submission number');
        else if (!String(paper.title ?? '').trim()) exclude(number, 'Missing title');
        else if (papers.has(id)) exclude(number, 'Duplicate submission number');
        else {
            papers.set(id, { ...paper, externalSubmissionId: id });
            for (const field of customFields) {
                const value = customCellValue(row.getCell(field.column), field.type);
                if (value === undefined) {
                    if (!invalidFields.has(field.column)) {
                        issues.push(`${field.name} has an invalid ${field.type} value at row ${number}. Correct the cell or skip this field.`);
                        invalidFields.add(field.column);
                    }
                } else if (value !== null) {
                    field.paperValues[id] = value;
                }
            }
        }
    });
    return papers;
}

function chosenAuthorIds(row, selected) {
    return {
        submissionId: externalId(extractValue(row.getCell(selected.submissionId))),
        personId: externalId(extractValue(row.getCell(selected.personId)))
    };
}

function personIdentity({ firstName, lastName, email }) {
    const normalize = value => String(value ?? '').trim().toLowerCase();
    const first = normalize(firstName);
    const last = normalize(lastName);
    const address = normalize(email);
    return {
        name: first && last ? `${first} ${last}` : '',
        last,
        email: address === 'hidden' ? '' : address
    };
}

function committeeIdentities(workbook) {
    const identities = new Map();
    const sheet = workbook.getWorksheet('Program committee');
    const columns = sheet && mapCommitteeMember.committeeColumns(sheet);
    sheet?.eachRow((row, number) => {
        if (number < 2) return;
        const member = mapCommitteeMember(row, null, columns.role, columns);
        const id = externalId(member.externalPersonId);
        if (id && !identities.has(id)) identities.set(id, personIdentity(member));
    });
    return identities;
}

function differentPeople(author, committeeMember) {
    if (author.email && author.email === committeeMember.email) return false;
    if (author.name && committeeMember.name) return author.name !== committeeMember.name;
    // Some exports leave first names out, so a different last name is the only sign.
    if (author.last && committeeMember.last && author.last !== committeeMember.last) return true;
    return Boolean(author.email && committeeMember.email);
}

function mappedSheets(workbook) {
    return [
        ['submissions', workbook.getWorksheet('Submissions')],
        ['authors', AUTHOR_SHEETS.map(name => workbook.getWorksheet(name)).find(Boolean)]
    ];
}

function workbookSignature(workbook) {
    const layout = mappedSheets(workbook).map(([key, sheet]) => {
        if (!sheet) return [key, null];
        const headers = [];
        sheet.getRow(1).eachCell((cell, index) => {
            const label = cell.text.trim();
            if (label) headers.push([index, label]);
        });
        return [key, sheet.name, sheet.columnCount, headers];
    });
    return createHash('sha256').update(JSON.stringify(layout)).digest('hex');
}

function inspectWorkbook(workbook, requested = {}) {
    const sheets = [];
    const issues = [];
    const mapping = {
        submissions: { submissionId: null, title: null },
        authors: { submissionId: null, personId: null }
    };
    const customFields = (requested.customFields ?? []).map(field => ({ ...field, paperValues: {} }));
    if (requested.customFields) mapping.customFields = requested.customFields;
    const sourceSheets = mappedSheets(workbook);
    const [[, paperSheet], [, authorSheet]] = sourceSheets;
    let papers = new Map();
    let authorHeaders;
    const conflictingAuthorRows = new Set();
    const papersWithAuthors = new Set();
    let authorRows = 0;

    for (const [key, sheet] of sourceSheets) {
        if (!sheet) continue;
        const { selected, columns, issues: sheetIssues, complete, populated, headers } =
            describeSheet(sheet, FIELDS[key], requested[key] ?? {});
        mapping[key] = selected;
        const standardColumns = key === 'submissions' ? paperColumns(headers, {}) : {};
        let ready = 0;
        const excludedRows = [];
        const exclude = (row, reason) => {
            if (excludedRows.length < 5) excludedRows.push({ row, reason });
        };
        if (key === 'submissions' && complete) {
            const reserved = new Set([...Object.values(selected), ...Object.values(standardColumns)]);
            const validFields = customFields.filter(field => {
                if (field.column <= columns.length && !reserved.has(field.column)) return true;
                sheetIssues.push(`Choose an additional Submissions column for ${field.name}.`);
                return false;
            });
            papers = collectMappedPapers(sheet, paperColumns(headers, selected), exclude, validFields, sheetIssues);
            ready = papers.size;
            if (ready === 0) sheetIssues.push('No rows have a valid submission number and title.');
        }
        if (key === 'authors') authorRows = populated;
        if (key === 'authors' && complete) {
            const selectedIndexes = Object.values(selected);
            authorHeaders = Object.fromEntries(Object.entries(headers).filter(([, index]) => !selectedIndexes.includes(index)));
            const committee = committeeIdentities(workbook);
            sheet.eachRow((row, number) => {
                if (number < 2) return;
                const { submissionId, personId } = chosenAuthorIds(row, selected);
                if (!submissionId) exclude(number, 'Missing or invalid submission number');
                else if (!personId) exclude(number, 'Missing or invalid author person number');
                else if (!papers.has(submissionId)) exclude(number, 'Submission is not in this import');
                else {
                    const member = committee.get(personId);
                    if (member && differentPeople(personIdentity(mapAuthor(row, authorHeaders, false)), member)) {
                        conflictingAuthorRows.add(number);
                        exclude(number, `Person number ${personId} belongs to a different person in Program committee`);
                    } else {
                        ready++;
                        papersWithAuthors.add(submissionId);
                    }
                }
            });
        }
        sheets.push({
            key, name: sheet.name, columns,
            fields: FIELDS[key].map(({ key: fieldKey, label }) => ({
                key: fieldKey, label, required: key === 'submissions' || populated > 0
            })),
            rows: { ready, excluded: populated - ready },
            ...(key === 'authors'
                ? { personNumberConflicts: conflictingAuthorRows.size }
                : { standardColumns: Object.values(standardColumns).filter(Number.isInteger) }),
            excludedRows,
            issues: sheetIssues
        });
    }

    if (!paperSheet) issues.push('Name the paper worksheet Submissions and preview the workbook again.');
    const otherSheets = workbook.worksheets.filter(sheet => sheet !== paperSheet && sheet !== authorSheet).map(sheet => sheet.name);
    const canImport = issues.length === 0 && sheets.every(sheet => sheet.issues.length === 0);
    const livePapers = [...papers.values()].filter(paper => !paper.isDeleted);
    const warning = canImport ? authorWarning({
        papers: livePapers.filter(paper => !papersWithAuthors.has(paper.externalSubmissionId)).length, total: livePapers.length,
        sheet: !authorSheet ? 'missing' : authorRows ? undefined : 'empty'
    }) : null;
    return { preview: { sheets, issues, otherSheets, mapping, canImport, authorWarning: warning }, papers, authorHeaders, conflictingAuthorRows, customFields };
}

module.exports = { AUTHOR_SHEETS, parseMapping, externalId, chosenAuthorIds, personIdentity, inspectWorkbook, workbookSignature };
