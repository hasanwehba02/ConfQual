import { loadConferences } from './conferences.js';
import { loadDashboardData } from './dashboardView.js';

export function showUploadError(element, error) {
    element.setAttribute('role', 'alert');
    element.textContent = error?.message || 'An error occurred during processing. Please try again.';
    element.classList.remove('hidden');
}

function updateDropZoneText() {
    const fileInput = document.getElementById('excelFile');
    const dropZone = document.getElementById('drop-zone');
    const names = [...fileInput.files].map(file => file.name).join(', ');
    dropZone.querySelector('p').textContent = names ? `SELECTED: ${names}` : 'DRAG & DROP .XLSX OR .CSV FILES HERE';
}

function uploadData(files) {
    const formData = new FormData();
    for (const file of files) formData.append('excelFile', file);
    return formData;
}

export function wireUploadView({ sharedOnly = false } = {}) {
    const uploadDrawer = document.getElementById('upload-drawer');
    const uploadForm = document.getElementById('upload-form');
    const fileInput = document.getElementById('excelFile');
    const dropZone = document.getElementById('drop-zone');
    const loadingState = document.getElementById('loading-state');
    const submitBtn = document.getElementById('submit-upload');
    const uploadResult = document.getElementById('upload-result');
    const preview = document.getElementById('import-preview');
    const previewContent = document.getElementById('import-preview-content');
    const previewHeading = document.getElementById('import-preview-heading');
    const previewSummary = document.getElementById('import-preview-summary');
    const previewError = document.getElementById('import-preview-error');
    const mappingDetails = document.getElementById('import-mapping-details');
    const savedMappingControls = document.getElementById('import-saved-mapping-controls');
    const saveMappingControls = document.getElementById('import-save-mapping-controls');
    const conferenceName = document.getElementById('conf-name');
    const excludedConfirmation = document.getElementById('excluded-rows-confirmation');
    const excludedCheckbox = document.getElementById('confirm-excluded-rows');
    const savedMappingSelect = document.getElementById('saved-import-mapping');
    const applyMappingButton = document.getElementById('apply-import-mapping');
    const mappingName = document.getElementById('import-mapping-name');
    const saveMappingButton = document.getElementById('save-import-mapping');
    const mappingStatus = document.getElementById('import-mapping-status');
    const progressStage = document.getElementById('import-progress-stage');
    const cancelImportButton = document.getElementById('cancel-import');
    const importHistory = document.getElementById('import-history');
    let customFields = [];
    let previewData = null;
    let previewFiles = null;
    let previewValidatedMapping = null;
    let previewRequest = null;
    let requestGeneration = 0;
    let finalImporting = false;
    let activeImportId = null;
    let savingMapping = false;
    let target = null;
    const importBase = () => target ? `/api/conference-access/${target.id}` : '/api/analytics';

    const showPreviewError = (message = '') => {
        previewError.textContent = message;
        previewError.classList.toggle('hidden', !message);
    };

    // The open drawer covers the dashboard, which conference-only accounts never see, so show results in it.
    const placeUploadResult = () => {
        if (uploadDrawer.classList.contains('closed')) document.getElementById('dashboard-content').prepend(uploadResult);
        else {
            uploadForm.before(uploadResult);
            uploadResult.scrollIntoView({ block: 'nearest' });
        }
    };

    const setImportBusy = (busy, stage = 'Preparing import…') => {
        finalImporting = busy;
        submitBtn.classList.toggle('hidden', busy);
        dropZone.classList.toggle('hidden', busy);
        loadingState.classList.toggle('hidden', !busy);
        cancelImportButton.classList.toggle('hidden', !busy || !activeImportId);
        cancelImportButton.disabled = false;
        progressStage.textContent = stage;
    };

    const renderImportHistory = (runs = []) => {
        importHistory.replaceChildren();
        if (!runs.length) {
            importHistory.textContent = 'No imports recorded yet.';
            return;
        }
        const list = document.createElement('ul');
        for (const run of runs.slice(0, 5)) {
            const item = document.createElement('li');
            const totals = run.reconciliation?.totals;
            const counts = totals ? ` · ${totals.papers} papers, ${formatReviewCount(run.reconciliation)}` : '';
            item.textContent = `${run.sourceName} · ${run.status} · ${run.stage}${counts}${run.error ? ` · ${run.error}` : ''}`;
            list.append(item);
        }
        importHistory.append(list);
    };

    const loadImportHistory = async () => {
        const base = importBase();
        const response = await fetch(`${base}/import-status`);
        if (!response.ok) return [];
        const { runs = [] } = await response.json();
        if (base !== importBase()) return [];
        renderImportHistory(runs);
        return runs;
    };

    const pollImport = async (pollUrl) => {
        while (true) {
            const response = await fetch(pollUrl);
            if (!response.ok) throw new Error('Could not confirm the import result.');
            const result = await response.json();
            progressStage.textContent = result.stage || 'Importing workbook…';
            if (result.status === 'done') return result;
            if (['error', 'cancelled', 'interrupted'].includes(result.status)) {
                throw new Error(result.error || `Import ${result.status}.`);
            }
            if (!['queued', 'running', 'cancel_requested'].includes(result.status)) {
                throw new Error('Could not confirm the import result.');
            }
            await new Promise(resolve => setTimeout(resolve, 800));
        }
    };

    const clearPreview = () => {
        previewRequest?.abort();
        previewRequest = null;
        customFields = [];
        previewData = null;
        previewFiles = null;
        previewValidatedMapping = null;
        preview.classList.add('hidden');
        previewContent.replaceChildren();
        previewSummary.replaceChildren();
        mappingDetails.open = false;
        mappingName.value = '';
        mappingStatus.textContent = '';
        showPreviewError();
        excludedCheckbox.checked = false;
        excludedConfirmation.classList.add('hidden');
        submitBtn.textContent = 'Preview import';
        submitBtn.disabled = !fileInput.files.length || savingMapping;
    };

    const currentMapping = () => {
        const mapping = Object.fromEntries(['submissions', 'authors'].map(sheet => [
            sheet, Object.fromEntries(
                [...previewContent.querySelectorAll(`[data-sheet="${sheet}"] select[data-field]`)].map(select => [
                    select.dataset.field,
                    select.value === '' ? null : Number(select.value)
                ])
            )
        ]));
        if (customFields.length) mapping.customFields = customFields;
        return mapping;
    };

    const customFieldsMatch = () => {
        const validated = previewValidatedMapping?.customFields || [];
        return validated.length === customFields.length && customFields.every((field, index) =>
            ['column', 'name', 'type', 'visibility'].every(key => field[key] === validated[index][key]));
    };

    const mappingMatchesValidated = () => customFieldsMatch() && [...previewContent.querySelectorAll('[data-sheet] select[data-field]')].every((select) => {
        const value = select.value === '' ? null : Number(select.value);
        const validated = previewValidatedMapping?.[select.closest('[data-sheet]').dataset.sheet]?.[select.dataset.field] ?? null;
        return value === validated;
    });

    const updateConfirmState = () => {
        if (!previewData) {
            submitBtn.disabled = Boolean(previewRequest) || savingMapping || !fileInput.files.length;
            submitBtn.textContent = previewRequest ? 'Checking workbook…' : 'Preview import';
            return;
        }
        const excluded = previewData.sheets.reduce((total, sheet) => total + (sheet.rows?.excluded || 0), 0);
        const mappingIsFresh = mappingMatchesValidated();
        submitBtn.disabled = Boolean(previewRequest) || savingMapping ||
            (mappingIsFresh && (!previewData.canImport || (excluded > 0 && !excludedCheckbox.checked)));
        if (!mappingIsFresh) previewHeading.textContent = 'Column choices changed';
        else if (!previewData.canImport) previewHeading.textContent = 'Resolve workbook issues';
        else previewHeading.textContent = excluded ? 'Review excluded rows' : 'Ready to import';
        previewSummary.hidden = !mappingIsFresh;
        excludedConfirmation.classList.toggle('hidden', !mappingIsFresh || !previewData.canImport || !excluded);
        if (previewRequest) submitBtn.textContent = 'Checking workbook…';
        else if (!mappingIsFresh) submitBtn.textContent = 'Check updated mapping';
        else submitBtn.textContent = previewData.canImport ? 'Confirm import' : 'Resolve workbook issues to continue';
        applyMappingButton.disabled = Boolean(previewRequest) || savingMapping || !savedMappingSelect.value;
        saveMappingButton.disabled = Boolean(previewRequest) || savingMapping ||
            !mappingIsFresh || !previewData.canImport || !mappingName.value.trim();
    };

    const renderSavedMappings = (names, selected = '') => {
        savedMappingControls.classList.toggle('hidden', !names.length);
        savedMappingSelect.replaceChildren(new window.Option('Choose a saved mapping', ''));
        for (const name of names) savedMappingSelect.add(new window.Option(name, name));
        savedMappingSelect.value = selected;
    };

    const renderPreview = (data) => {
        customFields = (data.mapping?.customFields || []).map(field => ({ ...field }));
        previewContent.replaceChildren();
        previewSummary.replaceChildren();
        mappingDetails.open ||= !data.canImport;
        saveMappingControls.classList.toggle('hidden', Boolean(target) || !data.canImport);
        const addSummaryLine = (message, className = '') => {
            const line = document.createElement('p');
            line.className = className;
            line.textContent = message;
            previewSummary.append(line);
        };
        if (data.canImport && customFields.length) {
            addSummaryLine(`Custom fields: ${customFields.map(field => field.name).join(', ')}.`);
        }
        const globalIssues = Array.isArray(data.issues) ? data.issues : [];
        for (const issue of globalIssues) addSummaryLine(issue, 'import-preview-warning');
        if (data.authorWarning) addSummaryLine(`Warning: ${data.authorWarning}`, 'import-preview-warning');
        for (const sheet of data.sheets || []) {
            const section = document.createElement('section');
            section.dataset.sheet = sheet.key;
            const heading = document.createElement('h3');
            heading.textContent = sheet.name;
            section.append(heading);
            const { ready, excluded } = sheet.rows;
            const count = sheet.key === 'submissions'
                ? `Submissions: ${ready} ready`
                : `Author rows: ${ready} passed workbook checks`;
            if (data.canImport) addSummaryLine(`${count}${excluded ? `, ${excluded} excluded` : ''}.`);
            if (data.canImport && sheet.personNumberConflicts) {
                const rows = sheet.personNumberConflicts === 1 ? 'author row has a conflicting person number' : 'author rows have conflicting person numbers';
                addSummaryLine(`${sheet.personNumberConflicts} ${rows} in Program committee. To keep these author links, correct the person numbers and upload the workbook again.`, 'import-preview-warning');
            }
            if (data.canImport && sheet.excludedRows.length) {
                const examples = sheet.excludedRows.map(({ row, reason }) => `row ${row}: ${reason}`);
                addSummaryLine(`${sheet.name} examples: ${examples.join(' · ')}.`, 'text-muted');
            }
            for (const issue of sheet.issues || []) addSummaryLine(`${sheet.name}: ${issue}`, 'import-preview-warning');
            const fields = document.createElement('div');
            for (const field of sheet.fields || []) {
                const group = document.createElement('div');
                group.className = 'import-mapping-group';
                const label = document.createElement('label');
                label.textContent = `${field.label}${field.required ? ' (required)' : ''}`;
                const select = document.createElement('select');
                select.id = `import-${sheet.key}-${field.key}`;
                label.htmlFor = select.id;
                select.className = 'form-select';
                select.dataset.field = field.key;
                const blank = document.createElement('option');
                blank.value = '';
                blank.textContent = 'Not mapped';
                select.append(blank);
                for (const column of sheet.columns || []) {
                    const option = document.createElement('option');
                    option.value = String(column.index);
                    option.textContent = `Column ${column.index}: ${column.label || 'Unnamed column'}`;
                    if (data.mapping?.[sheet.key]?.[field.key] === column.index) option.selected = true;
                    select.append(option);
                }
                const sample = document.createElement('p');
                sample.className = 'import-mapping-sample text-muted';
                const updateSample = () => {
                    const column = sheet.columns.find(({ index }) => String(index) === select.value);
                    const values = column?.samples.filter(value => value.trim());
                    sample.hidden = !column;
                    sample.textContent = values?.length ? `Examples: ${values.join(' · ')}` : 'No values in the sampled rows.';
                };
                updateSample();
                select.addEventListener('change', () => {
                    updateSample();
                    excludedCheckbox.checked = false;
                    updateConfirmState();
                });
                group.append(label, select, sample);
                fields.append(group);
            }
            section.append(fields);
            if (sheet.key === 'submissions' && sheet.columns?.length) {
                const editor = customFieldEditor(sheet.columns, sheet.standardColumns ?? [], customFields, fields, () => {
                    excludedCheckbox.checked = false;
                    updateConfirmState();
                });
                section.append(editor);
            }
            previewContent.append(section);
        }
        if (data.canImport && data.sheets.some(sheet => sheet.key === 'authors' && sheet.rows.ready > 0)) {
            addSummaryLine('Author matching happens during import. The final summary gives the skip counts and reasons.', 'text-muted');
        }
        if ((data.otherSheets || []).length) {
            const otherSheets = document.createElement('p');
            otherSheets.className = 'text-muted';
            otherSheets.textContent = `Standard import rules apply to ${data.otherSheets.join(', ')}.`;
            previewContent.append(otherSheets);
        }
        preview.classList.remove('hidden');
    };

    // Global Drag and Drop Auto-import
    let dragCounter = 0;
    const globalDragOverlay = document.getElementById('global-drag-overlay');

    document.body.addEventListener('dragenter', (e) => {
        e.preventDefault();
        if (finalImporting) return;
        dragCounter++;
        if (globalDragOverlay) globalDragOverlay.classList.remove('hidden');
    });

    document.body.addEventListener('dragover', (e) => {
        e.preventDefault();
    });

    document.body.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragCounter--;
        if (dragCounter <= 0) {
            dragCounter = 0;
            if (globalDragOverlay) globalDragOverlay.classList.add('hidden');
        }
    });

    document.body.addEventListener('drop', (e) => {
        e.preventDefault();
        dragCounter = 0;
        if (globalDragOverlay) globalDragOverlay.classList.add('hidden');

        if (finalImporting) return;

        if (e.dataTransfer.files.length) {
            fileInput.files = e.dataTransfer.files;
            updateDropZoneText();
            requestGeneration += 1;
            clearPreview();
            // Open the upload drawer so the user can name the conference
            setTimeout(() => {
                console.log("Opening upload drawer from drop event...");
                uploadDrawer.classList.remove('closed');
                uploadDrawer.classList.add('open');
            }, 50);
        }
    });

    document.getElementById('browse-btn')?.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
        if (finalImporting) return;
        updateDropZoneText();
        requestGeneration += 1;
        clearPreview();
    });
    excludedCheckbox.addEventListener('change', updateConfirmState);
    savedMappingSelect.addEventListener('change', updateConfirmState);
    mappingName.addEventListener('input', updateConfirmState);
    cancelImportButton.addEventListener('click', async () => {
        if (!activeImportId) return;
        cancelImportButton.disabled = true;
        progressStage.textContent = 'Requesting cancellation…';
        try {
            const response = await fetch(`${importBase()}/import-status/${activeImportId}`, { method: 'DELETE' });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Could not cancel this import.');
            progressStage.textContent = result.stage || 'Cancelling…';
        } catch (error) {
            cancelImportButton.disabled = false;
            progressStage.textContent = error.message;
        }
    });

    const requestPreview = async (selectedFiles, savedMappingName) => {
        const generation = ++requestGeneration;
        previewRequest?.abort();
        previewRequest = new AbortController();
        const formData = uploadData(selectedFiles);
        if (savedMappingName) formData.append('savedMappingName', savedMappingName);
        else if (previewData) formData.append('mapping', JSON.stringify(currentMapping()));
        updateConfirmState();
        showPreviewError();
        mappingStatus.textContent = '';
        try {
            const response = await fetch(`${importBase()}/preview-import`, { method: 'POST', body: formData, signal: previewRequest.signal });
            const data = await response.json();
            if (generation !== requestGeneration || fileInput.files[0] !== selectedFiles[0]) return;
            if (!response.ok) throw new Error(data.error || 'Could not preview this workbook.');
            previewData = data;
            previewFiles = selectedFiles;
            previewValidatedMapping = data.mapping || {};
            excludedCheckbox.checked = false;
            renderSavedMappings(data.savedMappings, savedMappingName);
            renderPreview(data);
        } catch (error) {
            if (generation !== requestGeneration || error.name === 'AbortError') return;
            showPreviewError(error.message || 'Could not preview this workbook.');
        } finally {
            if (generation === requestGeneration) {
                previewRequest = null;
                updateConfirmState();
            }
        }
    };

    applyMappingButton.addEventListener('click', () => {
        if (!finalImporting && previewFiles && savedMappingSelect.value) {
            requestPreview(previewFiles, savedMappingSelect.value);
        }
    });

    saveMappingButton.addEventListener('click', async () => {
        if (finalImporting || savingMapping || previewRequest || !previewData?.canImport || !mappingMatchesValidated()) return;
        const files = previewFiles;
        const name = mappingName.value.trim();
        if (target || !files || !name) return;
        savingMapping = true;
        updateConfirmState();
        mappingStatus.textContent = 'Saving mapping…';
        const formData = uploadData(files);
        formData.append('mapping', JSON.stringify(previewValidatedMapping));
        formData.append('name', name);
        try {
            const response = await fetch('/api/analytics/import-mappings', { method: 'POST', body: formData });
            const data = await response.json();
            if (previewFiles !== files) return;
            if (!response.ok) throw new Error(data.error || 'Could not save this mapping.');
            const names = new Set([...previewData.savedMappings, data.name]);
            previewData.savedMappings = [...names].sort();
            renderSavedMappings(previewData.savedMappings, data.name);
            if (mappingName.value.trim() === name) mappingName.value = '';
            mappingStatus.textContent = 'Mapping saved.';
        } catch (error) {
            if (previewFiles === files) mappingStatus.textContent = error.message;
        } finally {
            savingMapping = false;
            updateConfirmState();
        }
    });

    // Upload Submission
    uploadForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (finalImporting || previewRequest || savingMapping || fileInput.files.length === 0) return;

        const selectedFiles = [...fileInput.files];
        const hasExcludedRows = (previewData?.sheets || []).some((sheet) => (sheet.rows?.excluded || 0) > 0);
        const isConfirming = previewData?.canImport
            && previewFiles?.[0] === selectedFiles[0]
            && mappingMatchesValidated()
            && (!hasExcludedRows || excludedCheckbox.checked);
        const confName = conferenceName.value.trim();
        const confShortName = document.getElementById('conf-short-name')?.value.trim();
        const confYear = document.getElementById('conf-year')?.value.trim();

        if (isConfirming && !confName) {
            conferenceName.value = '';
            conferenceName.reportValidity();
            return;
        }

        const formData = uploadData(selectedFiles);

        if (!isConfirming) {
            await requestPreview(selectedFiles);
            return;
        }

        if (confName) formData.append('conferenceName', confName);
        if (confShortName) formData.append('conferenceShortName', confShortName);
        if (confYear) formData.append('conferenceYear', confYear);
        formData.append('mapping', JSON.stringify(previewValidatedMapping));
        if (hasExcludedRows) formData.append('confirmExcluded', 'true');
        activeImportId = null;
        setImportBusy(true);
        uploadResult.classList.add('hidden');
        uploadResult.textContent = '';
        uploadResult.setAttribute('role', 'status');
        placeUploadResult();

        try {
            const response = await fetch(`${importBase()}/process-conference`, {
                method: 'POST',
                body: formData
            });

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || 'Upload failed');
            }

            const data = await response.json().catch(() => ({}));
            let result;
            if (data.importId && data.pollUrl) {
                activeImportId = data.importId;
                cancelImportButton.classList.remove('hidden');
                result = await pollImport(data.pollUrl);
            }

            if (target) {
                uploadForm.reset();
                conferenceName.value = target.name;
                updateDropZoneText();
                clearPreview();
                uploadResult.classList.remove('hidden');
                showImportReport(uploadResult, result);
                placeUploadResult();
                await loadImportHistory();
                return;
            }
            uploadDrawer.classList.remove('open');
            uploadDrawer.classList.add('closed');
            document.getElementById('empty-state').classList.add('hidden');
            document.getElementById('dashboard-content').classList.remove('hidden');
            document.getElementById('dashboard-content').prepend(uploadResult);
            document.getElementById('triage-sidebar').classList.remove('hidden');
            // Refresh conference list and reload with newest conference
            await loadConferences();
            await loadDashboardData();
            if (result) {
                uploadResult.classList.remove('hidden');
                showImportReport(uploadResult, result);
                placeUploadResult();
            }
            await loadImportHistory();

        } catch (error) {
            showUploadError(uploadResult, error);
            placeUploadResult();
            console.error(error);
        } finally {
            activeImportId = null;
            setImportBusy(false);
            if (uploadDrawer.classList.contains('closed')) {
                uploadForm.reset();
                updateDropZoneText();
                clearPreview();
            }
        }
    });

    function setTarget(conference) {
        if (finalImporting || savingMapping) return false;
        target = conference;
        requestGeneration += 1;
        uploadForm.reset();
        conferenceName.readOnly = Boolean(target);
        conferenceName.value = target?.name || '';
        document.getElementById('conf-short-name').disabled = Boolean(target);
        updateDropZoneText();
        clearPreview();
        uploadResult.classList.add('hidden');
        renderImportHistory();
        if (!sharedOnly || target) {
            loadImportHistory().catch(() => { importHistory.textContent = 'Could not load import history.'; });
        }
        return true;
    }

    if (!sharedOnly) document.getElementById('upload-btn')?.addEventListener('click', () => {
        if (target) setTarget(null);
    });
    window.addEventListener('open-conference-upload', event => {
        if (!setTarget(event.detail)) {
            window.alert('Finish the current import before switching conferences.');
            return;
        }
        document.getElementById('shared-conferences-dialog').close();
        uploadDrawer.classList.remove('closed');
        uploadDrawer.classList.add('open');
        fileInput.focus();
        document.getElementById('browse-btn')?.focus();
    });

    if (sharedOnly) {
        document.getElementById('close-upload-drawer')?.addEventListener('click', () => {
            uploadDrawer.classList.remove('open');
            uploadDrawer.classList.add('closed');
        });
    }

    if (!sharedOnly) void (async () => {
        try {
            const runs = await loadImportHistory();
            const active = runs.find(run => ['queued', 'running', 'cancel_requested'].includes(run.status));
            if (!active) return;
            activeImportId = active.id;
            uploadDrawer.classList.remove('closed');
            uploadDrawer.classList.add('open');
            setImportBusy(true, active.stage);
            placeUploadResult();
            try {
                const result = await pollImport(`/api/analytics/import-status/${active.id}`);
                uploadResult.classList.remove('hidden');
                showImportReport(uploadResult, result);
                placeUploadResult();
                await loadConferences();
                await loadDashboardData();
            } catch (error) {
                uploadResult.classList.remove('hidden');
                uploadResult.textContent = error.message;
                placeUploadResult();
            } finally {
                activeImportId = null;
                setImportBusy(false);
                await loadImportHistory();
            }
        } catch (error) {
            console.error('Could not restore import progress', error);
        }
    })();
}

