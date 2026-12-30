// Synthetic EasyChair-style workbook shared by the imported edition acceptance test and local demos.
// Save it to a file: node tests/importedEditionWorkbook.mjs /tmp/imported-edition.xlsx
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';

export const customFields = [
    { column: 11, name: 'Chair note', type: 'text', visibility: 'chairs' },
    { column: 12, name: 'Session', type: 'text', visibility: 'workspace' }
];

export async function importedEditionWorkbook({ blankAuthorRows = 0, firstScore = 3 } = {}) {
    const workbook = new ExcelJS.Workbook();
    const add = (name, rows) => {
        const sheet = workbook.addWorksheet(name);
        sheet.addRows(rows);
        return sheet;
    };
    const paper = (id, title, decision, note, session, deleted) =>
        [id, title, null, null, null, null, null, decision, null, null, note, session, deleted];
    add('Submissions', [
        ['#', 'Title', 'Authors', 'Submitted', 'Last updated', 'Form', 'Keywords', 'Decision', 'Notified', 'Reviews sent',
            'Chair note', 'Session', 'Deleted'],
        paper(1, 'Synthetic paper one', 'accept', '=HYPERLINK("https://example.test")', 'Morning', null),
        paper(2, 'Synthetic paper two', 'reject', 'Check scope', '+Afternoon', null),
        paper(3, 'Synthetic paper three', 'accept', null, 'Morning', null),
        paper(4, 'Synthetic paper four', null, null, null, null),
        paper(5, 'Synthetic withdrawn paper', null, null, null, 'yes')
    ]);
    const person = (id, first, last) => [id, id, first, last, `${first.toLowerCase()}.${last.toLowerCase()}@example.test`, 'GB', 'Example University', 'PC member'];
    add('Program committee', [
        ['#', 'Member #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Role'],
        person(10, 'Rowan', 'Committee'), person(20, 'Sasha', 'Committee'), person(30, 'Taylor', 'Committee')
    ]);
    const authorHeader = ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #', 'Corresponding?'];
    const author = (submission, id, first) => [submission, first, 'Author', `${first.toLowerCase()}.author@example.test`, 'GB', 'Example Institute', id, 'yes'];
    const authors = add('Authors', blankAuthorRows ? [authorHeader] : [
        authorHeader, author(1, 40, 'Ada'), author(2, 40, 'Ada'), author(3, 50, 'Blake'), author(4, 60, 'Casey'), author(5, 70, 'Drew')
    ]);
    // Formatted rows without values, as a spreadsheet export can leave below the header.
    for (let row = 2; row < 2 + blankAuthorRows; row++) authors.getCell(row, 1).font = { bold: true };

    const pairs = [['Member #', 'Submission #']];
    add('Submission assignment', [...pairs, [10, 1], [20, 1], [10, 2], [30, 2], [20, 3], [30, 3], [10, 5], [10, 1], [99, 1]]);
    add('Conflicts of interest', [...pairs, [20, 1]]);
    const reviewHeader = ['#', 'Submission #', 'Member #', 'Member name', 'Review #', 'Version', 'Review', 'Scores', 'Total score'];
    const review = (submission, member, version, score) =>
        [`${submission}-${member}-${version}`, submission, member, null, 1, version, 'The method is described and the evaluation is limited.', null, score];
    const reviews = add('Reviews', [reviewHeader,
        review(1, 10, 2, firstScore), review(1, 20, 1, -1), review(2, 10, 1, -2), review(2, 30, 2, -1),
        review(3, 20, 1, 2), review(3, 30, 1, null), review(5, 10, 1, 1),
        review(99, 10, 1, 1), review(1, 99, 1, 1)]);
    for (let row = 11; row < 14; row++) reviews.getCell(row, 1).font = { bold: true };
    add('Superseded reviews', [reviewHeader, review(1, 10, 1, 1), review(2, 30, 1, 0), review(99, 10, 1, 1)]);
    add('Comments', [
        ['Submission #', 'Member #', 'Member name', 'Comment', 'Date', 'Time'],
        [2, 10, null, 'Please compare the scores.', '2027-02-01', '09:30:00'],
        [99, 10, null, 'No such paper.', '2027-02-01', '09:31:00']
    ]);
    return Buffer.from(await workbook.xlsx.writeBuffer());
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    await writeFile(process.argv[2], await importedEditionWorkbook());
}
