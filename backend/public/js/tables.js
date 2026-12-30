import { escapeHtml } from './utils.js';
import { announce } from './a11y.js';
import { getBiasBadgeClass } from './renderers.js';
import { state } from './state.js';

window.renderPapersTable = renderPapersTable;
window.renderReviewersTable = renderReviewersTable;
window.renderSubmissionsTable = renderSubmissionsTable;

function formatAdjScoreCell(p) {
    const avg = parseFloat(p.average_score);
    const adj = p.adjusted_score !== null && p.adjusted_score !== undefined ? parseFloat(p.adjusted_score) : null;
    if (adj === null) return '<span class="text-muted">-</span>';
    if (!isNaN(avg) && Math.abs(adj - avg) >= 0.5) {
        return `<strong class="text-warning" data-tip="Bias-corrected average (z-score normalized per reviewer)">${adj.toFixed(2)}</strong>`;
    }
    return adj.toFixed(2);
}

function formatBiasCell(r) {
    if (!r.bias_label) return '<span class="text-muted">-</span>';
    return `<span class="badge ${getBiasBadgeClass(r.bias_label)}">${r.bias_label}</span>`;
}

// Cuts between words, so the visible text stays part of the button's full name.
function truncateTitle(title, max = 30) {
    return title.length > max ? title.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max) : title;
}

export function setPaperCustomFields(fields) {
    state.paperCustomFields = fields;
    const picker = document.getElementById('paper-custom-field');
    const allFields = document.createElement('option');
    allFields.value = '';
    allFields.textContent = 'Any custom field';
    picker.replaceChildren(allFields);
    const header = document.querySelector('#tab-papers thead tr');
    header.querySelectorAll('th[data-custom-field]').forEach(th => th.remove());
    fields.forEach(field => {
        const option = document.createElement('option');
        option.value = field.name;
        option.textContent = field.name;
        picker.appendChild(option);
        const th = document.createElement('th');
        th.dataset.customField = '';
        th.textContent = field.name;
        header.appendChild(th);
    });
    document.getElementById('paper-custom-value').value = '';
    document.getElementById('paper-custom-filter').classList.toggle('hidden', fields.length === 0);
}

function customFieldText(field, id) {
    return Object.hasOwn(field.paper_values, id) ? String(field.paper_values[id]) : '';
}