function customFieldEditor(columns, standardColumns, selected, requiredControls, onChange) {
    const container = document.createElement('div');
    container.className = 'import-mapping-group';
    const sourceLabel = document.createElement('label');
    sourceLabel.htmlFor = 'import-custom-column';
    sourceLabel.textContent = 'Custom submission fields (optional)';
    const source = document.createElement('select');
    source.className = 'form-select';
    source.id = sourceLabel.htmlFor;
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn';
    add.textContent = 'Add field';
    const actions = document.createElement('div');
    actions.className = 'import-mapping-actions';
    actions.append(source, add);
    const cards = document.createElement('div');
    container.append(sourceLabel, actions, cards);

    const updateChoices = () => {
        const required = [...requiredControls.querySelectorAll('select[data-field]')].map(control => Number(control.value));
        const used = new Set([...standardColumns, ...required]);
        for (const field of selected) used.add(field.column);
        source.replaceChildren(new window.Option('Choose a column', ''));
        for (const column of columns) {
            if (!used.has(column.index)) source.add(new window.Option(column.label || `Column ${column.index}`, column.index));
        }
        source.disabled = selected.length >= 16 || source.options.length === 1;
        add.disabled = !source.value;
    };

    const addCard = (field) => {
        const column = columns.find(entry => entry.index === field.column);
        const card = document.createElement('fieldset');
        card.className = 'import-custom-field';
        const legend = document.createElement('legend');
        legend.textContent = `Column ${field.column}${column?.label ? ` · ${column.label}` : ''}`;
        card.append(legend);
        const addControl = (key, caption, options) => {
            const label = document.createElement('label');
            label.textContent = caption;
            const control = document.createElement(options ? 'select' : 'input');
            control.className = 'form-select';
            if (options) {
                for (const [value, text] of options) control.add(new window.Option(text, value));
            } else {
                control.type = 'text';
                control.maxLength = 80;
            }
            control.value = field[key];
            control.addEventListener(options ? 'change' : 'input', () => {
                field[key] = control.value;
                onChange();
            });
            label.append(control);
            card.append(label);
            return control;
        };
        const name = addControl('name', 'Field name');
        addControl('type', 'Value type', [['text', 'Text'], ['number', 'Number'], ['boolean', 'Yes / No']]);
        addControl('visibility', 'Visible to', [['chairs', 'Chairs and admins'], ['workspace', 'Workspace members']]);
        const sample = document.createElement('p');
        sample.className = 'import-mapping-sample text-muted';
        const examples = column?.samples?.filter(value => value.trim());
        sample.textContent = examples?.length ? `Examples: ${examples.join(' · ')}` : 'No values in the sampled rows.';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn';
        remove.textContent = 'Remove field';
        remove.ariaLabel = `Remove field ${legend.textContent}`;
        remove.addEventListener('click', () => {
            selected.splice(selected.indexOf(field), 1);
            card.remove();
            updateChoices();
            onChange();
            source.focus();
        });
        card.append(sample, remove);
        cards.append(card);
        return name;
    };
    for (const field of selected) addCard(field);
    updateChoices();
    requiredControls.addEventListener('change', updateChoices);
    source.addEventListener('change', () => { add.disabled = !source.value; });
    add.addEventListener('click', () => {
        const column = columns.find(entry => entry.index === Number(source.value));
        if (!column) return;
        const field = { column: column.index, name: (column.label || `Column ${column.index}`).slice(0, 80), type: 'text', visibility: 'chairs' };
        selected.push(field);
        addCard(field).focus();
        updateChoices();
        onChange();
    });
    return container;
}

