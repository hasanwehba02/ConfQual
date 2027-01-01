// A made-up conference in the EasyChair layout. Everything is generated from fixed lists, and every
// address uses the reserved domain example.test. The planted problems give each chart and alert
// something to show.
const ExcelJS = require('exceljs');

const first = ['Ada', 'Bruno', 'Chen', 'Dalia', 'Emil', 'Farah', 'Goran', 'Hana', 'Ivo', 'Jamila', 'Kofi', 'Lena', 'Mateo', 'Nadia', 'Omar', 'Petra', 'Quinn', 'Rosa'];
const last = ['Sampleton', 'Mockford', 'Testino', 'Fictiva', 'Placeholder', 'Demoski', 'Exemplar', 'Imaginari', 'Protomann'];
const countries = ['ES', 'DE', 'FR', 'IT', 'NL', 'GB', 'LB', 'BR', 'JP'];
const topics = ['Process mining', 'Requirements', 'Data quality', 'Conceptual modelling', 'Machine learning', 'Privacy'];
const subjects = ['event logs', 'legacy systems', 'user stories', 'knowledge graphs', 'open data', 'hospital records', 'smart contracts', 'learning platforms'];
const approaches = ['A lightweight method for', 'An empirical study of', 'Detecting anomalies in', 'Explaining decisions about', 'A comparison of tools for'];
const praise = ['The problem is important and clearly motivated.', 'The method is sound and well explained.', 'The evaluation is convincing and uses realistic data.', 'The paper is well written and the results are strong.', 'The related work is complete and the contribution is original.'];
const criticism = ['The contribution over earlier work is unclear.', 'The evaluation is weak and uses very little data.', 'The method has serious flaws and key steps are missing.', 'The paper is hard to follow and the claims are not supported.', 'The results are not convincing and cannot be repeated.'];
const neutral = ['The authors should describe the setup in more detail.', 'A discussion of the limits of the approach would help the reader.', 'Figure 2 needs a longer caption and larger labels.', 'Please explain how the parameters were chosen.', 'The final section could say more about future work.'];

// The first row of each sheet the importer reads.
const headers = {
    'Submissions': ['#', 'Title', 'Authors', 'Submitted', 'Last updated', 'Form', 'Keywords', 'Decision'],
    'Program committee': ['#', 'Person #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Role'],
    'Authors': ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #', 'Corresponding?'],
    'Submission assignment': ['Member #', 'Submission #'],
    'Bids': ['Member #', 'Submission #', 'Bid'],
    'Conflicts of interest': ['Member #', 'Submission #'],
    'Reviews': ['#', 'Submission #', 'Member #', 'Member name', 'Review #', 'Version', 'Review', 'Scores', 'Total score'],
    'Comments': ['Submission #', 'Member #', 'Member name', 'Comment', 'Date', 'Time'],
    'PC topics': ['Member #', 'Member name', 'Topic'],
    'Submission topics': ['Submission #', 'Topic']
};

const PAPERS = 40;
const REVIEWERS = 18;
const HARSH = 4; // scores two points below the others
const BRIEF = 7; // writes one short sentence