let paperRenderSeq = 0;
export async function renderPapersTable(papers) {
    const seq = ++paperRenderSeq;
    const conferenceId = state.activeConferenceId;
    const fields = state.paperCustomFields;
    const tbody = document.getElementById('papers-table-body');
    tbody.innerHTML = '';

    let dataToRender = state.activePaperFilter ? papers.filter(p => state.activePaperFilter.includes(parseInt(p.external_submission_id, 10))) : papers;

    const searchInput = document.getElementById('paper-search');
    if (searchInput && searchInput.value) {
        const query = searchInput.value.toLowerCase();
        dataToRender = dataToRender.filter(p =>
            (p.title && p.title.toLowerCase().includes(query)) ||
            (p.external_submission_id && p.external_submission_id.toString().includes(query))
        );
    }

    const selectedField = document.getElementById('paper-custom-field').value;
    const customQuery = document.getElementById('paper-custom-value').value.trim().toLowerCase();
    if (customQuery && fields.length) {
        const searched = selectedField ? fields.filter(f => f.name === selectedField) : fields;
        dataToRender = dataToRender.filter(p => searched.some(f =>
            customFieldText(f, p.external_submission_id).toLowerCase().includes(customQuery)));
    }

    const response = await fetch('/api/settings');
    let settings = {};
    if (response.ok) {
        settings = await response.json();
    }
    const selectDisabled = settings.decision_editing_enabled ? '' : 'disabled';

    // Nb reviewers threshold from Configuration Information (per Edition)
    let nbThreshold = 3;
    try {
        const qs = state.activeConferenceId ? `?conferenceId=${state.activeConferenceId}` : '';
        const cfgRes = await fetch(`/api/analytics/configuration${qs}`);
        if (cfgRes.ok) {
            const cfg = await cfgRes.json();
            if (cfg && cfg.nb_reviewers) nbThreshold = parseInt(cfg.nb_reviewers);
        }
    } catch (e) { void e; }

    if (seq !== paperRenderSeq || conferenceId !== state.activeConferenceId || fields !== state.paperCustomFields) return;

    // Find max spread to scale sparkline
    let maxSpread = 0;
    dataToRender.forEach(p => {
        const val = parseFloat(p.score_spread || 0);
        if (val > maxSpread) maxSpread = val;
    });

    dataToRender.forEach(p => {
        const sprVal = parseFloat(p.score_spread || 0);
        const sprWidth = maxSpread > 0 ? (sprVal / maxSpread) * 100 : 0;
        const sparkClass = sprVal > 2.0 ? 'danger' : (sprVal > 1.0 ? 'warning' : '');

        const currentDec = p.decision_category || 'no decision';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="font-family: 'Roboto Mono', monospace; display: flex; align-items: center;">
                ${escapeHtml(p.external_submission_id)}
                ${parseInt(p.total_assigned || 0) < nbThreshold ? `<span role="img" aria-label="Fewer than ${nbThreshold} assigned reviewers" data-tip="Fewer than ${nbThreshold} assigned reviewers" style="cursor: help; margin-left: 6px; font-size: 0.95em;">⚠️</span>` : ''}
            </td>
            <td data-tip="${escapeHtml(p.title || '')}"><button type="button" class="row-open${(p.title || '').length > 30 ? ' cut' : ''}" aria-label="${escapeHtml(p.title || 'Untitled paper')}">${escapeHtml(truncateTitle(p.title || 'Untitled paper'))}</button></td>
            <td>
                <select class="form-select" aria-label="Decision for ${escapeHtml(p.title || `paper ${p.external_submission_id}`)}" style="padding: 2px 5px; border-radius: 4px; font-size: 0.75rem; border: 1px solid var(--control-border);" ${selectDisabled}>
                    <option value="Accept" ${currentDec === 'accept' ? 'selected' : ''}>Accept</option>
                    <option value="Reject" ${currentDec === 'reject' ? 'selected' : ''}>Reject</option>
                    <option value="Desk Reject" ${currentDec === 'desk reject' || currentDec === 'desk_reject' ? 'selected' : ''}>Desk Reject</option>
                    <option value="No Decision" ${currentDec === 'no decision' || currentDec === 'withdrawn' ? 'selected' : ''}>No Decision/Withdrawn</option>
                </select>
            </td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(p.total_reviews)}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(p.average_score) || '-'}</td>
            <td>
                <div class="sparkline-container">
                    <span style="font-family: 'Roboto Mono', monospace; width: 40px;">${parseFloat(p.score_spread || 0).toFixed(2)}</span>
                    <div style="flex: 1; background: #eee;">
                        <div class="sparkline-bar ${sparkClass}" style="width: ${sprWidth}%"></div>
                    </div>
                </div>
            </td>
            <td style="font-family: 'Roboto Mono', monospace;">${formatAdjScoreCell(p)}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(p.total_comments) || '0'}</td>
        `;
        for (const field of fields) {
            const td = document.createElement('td');
            td.textContent = customFieldText(field, p.external_submission_id);
            tr.appendChild(td);
        }
        const select = tr.querySelector('select');
        select.addEventListener('click', (event) => event.stopPropagation());
        select.addEventListener('change', function() { window.updatePaperDecision(p.id, this.value); });
        tr.addEventListener('click', () => window.openPaperModal(p.external_submission_id));
        tbody.appendChild(tr);
    });
    announce(`${dataToRender.length} papers shown.`);
}

export function renderReviewersTable(reviewers) {
    const tbody = document.getElementById('reviewers-table-body');
    tbody.innerHTML = '';

    let dataToRender = state.activeReviewerFilter ? reviewers.filter(r => state.activeReviewerFilter.includes(parseInt(r.id, 10))) : reviewers;

    const searchInput = document.getElementById('reviewer-search');
    if (searchInput && searchInput.value) {
        const query = searchInput.value.toLowerCase();
        dataToRender = dataToRender.filter(r =>
            (r.first_name && r.first_name.toLowerCase().includes(query)) ||
            (r.last_name && r.last_name.toLowerCase().includes(query)) ||
            (r.reviewer_id && r.reviewer_id.toString().includes(query))
        );
    }

    // Find max abs calibration for scaling
    let maxCal = 0;
    dataToRender.forEach(r => {
        const cal = Math.abs(parseFloat(r.calibration_index || 0));
        if (cal > maxCal) maxCal = cal;
    });

    dataToRender.forEach(r => {
        const calVal = parseFloat(r.calibration_index || 0);
        const calAbs = Math.abs(calVal);
        const calWidth = maxCal > 0 ? (calAbs / maxCal) * 100 : 0;

        let calClass = '';
        let textDisplay = calVal > 0 ? `+${calVal.toFixed(2)}` : calVal.toFixed(2);

        if (calVal <= -1.0) {
            calClass = 'danger';
        } else if (calVal >= 1.0) {
            calClass = 'warning';
        }

        const warningHtml = parseInt(r.total_reviews_completed) === 0 ? '<span role="img" aria-label="0 reviews completed" data-tip="0 reviews completed" style="cursor: help; margin-left: 6px; font-size: 0.95em;">⚠️</span>' : '';

        const doneCount = parseInt(r.total_reviews_completed) || 0;
        const doneHtml = doneCount > 0
            ? `<span style="color: var(--success, #16a34a); font-size: 1.05em;" role="img" aria-label="${doneCount} review${doneCount === 1 ? '' : 's'} completed" data-tip="${doneCount} review${doneCount === 1 ? '' : 's'} completed">✔</span>`
            : `<span style="color: var(--danger, #dc2626); font-size: 1.05em;" role="img" aria-label="No reviews completed" data-tip="No reviews completed">✘</span>`;

        const bm = parseFloat(r.bidding_match_percentage);
        const bmHtml = isNaN(bm)
            ? '<span class="text-muted" data-tip="No bids recorded for this reviewer">-</span>'
            : (bm < 50 ? `<strong class="text-danger">${bm}%</strong>` : `${bm}%`);

        const calHtml = r.calibration_index === null || r.calibration_index === undefined
            ? '<span class="text-muted" data-tip="Calibration needs at least 3 scored reviews on papers that another reviewer also scored">-</span>'
            : `
                <div class="sparkline-container">
                    <span style="font-family: 'Roboto Mono', monospace; width: 45px; display: inline-block;">${textDisplay}</span>
                    <div style="flex: 1; background: #eee;">
                        <div class="sparkline-bar ${calClass}" style="width: ${calWidth}%"></div>
                    </div>
                </div>
            `;

        const biasHtml = r.bias_label
            ? formatBiasCell(r)
            : `<span class="text-muted" data-tip="${doneCount < 3 ? 'Bias needs at least 3 scored reviews to compute' : 'No bias classification available'}">-</span>`;

        const isSub = r.role === 'Sub-reviewer';
        const subCount = parseInt(r.sub_reviewer_count) || 0;
        const subsCell = isSub
            ? '-'
            : (subCount > 0
                ? `<span data-tip="Sub-reviewers: ${escapeHtml(r.sub_reviewer_names || '')}">${escapeHtml(r.sub_reviewer_count)}</span>`
                : '0');
        const missedCount = parseInt(r.missed_reviews) || 0;
        const missedCell = isSub
            ? '<span class="text-muted" data-tip="EasyChair does not record sub-reviewer assignments, so missed reviews cannot be tracked for sub-reviewers">-</span>'
            : (missedCount > 0
                ? `<strong style="color: var(--danger, #dc2626);" data-tip="${missedCount} assigned paper${missedCount === 1 ? '' : 's'} without a delivered review">${missedCount}</strong>`
                : '0');

        let roleHtml = `<span class="badge bg-neutral">${escapeHtml(r.role)}</span>`;
        if (isSub && (r.parent_first_name || r.parent_name)) {
            const parentName = r.parent_name || [r.parent_first_name, r.parent_last_name].filter(Boolean).join(' ');
            roleHtml = `<span class="badge bg-neutral" data-tip="Acting as sub-reviewer for ${escapeHtml(parentName)}">${escapeHtml(r.role)}</span>`;
        }

        const tr = document.createElement('tr');
        tr.addEventListener('click', () => window.openReviewerModal(r.id, `${r.first_name} ${r.last_name}`));
        tr.innerHTML = `
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(r.reviewer_id) || '-'} ${warningHtml}</td>
            <td style="font-weight: bold;"><button type="button" class="row-open">${escapeHtml(r.first_name)} ${escapeHtml(r.last_name)}</button></td>
            <td>${roleHtml}</td>
            <td class="text-center" style="font-family: 'Roboto Mono', monospace;">${subsCell}</td>
            <td class="text-center" style="font-family: 'Roboto Mono', monospace;">${doneHtml}</td>
            <td class="text-center" style="font-family: 'Roboto Mono', monospace;">${missedCell}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(r.avg_word_count) || '0'}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(r.total_comments) || '0'}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(r.avg_score_given) || '-'}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${bmHtml}</td>
            <td>${calHtml}</td>
            <td class="text-center">${biasHtml}</td>
        `;
        tbody.appendChild(tr);
    });
    announce(`${dataToRender.length} reviewers shown.`);
}

export function renderSubmissionsTable(submissions) {
    const tbody = document.getElementById('submissions-table-body');
    tbody.innerHTML = '';
    if (!submissions || submissions.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No submissions found.</td></tr>';
        announce('No submissions found.');
        return;
    }

    submissions.forEach(sub => {
        const tr = document.createElement('tr');

        const dateStr = sub.review_date ? new Date(sub.review_date).toLocaleDateString() : '-';
        const timeStr = sub.review_time ? sub.review_time : '-';
        const supersededStyle = sub.is_superseded ? ' style="color: var(--text-muted); font-style: italic;"' : '';
        const supersededTag = sub.is_superseded ? ' <span class="badge bg-neutral" data-tip="This review was replaced by a newer version">superseded</span>' : '';

        tr.innerHTML = `
            <td${supersededStyle} style="font-family: 'Roboto Mono', monospace;">#${escapeHtml(sub.id)}${supersededTag}</td>
            <td${supersededStyle} style="font-weight: bold;">${escapeHtml(sub.first_name)} ${escapeHtml(sub.last_name)}</td>
            <td${supersededStyle} style="font-family: 'Roboto Mono', monospace;">#${escapeHtml(sub.external_submission_id)}</td>
            <td${supersededStyle} style="font-family: 'Roboto Mono', monospace;">${escapeHtml(sub.total_score)}</td>
            <td${supersededStyle} style="font-family: 'Roboto Mono', monospace;">${dateStr}</td>
            <td${supersededStyle} style="font-family: 'Roboto Mono', monospace;">${timeStr}</td>
        `;
        tbody.appendChild(tr);
    });
    announce(`${submissions.length} reviews shown.`);
}

export function renderQualityProfile(profile) {
    const percent = value => value == null ? 'Not available' : `${value}%`;
    document.getElementById('compatibility-statement').textContent = profile.compatibilityStatement;
    document.getElementById('stat-acceptance-rate').textContent = percent(profile.selectivity.acceptanceRate);
    document.getElementById('stat-selectivity-rank').textContent = profile.selectivity.rank;
    document.getElementById('stat-avg-reviews').textContent = profile.rigor.avgReviewsPerPaper ?? 'Not available';
    document.getElementById('stat-international-pc').textContent = percent(profile.internationalization.internationalPercentage);

    const thematicBody = document.getElementById('thematic-competence-body');
    thematicBody.innerHTML = '';
    profile.thematicCompetence.forEach(topic => {
        const tr = document.createElement('tr');
        const isGap = profile.gapTopics.some(g => g.topic_name === topic.topic_name);
        const expertHtml = isGap
            ? `<span class="text-danger" title="Expertise Gap"><strong>${topic.available_experts} <i class="ph-fill ph-warning" role="img" aria-label="Expertise gap"></i></strong></span>`
            : `<span>${topic.available_experts}</span>`;

        tr.innerHTML = `
            <td style="font-family: 'Roboto Mono', monospace;">${escapeHtml(topic.topic_name)}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${topic.submitted_papers}</td>
            <td style="font-family: 'Roboto Mono', monospace;">${expertHtml}</td>
        `;
        thematicBody.appendChild(tr);
    });

    document.getElementById('international-percentage').textContent = percent(profile.internationalization.internationalPercentage);

    let geoBreakdown = 'No PC country records are available.';
    if (profile.internationalization.internationalPercentage != null) {
        geoBreakdown = `TOTAL PC: ${profile.internationalization.domesticCount + profile.internationalization.internationalCount} | COUNTRIES: ${profile.internationalization.totalCountries}<br>`;
        geoBreakdown += `DOMESTIC (${escapeHtml(profile.internationalization.domesticCountry)}): ${profile.internationalization.domesticCount} | INTL: ${profile.internationalization.internationalCount}`;
    }
    document.getElementById('geographic-breakdown').innerHTML = geoBreakdown;
}

export function renderAlerts(alerts, isAnonymized = false, actionQueueAssignees = [], options = {}) {
    const {
        container = document.getElementById('alerts-list'),
        queuePath = '/api/analytics/action-queue',
        showNavigation = true,
        canRender = () => true
    } = options;
    container.innerHTML = '';

    if (alerts.length === 0) {
        container.innerHTML = '<div class="empty-alerts text-muted">No actions required.</div>';
        return;
    }

    alerts.forEach(alert => {
        const card = document.createElement('div');
        // Map backend severity (CRITICAL/HIGH/MEDIUM/LOW) to CSS classes.
        const severity = String(alert.severity || '').toUpperCase();
        const typeClass = (severity === 'CRITICAL' || severity === 'HIGH') ? 'danger'
            : (severity === 'MEDIUM' ? 'warning' : '');
        const queueStatus = alert.actionItem?.status || 'open';
        const assigned = actionQueueAssignees.find(({ userId }) => userId === alert.actionItem?.assigneeUserId);
        card.className = `alert-card ${typeClass} action-queue-${queueStatus}`;
        card.innerHTML = `
            <div class="alert-content">
                <h3 style="font-family: 'Roboto Mono', monospace;">${escapeHtml(alert.title)}</h3>
                <p>${escapeHtml(alert.message)}</p>
                ${alert.actionItem ? `<div class="action-queue-meta">
                    <span class="action-queue-status">${escapeHtml(queueStatus)}</span>
                    ${assigned ? `<span>${escapeHtml(assigned.label)}</span>` : ''}
                </div>` : ''}
            </div>
            <div class="alert-actions">
                <button type="button" class="btn btn-outline btn-sm w-full alert-primary-action" aria-label="${escapeHtml(`${alert.action}: ${alert.title}`)}">${escapeHtml(alert.action)}</button>
            </div>
        `;
        const btn = card.querySelector('.alert-primary-action');
        btn.hidden = !showNavigation;
        btn.addEventListener('click', () => {
            window.applyFilterAndNavigate(alert.target, alert.filterKey, alert.affectedIds ? JSON.stringify(alert.affectedIds) : "[]", alert.title);
        });

        if (alert.actionItem) {
            const actions = card.querySelector('.alert-actions');
            const queueControls = document.createElement('div');
            queueControls.className = 'action-queue-controls';

            const named = (button, text) => {
                button.textContent = text;
                button.ariaLabel = `${text}: ${alert.title}`;
            };
            const runTransition = async (action, assigneeUserId) => {
                const response = await fetch(`${queuePath}/${encodeURIComponent(alert.actionItem.id)}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, assigneeUserId })
                });
                const body = await response.json().catch(() => ({}));
                if (!response.ok) {
                    window.alert(body.error || 'Unable to update this action item');
                    return;
                }
                if (!canRender()) return;
                alert.actionItem = body;
                renderAlerts(alerts, isAnonymized, actionQueueAssignees, options);
                announce(`${alert.title}: ${body.status}.`);
            };

            if (alert.canManageActionQueue) {
                if (queueStatus === 'resolved') {
                    const reopen = document.createElement('button');
                    reopen.type = 'button';
                    reopen.className = 'btn btn-outline btn-sm';
                    named(reopen, 'Reopen');
                    reopen.addEventListener('click', () => runTransition('reopen'));
                    queueControls.appendChild(reopen);
                } else {
                    const assignee = document.createElement('select');
                    assignee.className = 'action-queue-assignee';
                    assignee.ariaLabel = `Person for ${alert.title}`;
                    for (const candidate of actionQueueAssignees) {
                        const option = document.createElement('option');
                        option.value = candidate.userId;
                        option.textContent = candidate.label;
                        option.selected = candidate.userId === alert.actionItem.assigneeUserId ||
                            (!alert.actionItem.assigneeUserId && candidate.isCurrentUser);
                        assignee.appendChild(option);
                    }
                    if (actionQueueAssignees.length) queueControls.appendChild(assignee);

                    const assign = document.createElement('button');
                    assign.type = 'button';
                    assign.className = 'btn btn-outline btn-sm';
                    named(assign, queueStatus === 'assigned' ? 'Reassign' : 'Assign');
                    assign.addEventListener('click', () => runTransition('assign', assignee.value || undefined));
                    queueControls.appendChild(assign);

                    const resolve = document.createElement('button');
                    resolve.type = 'button';
                    resolve.className = 'btn btn-outline btn-sm';
                    named(resolve, 'Resolve');
                    resolve.addEventListener('click', () => runTransition('resolve'));
                    queueControls.appendChild(resolve);
                }
            }

            const history = document.createElement('button');
            history.type = 'button';
            history.className = 'btn btn-outline btn-sm';
            named(history, 'History');
            history.ariaExpanded = 'false';
            history.addEventListener('click', async () => {
                let historyBox = card.querySelector('.action-queue-history');
                if (historyBox) {
                    historyBox.remove();
                    history.ariaExpanded = 'false';
                    return;
                }
                historyBox = document.createElement('div');
                historyBox.className = 'action-queue-history text-muted';
                historyBox.setAttribute('role', 'status');
                history.ariaExpanded = 'true';
                historyBox.textContent = 'Loading history…';
                card.appendChild(historyBox);
                const response = await fetch(`${queuePath}/${encodeURIComponent(alert.actionItem.id)}/history`);
                const body = await response.json().catch(() => ({}));
                if (!response.ok) {
                    historyBox.textContent = body.error || 'Unable to load history';
                    return;
                }
                historyBox.replaceChildren(...body.events.map(event => {
                    const line = document.createElement('div');
                    line.textContent = `${event.type} · ${new Date(event.createdAt).toLocaleString()}`;
                    return line;
                }));
            });
            queueControls.appendChild(history);
            actions.appendChild(queueControls);
        }

        if (showNavigation && alert.emailContext && alert.emailContext.kind === 'coi' && !isAnonymized) {
            const mailBtn = document.createElement('button');
            mailBtn.type = 'button';
            mailBtn.className = 'btn btn-outline btn-sm w-full';
            mailBtn.ariaLabel = `Draft email: ${alert.title}`;
            mailBtn.innerHTML = '<i class="ph ph-envelope-simple" aria-hidden="true"></i> Draft Email';
            mailBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                window.openEmailDraftDrawer(alert);
            });
            card.querySelector('.alert-actions').appendChild(mailBtn);
        }

        container.appendChild(card);
    });
}

