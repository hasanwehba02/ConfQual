import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const payload = '<img src=x onerror=alert(1)>';
const utils = fs.readFileSync(new URL('../public/js/utils.js', import.meta.url), 'utf8')
    .replace('export function escapeHtml', 'function escapeHtml');

test('awards and quality profile escape imported names, titles, topics, and country', () => {
    const nodes = new Map();
    const element = () => ({ innerHTML: '', textContent: '', style: {}, children: [], appendChild(child) { this.children.push(child); }, contains() { return true; } });
    const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); }, createElement: element };
    const calls = [];
    const context = { document, window: { openReviewerModal: (...args) => calls.push(['reviewer', ...args]), openPaperModal: (...args) => calls.push(['paper', ...args]) }, state: {} };
    vm.createContext(context);
    const source = fs.readFileSync(new URL('../public/js/tables.js', import.meta.url), 'utf8')
        .replace(/^import .*;\s*/gm, '').replace(/export (async )?function/g, '$1function');
    vm.runInContext(`${utils}\nfunction getBiasBadgeClass() { return ''; }\n${source}`, context);

    context.renderAwardsTab({ topReviewers: [{ id: 7, first_name: payload, last_name: 'Reviewer', reviews_done: 1 }], topPapers: [{ id: 8, title: payload }], sessionClusters: {} });
    const reviewers = nodes.get('top-reviewers-body');
    const papers = nodes.get('top-papers-body');
    assert.doesNotMatch(reviewers.innerHTML + papers.innerHTML, /<img|\sonclick=/i);
    assert.match(reviewers.innerHTML, /&lt;img/);
    assert.match(papers.innerHTML, /&lt;img/);
    reviewers.onclick({ target: { closest: () => ({ dataset: { index: '0' } }) } });
    papers.onclick({ target: { closest: () => ({ dataset: { index: '0' } }) } });
    assert.deepEqual(calls, [['reviewer', 7, `${payload} Reviewer`], ['paper', 8]]);

    const quoted = `Title" onmouseover="alert(1)${payload}`;
    context.renderAwardsTab({ sessionClusters: { [payload]: [{ id: 9, title: quoted }] } });
    const [cluster] = nodes.get('session-clusters-container').children;
    assert.doesNotMatch(cluster.innerHTML, /<img|" onmouseover=/i);
    assert.match(cluster.innerHTML, /<h4[^>]*>&lt;img/);

    context.renderQualityProfile({
        compatibilityStatement: '', selectivity: { acceptanceRate: 0, rank: '' }, rigor: { avgReviewsPerPaper: 0 },
        internationalization: { internationalPercentage: 0, domesticCount: 1, internationalCount: 0, totalCountries: 1, domesticCountry: payload },
        thematicCompetence: [{ topic_name: payload, submitted_papers: 1, available_experts: 1 }], gapTopics: []
    });
    const topicHtml = nodes.get('thematic-competence-body').children[0].innerHTML;
    const countryHtml = nodes.get('geographic-breakdown').innerHTML;
    assert.doesNotMatch(topicHtml + countryHtml, /<img/i);
    assert.match(topicHtml + countryHtml, /&lt;img/);
});

test('an assigned action names its assignee once instead of repeating its status', () => {
    const cards = [];
    const element = () => ({ innerHTML: '', append() {}, appendChild() {}, addEventListener() {}, querySelector: () => element() });
    const context = { document: { createElement: element }, window: {}, state: {} };
    vm.createContext(context);
    const source = fs.readFileSync(new URL('../public/js/tables.js', import.meta.url), 'utf8')
        .replace(/^import .*;\s*/gm, '').replace(/export (async )?function/g, '$1function');
    vm.runInContext(`${utils}\n${source}`, context);
    const render = (assignees, actionItem) => {
        cards.length = 0;
        context.renderAlerts([{ title: 'Alert', message: '', action: '', actionItem }], false, assignees,
            { container: { innerHTML: '', appendChild: card => cards.push(card.innerHTML) } });
        return cards[0].match(/action-queue-meta">([\s\S]*?)<\/div>/)[1].replace(/<[^>]+>/g, ' ').trim().split(/\s{2,}/);
    };
    const assigned = { id: 1, status: 'assigned', assigneeUserId: 'u1' };
    assert.deepEqual(render([{ userId: 'u1', label: 'You (admin)' }], assigned), ['assigned', 'You (admin)']);
    assert.deepEqual(render([], assigned), ['assigned']);
    assert.deepEqual(render([{ userId: 'u1', label: 'You (admin)' }], { id: 1, status: 'open' }), ['open']);
});

test('reviewer drawer escapes imported bid values', async () => {
    const drawerBody = { innerHTML: '', querySelector: () => null };
    const drawer = { classList: { add() {}, remove() {} } };
    const document = { getElementById(id) { return { 'detail-drawer': drawer, 'detail-drawer-title': { textContent: '' }, 'detail-drawer-body': drawerBody }[id] || null; } };
    const context = {
        document, window: {}, state: { activeConferenceId: null, isCurrentAnonymized: true }, console,
        fetchNotes: async () => ({ notes: [], emptyText: '' }),
        fetch: async () => ({ ok: true, json: async () => ({
            role: 'reviewer', email: '', assignments: [{ external_submission_id: 1, title: 'Paper', bid_status: payload }],
            bids: [{ external_submission_id: 1, title: 'Paper', bid: payload }]
        }) })
    };
    vm.createContext(context);
    const source = fs.readFileSync(new URL('../public/js/drawers.js', import.meta.url), 'utf8')
        .replace(/^import .*;\s*/gm, '').replace(/export (async )?function/g, '$1function');
    vm.runInContext(`${utils}\nfunction buildEmailDraft() {}\n${source}`, context);
    await context.window.openReviewerModal(7, 'Reviewer');
    assert.doesNotMatch(drawerBody.innerHTML, /<img/i);
    assert.match(drawerBody.innerHTML, /&lt;img/);
});

test('table CSV treats formula-like headers and values as text and preserves numbers', async () => {
    const cell = textContent => ({ textContent, querySelector: () => null });
    const body = {
        querySelectorAll: () => [{ querySelectorAll: () => [cell(' =1+1 '), cell(-2.5), cell(false)] }],
        closest: () => ({ querySelectorAll: () => [cell('+Track'), cell('Rating'), cell('Poster')] })
    };
    let csv;
    const context = {
        window: {}, Blob,
        URL: { createObjectURL(blob) { csv = blob; return 'blob:test'; } },
        document: {
            getElementById: () => body,
            createElement: () => ({ setAttribute() {}, click() {} }),
            body: { appendChild() {}, removeChild() {} }
        }
    };
    const source = fs.readFileSync(new URL('../public/js/csvExport.js', import.meta.url), 'utf8');
    vm.runInNewContext(source, context);
    context.window.exportTableToCSV('papers-table-body', 'papers_export.csv');
    assert.equal(await csv.text(), `"'+Track","Rating","Poster"\r\n"'=1+1","-2.5","false"\r\n`);
});
