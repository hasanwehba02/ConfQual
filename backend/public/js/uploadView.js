import { loadConferences } from './conferences.js';
import { loadDashboardData } from './dashboardView.js';

function updateDropZoneText() {
    const fileInput = document.getElementById('excelFile');
    const dropZone = document.getElementById('drop-zone');
    if (fileInput.files.length > 0) {
        const fileName = fileInput.files[0].name;
        dropZone.querySelector('p').textContent = `SELECTED: ${fileName}`;
    }
}

export function wireUploadView() {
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
    let previewData = null;
    let previewFile = null;
    let previewValidatedMapping = null;
    let previewRequest = null;
    let requestGeneration = 0;
    let finalImporting = false;
    let savingMapping = false;

    const showPreviewError = (message = '') => {
        previewError.textContent = message;
        previewError.classList.toggle('hidden', !message);
    };

    const clearPreview = () => {
        previewRequest?.abort();
        previewRequest = null;
        previewData = null;
        previewFile = null;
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

    const currentMapping = () => Object.fromEntries(
        ['submissions', 'authors'].map((sheet) => [sheet, Object.fromEntries(
            [...previewContent.querySelectorAll(`[data-sheet="${sheet}"] select[data-field]`)].map((select) => [
                select.dataset.field,
                select.value === '' ? null : Number(select.value)
            ])
        )])
    );

    const mappingMatchesValidated = () => [...previewContent.querySelectorAll('[data-sheet] select[data-field]')].every((select) => {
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
        previewContent.replaceChildren();
        previewSummary.replaceChildren();
        mappingDetails.open ||= !data.canImport;
        saveMappingControls.classList.toggle('hidden', !data.canImport);
        const addSummaryLine = (message, className = '') => {
            const line = document.createElement('p');
            line.className = className;
            line.textContent = message;
            previewSummary.append(line);
        };
        const globalIssues = Array.isArray(data.issues) ? data.issues : [];
        for (const issue of globalIssues) addSummaryLine(issue, 'import-preview-warning');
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

    const requestPreview = async (selectedFile, savedMappingName) => {
        const generation = ++requestGeneration;
        previewRequest?.abort();
        previewRequest = new AbortController();
        const formData = new FormData();
        formData.append('excelFile', selectedFile);
        if (savedMappingName) formData.append('savedMappingName', savedMappingName);
        else if (previewData) formData.append('mapping', JSON.stringify(currentMapping()));
        updateConfirmState();
        showPreviewError();
        mappingStatus.textContent = '';
        try {
            const response = await fetch('/api/analytics/preview-import', { method: 'POST', body: formData, signal: previewRequest.signal });
            const data = await response.json();
            if (generation !== requestGeneration || fileInput.files[0] !== selectedFile) return;
            if (!response.ok) throw new Error(data.error || 'Could not preview this workbook.');
            previewData = data;
            previewFile = selectedFile;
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
        if (!finalImporting && previewFile && savedMappingSelect.value) {
            requestPreview(previewFile, savedMappingSelect.value);
        }
    });

    saveMappingButton.addEventListener('click', async () => {
        if (finalImporting || savingMapping || previewRequest || !previewData?.canImport || !mappingMatchesValidated()) return;
        const file = previewFile;
        const name = mappingName.value.trim();
        if (!file || !name) return;
        savingMapping = true;
        updateConfirmState();
        mappingStatus.textContent = 'Saving mapping…';
        const formData = new FormData();
        formData.append('excelFile', file);
        formData.append('mapping', JSON.stringify(previewValidatedMapping));
        formData.append('name', name);
        try {
            const response = await fetch('/api/analytics/import-mappings', { method: 'POST', body: formData });
            const data = await response.json();
            if (previewFile !== file) return;
            if (!response.ok) throw new Error(data.error || 'Could not save this mapping.');
            const names = new Set([...previewData.savedMappings, data.name]);
            previewData.savedMappings = [...names].sort();
            renderSavedMappings(previewData.savedMappings, data.name);
            if (mappingName.value.trim() === name) mappingName.value = '';
            mappingStatus.textContent = 'Mapping saved.';
        } catch (error) {
            if (previewFile === file) mappingStatus.textContent = error.message;
        } finally {
            savingMapping = false;
            updateConfirmState();
        }
    });

    // Upload Submission
    uploadForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (finalImporting || previewRequest || savingMapping || fileInput.files.length === 0) return;

        const selectedFile = fileInput.files[0];
        const hasExcludedRows = (previewData?.sheets || []).some((sheet) => (sheet.rows?.excluded || 0) > 0);
        const isConfirming = previewData?.canImport
            && previewFile === selectedFile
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

        const formData = new FormData();
        formData.append('excelFile', selectedFile);

        if (!isConfirming) {
            await requestPreview(selectedFile);
            return;
        }

        if (confName) formData.append('conferenceName', confName);
        if (confShortName) formData.append('conferenceShortName', confShortName);
        if (confYear) formData.append('conferenceYear', confYear);
        formData.append('mapping', JSON.stringify(previewValidatedMapping));
        if (hasExcludedRows) formData.append('confirmExcluded', 'true');
        finalImporting = true;
        submitBtn.classList.add('hidden');
        dropZone.classList.add('hidden');
        loadingState.classList.remove('hidden');
        uploadResult.classList.add('hidden');
        uploadResult.textContent = '';
        const globalLoadingOverlay = document.getElementById('global-loading-overlay');
        if (globalLoadingOverlay) globalLoadingOverlay.classList.remove('hidden');

        try {
            const response = await fetch('/api/analytics/process-conference', {
                method: 'POST',
                body: formData
            });

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || 'Upload failed');
            }

            const data = await response.json().catch(() => ({}));
            let authorSummary;
            if (data.importId && data.pollUrl) {
                let status = 'running';
                while (status === 'running') {
                    await new Promise(r => setTimeout(r, 800));
                    const statusResponse = await fetch(data.pollUrl);
                    if (!statusResponse.ok) throw new Error('Could not confirm the import result.');
                    const result = await statusResponse.json();
                    status = result.status;
                    if (status === 'error') throw new Error(result.error || 'Import failed in background');
                    if (status === 'done') authorSummary = result.authorSummary;
                    else if (status !== 'running') throw new Error('Could not confirm the import result.');
                }
            }

            uploadDrawer.classList.remove('open');
            uploadDrawer.classList.add('closed');
            document.getElementById('empty-state').classList.add('hidden');
            document.getElementById('dashboard-content').classList.remove('hidden');
            document.getElementById('triage-sidebar').classList.remove('hidden');
            // Refresh conference list and reload with newest conference
            await loadConferences();
            await loadDashboardData();
            if (authorSummary !== undefined) {
                uploadResult.classList.remove('hidden');
                uploadResult.textContent = formatAuthorSummary(authorSummary);
            }

        } catch (error) {
            alert(error.message || "An error occurred during processing. Please try again.");
            console.error(error);
        } finally {
            finalImporting = false;
            submitBtn.classList.remove('hidden');
            dropZone.classList.remove('hidden');
            loadingState.classList.add('hidden');
            const globalLoadingOverlay = document.getElementById('global-loading-overlay');
            if (globalLoadingOverlay) globalLoadingOverlay.classList.add('hidden');
            if (uploadDrawer.classList.contains('closed')) {
                uploadForm.reset();
                dropZone.querySelector('p').textContent = 'DRAG & DROP .XLSX HERE';
                clearPreview();
            }
        }
    });
}

function formatAuthorSummary(summary) {
    if (summary === null) return 'Import complete. The workbook did not include an Authors sheet.';
    const { rows, linksAdded, duplicateLinks, skipped } = summary;
    const reasons = [
        [skipped.blankRow, 'blank'],
        [skipped.missingSubmissionId, 'missing submission number'],
        [skipped.missingPersonId, 'missing person number'],
        [skipped.unknownSubmission, 'submission not found'],
        [skipped.conflictingPersonNumber, 'with conflicting person numbers'],
        [skipped.unresolvedParticipant, 'could not be matched to an author']
    ].filter(([count]) => count > 0).map(([count, reason]) => `${count} ${reason}`);
    const totals = `Last import checked ${rows} author rows. Paper–author links (${linksAdded} added, ${duplicateLinks} duplicates).`;
    return reasons.length ? `${totals} Skipped rows (${reasons.join(', ')}).` : totals;
}