export function renderStatsAndScorecard(analytics) {
    document.getElementById('stat-papers').textContent = analytics.health.total_papers;
    document.getElementById('stat-reviewers').textContent = analytics.health.total_reviewers;
    document.getElementById('stat-reviews').textContent = analytics.health.total_reviews;
    document.getElementById('stat-mismatches').textContent = analytics.mismatches.totalMismatches;

    if (analytics.scorecard) {
        const scorecardContainer = document.getElementById('quality-scorecard');
        scorecardContainer.innerHTML = '';

        const dimensions = [
            { key: 'coverage', label: 'Review Coverage' },
            { key: 'integrity', label: 'Conflict Integrity' },
            { key: 'satisfaction', label: 'Bidding Satisfaction' },
            { key: 'discussion', label: 'Discussion Health' }
        ];

        dimensions.forEach(dim => {
            const data = analytics.scorecard[dim.key];
            let cssClass = 'danger';
            if (data.score == null) cssClass = 'warning';
            if (data.score === 100) cssClass = 'perfect';
            else if (data.score >= 80) cssClass = 'good';
            else if (data.score >= 60) cssClass = 'warning';

            const card = document.createElement('div');
            card.className = `scorecard-card ${cssClass}`;
            card.innerHTML = `
                <div class="scorecard-header">
                    <span class="scorecard-title">${escapeHtml(dim.label)}</span>
                    <span class="scorecard-score ${cssClass}">${data.score == null ? '—' : escapeHtml(data.score)}</span>
                </div>
                <div class="scorecard-deductions">
                    <ul style="list-style-type: none; padding-left: 0;"></ul>
                </div>
            `;
            const ul = card.querySelector('ul');
            if (data.deductions.length > 0) {
                data.deductions.forEach(d => {
                    const li = document.createElement('li');
                    if (typeof d === 'string') {
                        li.textContent = d;
                    } else {
                        li.style.marginBottom = '0.5rem';
                        const a = document.createElement('a');
                        a.href = '#';
                        a.className = 'deduction-link';
                        a.style.color = 'inherit';
                        a.style.textDecoration = 'underline';
                        a.textContent = d.text;
                        a.ariaLabel = `${dim.label}: ${d.text}`;
                        a.addEventListener('click', (e) => {
                            e.preventDefault();
                            const idsJson = d.affectedIds ? JSON.stringify(d.affectedIds) : "[]";
                            window.applyFilterAndNavigate(d.target, d.filterKey, idsJson, d.customTitle || '');
                        });
                        li.appendChild(a);
                    }
                    ul.appendChild(li);
                });
            }
            scorecardContainer.appendChild(card);
        });
    }
}