function sampleWorkbook(year) {
    // A small fixed generator, so that a reset always gives the same conference.
    let seed = year;
    const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    const pick = list => list[Math.floor(random() * list.length)];
    const some = (list, count) => Array.from({ length: count }, (_, i) => list[(i + Math.floor(random() * list.length)) % list.length]);

    const workbook = new ExcelJS.Workbook();
    const add = (name, rows) => workbook.addWorksheet(name).addRows(rows);
    const reviewer = i => ({ id: i + 1, first: first[i], last: last[i % last.length] });
    const address = person => `${person.first}.${person.last}@example.test`.toLowerCase();

    const papers = Array.from({ length: PAPERS }, (_, i) => {
        const quality = Math.round((random() * 5 - 2.4) * 10) / 10;
        return { id: i + 1, topic: i % topics.length, quality, split: i % 9 === 4, title: `${approaches[i % approaches.length]} ${subjects[(i * 3 + year) % subjects.length]} in ${topics[i % topics.length].toLowerCase()}` };
    });
    const work = papers.flatMap(paper => Array.from({ length: 3 }, (_, k) => ({ paper, person: (paper.id * 5 + k * 7 + year) % REVIEWERS, k })));
    const missing = ({ paper, k }) => paper.id % 11 === 0 && k > 0;
    const score = ({ paper, person, k }) => {
        if (paper.split) return [3, -3, 1][k];
        return Math.max(-3, Math.min(3, Math.round(paper.quality + (random() - 0.5) * 1.6 - (person === HARSH ? 2 : 0))));
    };
    const text = (value, { paper, person }) => {
        if (person === BRIEF) return 'Interesting paper, some issues.';
        // One contradiction: warm words with a low score.
        const tone = paper.id === 12 ? praise : value > 0 ? praise : value < 0 ? criticism : neutral;
        return [...some(tone, 3), ...some(neutral, 3), ...some(tone, 2), ...some(neutral, 2)].join(' ');
    };

    add('Submissions', [
        headers['Submissions'],
        ...papers.map(paper => [paper.id, paper.title, null, `${year}-01-${String(1 + paper.id % 27).padStart(2, '0')} 12:00`, null, null, null,
            paper.quality > 0.4 ? 'accept' : 'reject'])
    ]);
    add('Program committee', [
        headers['Program committee'],
        ...first.map((_, i) => reviewer(i)).map((person, i) => [person.id, person.id, person.first, person.last, address(person), countries[i % countries.length],
            `Example University ${1 + i % 6}`, i === 0 ? 'chair' : i < 4 ? 'senior PC member' : 'PC member'])
    ]);
    add('Authors', [
        headers['Authors'],
        ...papers.flatMap(paper => [0, 1].map(k => {
            const person = { first: `Author${(paper.id * 2 + k) % 60 + 1}`, last: 'Invented' };
            return [paper.id, person.first, person.last, address(person), countries[(paper.id + k) % countries.length], `Example Institute ${paper.id % 8 + 1}`,
                100 + (paper.id * 2 + k) % 60, k ? 'no' : 'yes'];
        }))
    ]);
    add('Submission assignment', [headers['Submission assignment'], ...work.map(({ paper, person }) => [person + 1, paper.id])]);
    add('Bids', [headers['Bids'], ...work.map(({ paper, person }) => [person + 1, paper.id, pick(['yes', 'yes', 'maybe', 'no'])])]);
    // Two people were assigned a paper they have a conflict with.
    add('Conflicts of interest', [headers['Conflicts of interest'], [work[6].person + 1, work[6].paper.id], [work[31].person + 1, work[31].paper.id], [1, 40]]);
    add('Reviews', [
        headers['Reviews'],
        ...work.filter(item => !missing(item)).map((item, i) => {
            const value = item.paper.id === 12 ? -2 : score(item);
            return [i + 1, item.paper.id, item.person + 1, null, item.k + 1, 1, text(value, item), null, value];
        })
    ]);
    add('Comments', [
        headers['Comments'],
        ...work.filter(({ paper }) => paper.id % 4 === 1 && paper.id !== 5).map(({ paper, person }) => [paper.id, person + 1, null,
            'I read the other reviews and would like to discuss the evaluation.', `${year}-03-05`, '10:30:00'])
    ]);
    add('PC topics', [headers['PC topics'],
        ...Array.from({ length: REVIEWERS }, (_, i) => [0, 1, 2].map(k => [i + 1, null, topics[(i + k) % topics.length]])).flat()]);
    add('Submission topics', [headers['Submission topics'], ...papers.map(paper => [paper.id, topics[paper.topic]])]);
    return workbook;
}

// An empty workbook with those sheets, for a conference that has no EasyChair export.
function templateWorkbook() {
    const workbook = new ExcelJS.Workbook();
    for (const [name, header] of Object.entries(headers)) {
        const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
        sheet.addRow(header).font = { bold: true };
        sheet.columns.forEach(column => { column.width = 18; });
    }
    return workbook;
}

module.exports = { headers, sampleWorkbook, templateWorkbook };