function formatAuthorSummary(summary) {
    if (summary === null) return 'Import complete. The workbook did not include an Authors sheet.';
    const { linksAdded, duplicateLinks, skipped } = summary;
    const rows = summary.rows - skipped.blankRow;
    if (!rows) {
        const empty = skipped.blankRow ? ` (${skipped.blankRow} empty rows)` : '';
        return `The Authors sheet has no author details${empty}, so no paper–author links were added.`;
    }
    const reasons = [
        [skipped.missingSubmissionId, 'missing submission number'],
        [skipped.missingPersonId, 'missing person number'],
        [skipped.unknownSubmission, 'submission not found'],
        [skipped.conflictingPersonNumber, 'with conflicting person numbers'],
        [skipped.unresolvedParticipant, 'could not be matched to an author']
    ].filter(([count]) => count > 0).map(([count, reason]) => `${count} ${reason}`);
    const totals = `Last import checked ${rows} author rows. Paper–author links (${linksAdded} added, ${duplicateLinks} duplicates).`;
    return reasons.length ? `${totals} Skipped rows (${reasons.join(', ')}).` : totals;
}

// Reports saved before the breakdown existed only hold the total of every stored version.
function formatReviewCount({ totals, reviews }) {
    if (!reviews) return `${totals.reviews} review records, counting every version`;
    const parts = [`${reviews.current} current`, `${reviews.superseded} superseded`];
    if (reviews.onDeletedPapers) parts.push(`${reviews.onDeletedPapers} on deleted papers`);
    return `${totals.reviews} review records (${parts.join(', ')})`;
}