export function renderAwardsTab(data) {
    if (!data) return;

    // TOP 5 REVIEWERS
    const revBody = document.getElementById('top-reviewers-body');
    if (revBody) {
        if (data.topReviewers && data.topReviewers.length > 0) {
            revBody.innerHTML = data.topReviewers.map((r, index) => `
                <tr data-index="${index}" style="cursor:pointer;">
                    <td style="font-weight: bold;"><button type="button" class="row-open">${escapeHtml(r.first_name)} ${escapeHtml(r.last_name)}</button></td>
                    <td style="font-family: 'Roboto Mono', monospace;">${r.reviews_done}</td>
                    <td style="font-family: 'Roboto Mono', monospace;">${r.avg_word_count}</td>
                    <td style="font-family: 'Roboto Mono', monospace;">${parseFloat(r.calibration_index||0).toFixed(2)}</td>
                </tr>
            `).join('');
            revBody.onclick = event => {
                const row = event.target.closest('tr[data-index]');
                if (!row || !revBody.contains(row)) return;
                const reviewer = data.topReviewers[Number(row.dataset.index)];
                if (reviewer) window.openReviewerModal(reviewer.id, `${reviewer.first_name} ${reviewer.last_name}`);
            };
        } else {
            revBody.innerHTML = '<tr><td colspan="4" class="text-center text-muted">No candidate reviewers found</td></tr>';
            revBody.onclick = null;
        }
    }

    // TOP 5 PAPERS
    const papBody = document.getElementById('top-papers-body');
    if (papBody) {
        if (data.topPapers && data.topPapers.length > 0) {
            papBody.innerHTML = data.topPapers.map((p, index) => `
                <tr data-index="${index}" style="cursor:pointer;">
                    <td style="font-family: 'Roboto Mono', monospace;">${p.id}</td>
                    <td style="font-weight: bold;"><button type="button" class="row-open">${escapeHtml(p.title)}</button></td>
                    <td style="font-family: 'Roboto Mono', monospace;">${parseFloat(p.avg_score||0).toFixed(2)}</td>
                    <td style="font-family: 'Roboto Mono', monospace;">${parseFloat(p.spread||0).toFixed(2)}</td>
                </tr>
            `).join('');
            papBody.onclick = event => {
                const row = event.target.closest('tr[data-index]');
                if (!row || !papBody.contains(row)) return;
                const paper = data.topPapers[Number(row.dataset.index)];
                if (paper) window.openPaperModal(paper.id);
            };
        } else {
            papBody.innerHTML = '<tr><td colspan="4" class="text-center text-muted">No candidate papers found</td></tr>';
            papBody.onclick = null;
        }
    }

    // SESSION CLUSTERS
    const clustersContainer = document.getElementById('session-clusters-container');
    if (clustersContainer) {
        clustersContainer.innerHTML = '';
        if (data.sessionClusters && Object.keys(data.sessionClusters).length > 0) {
            for (const [topic, papers] of Object.entries(data.sessionClusters)) {
                const card = document.createElement('div');
                card.style = 'background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 15px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);';

                let paperListHtml = papers.map(p => `
                    <div style="font-size: 0.85rem; padding: 6px 0; border-bottom: 1px solid #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(p.title)}">
                        <span style="font-family: 'Roboto Mono', monospace; color: var(--primary); margin-right: 5px;">#${escapeHtml(p.id)}</span>
                        ${escapeHtml(p.title)}
                    </div>
                `).join('');

                card.innerHTML = `
                    <h4 style="margin-top: 0; margin-bottom: 10px; color: var(--text-main); font-size: 1rem;">${escapeHtml(topic)} <span class="badge bg-neutral" style="float: right;">${papers.length}</span></h4>
                    <div role="group" aria-label="${escapeHtml(topic)}" tabindex="0" style="max-height: 150px; overflow-y: auto;">
                        ${paperListHtml}
                    </div>
                `;
                clustersContainer.appendChild(card);
            }
        } else {
            clustersContainer.innerHTML = '<div class="text-muted" style="grid-column: 1 / -1;">No accepted papers with topics found. Try accepting some papers.</div>';
        }
    }
}
