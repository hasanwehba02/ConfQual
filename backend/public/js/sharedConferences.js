import { showAuthorWarning } from './a11y.js';
import { renderAlerts } from './tables.js';

export function wireSharedConferences() {
    const dialog = document.getElementById('shared-conferences-dialog');
    const conference = document.getElementById('shared-conference');
    const edition = document.getElementById('shared-edition');
    const status = document.getElementById('shared-conferences-status');
    const summary = document.getElementById('shared-edition-summary');
    const papers = document.getElementById('shared-paper-count');
    const reviews = document.getElementById('shared-review-count');
    const explorer = document.getElementById('shared-papers');
    const head = document.getElementById('shared-papers-head');
    const body = document.getElementById('shared-papers-body');
    const firstPage = document.getElementById('shared-papers-first');
    const nextPage = document.getElementById('shared-papers-next');
    const exportPapers = document.getElementById('shared-papers-export');
    const importWorkbook = document.getElementById('shared-conference-import');
    const actionCenter = document.getElementById('shared-action-center');
    const alerts = document.getElementById('shared-alerts');
    let actionRequest;
    const base = '/api/conference-access';
    let request;
    let after = 0;
    let next = null;

    function clearSummary() {
        actionRequest?.abort();
        actionCenter.hidden = true;
        actionCenter.open = false;
        alerts.replaceChildren();
        summary.hidden = true;
        showAuthorWarning('shared-author-warning');
        papers.textContent = '';
        reviews.textContent = '';
        explorer.hidden = true;
        head.replaceChildren();
        body.replaceChildren();
    }

    async function load(task) {
        request?.abort();
        request = new AbortController();
        const { signal } = request;
        clearSummary();
        status.textContent = 'Loading…';
        const read = async (path = '') => {
            const response = await fetch(base + path, { signal });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not load shared conferences.');
            signal.throwIfAborted();
            return data;
        };
        try {
            const message = await task(read);
            if (!signal.aborted) status.textContent = message;
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    }

    function fill(select, entries, text) {
        select.replaceChildren();
        for (const entry of entries) {
            const option = document.createElement('option');
            option.value = entry.id;
            option.textContent = text(entry);
            if (entry.role) option.dataset.role = entry.role;
            select.append(option);
        }
        select.disabled = entries.length === 0;
    }

    async function showSummary(read) {
        const path = `/${conference.value}/editions/${edition.value}`;
        const page = after;
        const [data, paperPage] = await Promise.all([
            read(path), read(`${path}/papers${page ? `?after=${page}` : ''}`)
        ]);
        function appendCells(row, tag, values) {
            for (const value of values) {
                const cell = document.createElement(tag);
                cell.textContent = value ?? '';
                if (tag === 'th') cell.scope = 'col';
                row.append(cell);
            }
        }
        appendCells(head, 'th', ['Submission', 'Title', ...paperPage.fields]);
        for (const paper of paperPage.papers) {
            const row = document.createElement('tr');
            appendCells(row, 'td', [paper.submission_id ?? paper.id, paper.title, ...paper.values]);
            body.append(row);
        }
        papers.textContent = data.total_papers;
        reviews.textContent = data.total_reviews;
        summary.hidden = false;
        showAuthorWarning('shared-author-warning', data.author_warning);
        actionCenter.hidden = conference.selectedOptions[0]?.dataset.role === 'viewer';
        explorer.hidden = false;
        next = paperPage.next;
        firstPage.disabled = page === 0;
        nextPage.disabled = next === null;
        exportPapers.disabled = paperPage.papers.length === 0;
        return [data.author_warning && 'Warning: author conflicts not checked. See the notice below.',
            !paperPage.papers.length && 'There are no papers on this page.'].filter(Boolean).join(' ');
    }

    actionCenter.addEventListener('toggle', async () => {
        actionRequest?.abort();
        if (!actionCenter.open || actionCenter.hidden) return;
        actionRequest = new AbortController();
        const { signal } = actionRequest;
        const queuePath = `${base}/${conference.value}/editions/${edition.value}/action-center`;
        alerts.textContent = 'Loading actions…';
        try {
            const response = await fetch(queuePath, { signal });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not load conference actions.');
            signal.throwIfAborted();
            renderAlerts(data.alerts, false, data.assignees, {
                container: alerts, queuePath, showNavigation: false,
                canRender: () => !signal.aborted
            });
        } catch (error) {
            if (!signal.aborted) alerts.textContent = error.message;
        }
    });

    async function showEditions(read) {
        after = 0;
        importWorkbook.hidden = conference.selectedOptions[0]?.dataset.role === 'viewer';
        fill(edition, [], () => '');
        const entries = await read(`/${conference.value}/editions`);
        fill(edition, entries, item => item.year);
        return entries.length ? showSummary(read) : 'This conference has no editions yet.';
    }

    document.getElementById('shared-conferences-btn').addEventListener('click', () => {
        importWorkbook.hidden = true;
        fill(conference, [], () => '');
        fill(edition, [], () => '');
        dialog.showModal();
        load(async read => {
            const grants = await read();
            fill(conference, grants, item => item.name);
            return grants.length ? showEditions(read) : 'You have no shared conferences.';
        });
    });
    importWorkbook.addEventListener('click', () => {
        const selected = conference.selectedOptions[0];
        if (!selected) return;
        window.dispatchEvent(new CustomEvent('open-conference-upload', {
            detail: { id: selected.value, name: selected.textContent }
        }));
    });
    conference.addEventListener('change', () => load(showEditions));
    edition.addEventListener('change', () => {
        after = 0;
        load(showSummary);
    });
    async function showPage(start) {
        after = start;
        await load(showSummary);
        if (!explorer.hidden) body.closest('.shared-paper-table').focus();
    }
    firstPage.addEventListener('click', () => showPage(0));
    nextPage.addEventListener('click', () => showPage(next));
    exportPapers.addEventListener('click', () => load(async read => {
        const message = await showSummary(read);
        if (!exportPapers.disabled) window.exportTableToCSV(body.id, `edition-${edition.value}-papers.csv`);
        return message;
    }));
    dialog.addEventListener('close', () => request?.abort());
    window.addEventListener('pagehide', () => {
        request?.abort();
        clearSummary();
        if (dialog.open) dialog.close();
    });
}