const sheetLabels = {
    programCommittee: 'committee members', assignments: 'assignments', bids: 'bids', conflicts: 'conflicts',
    reviews: 'reviews', supersededReviews: 'superseded reviews', comments: 'comments', metareviews: 'metareviews',
    pcTopics: 'committee topics', submissionTopics: 'submission topics'
};

function formatSheetRows(sheets) {
    const list = count => Object.entries(sheetLabels)
        .map(([key, label]) => [sheets[key] ? count(sheets[key]) : 0, label])
        .filter(([rows]) => rows > 0).map(([rows, label]) => `${label} (${rows})`).join(', ');
    const skipped = list(sheet => sheet.skipped);
    const repeated = list(sheet => sheet.rows - sheet.stored - sheet.skipped);
    const renamed = list(sheet => sheet.nameMismatches);
    return (skipped ? ` Not imported because details are missing or the submission or person is not in this edition: ${skipped}.` : '') +
        (repeated ? ` Repeated rows ignored: ${repeated}.` : '') +
        (renamed ? ` Check these rows, whose member name differs from the committee list (the member number was used): ${renamed}.` : '');
}

function showImportReport(element, result) {
    element.textContent = formatReconciliation(result);
    const warning = result?.reconciliation?.authorWarning;
    if (!warning) return;
    const line = document.createElement('strong');
    line.className = 'import-preview-warning';
    line.textContent = ` Warning: ${warning}`;
    element.append(line);
}

function formatReconciliation(result) {
    const { totals, reviews, deletedPapers, sheets } = result.reconciliation ?? {};
    let counts = 'Import complete.';
    if (totals) {
        const deleted = deletedPapers ? ` (${deletedPapers} marked deleted)` : '';
        counts = `Imported ${totals.papers} papers${deleted}, ${totals.participants} participants, ` +
            `${formatReviewCount(result.reconciliation)}, and ${totals.comments} comments.`;
        if (reviews && reviews.current !== totals.reviews) counts += ' Compare and Shared conferences count current reviews only.';
        if (sheets) counts += formatSheetRows(sheets);
    }
    return result.authorSummary === undefined ? counts : `${counts} ${formatAuthorSummary(result.authorSummary)}`;
}
