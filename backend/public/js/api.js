export async function fetchDashboardData(conferenceId = null) {
    const qs = conferenceId ? `?conferenceId=${conferenceId}` : '';
    const res = await fetch(`/api/analytics/dashboard${qs}`);
    if (!res.ok) throw new Error('Failed to fetch dashboard data');
    return res.json();
}

export async function fetchSettings() {
    const res = await fetch('/api/settings');
    if (!res.ok) throw new Error('Failed to fetch settings');
    return res.json();
}

export async function saveSettings(settings) {
    const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings)
    });
    if (!res.ok) throw new Error('Failed to save settings');
    return res.json();
}

export async function logError(errorData) {
    return fetch('/api/analytics/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(errorData)
    });
}

// Returns false when the note was not stored, so the caller can keep what was typed.
export async function saveNote(note) {
    const res = await fetch('/api/analytics/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(note)
    }).catch(() => null);
    if (!res?.ok) window.alert('The note could not be saved. Your text is still here.');
    return Boolean(res?.ok);
}

export async function importData(formData) {
    const res = await fetch('/api/analytics/import', {
        method: 'POST',
        body: formData
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || 'Import failed');
    return result;
}

export async function fetchPapers(limit = 50, offset = 0, conferenceId = null) {
    const cq = conferenceId ? `&conferenceId=${conferenceId}` : '';
    const res = await fetch(`/api/analytics/papers?limit=${limit}&offset=${offset}${cq}`);
    if (!res.ok) throw new Error('Failed to fetch papers');
    return res.json();
}

export async function fetchReviewers(limit = 50, offset = 0, conferenceId = null) {
    const cq = conferenceId ? `&conferenceId=${conferenceId}` : '';
    const res = await fetch(`/api/analytics/reviewers?limit=${limit}&offset=${offset}${cq}`);
    if (!res.ok) throw new Error('Failed to fetch reviewers');
    return res.json();
}

export async function fetchSubmissions(limit = 50, offset = 0, conferenceId = null) {
    const cq = conferenceId ? `&conferenceId=${conferenceId}` : '';
    const res = await fetch(`/api/analytics/submissions?limit=${limit}&offset=${offset}${cq}`);
    if (!res.ok) throw new Error('Failed to fetch submissions');
    return res.json();
}

export async function fetchConferences() {
    const res = await fetch('/api/analytics/conferences');
    if (!res.ok) throw new Error('Failed to fetch conferences');
    return res.json();
}

export async function fetchComparison() {
    const res = await fetch('/api/analytics/comparison');
    if (!res.ok) throw new Error('Failed to fetch comparison data');
    return res.json();
}

export async function deleteConference(id) {
    const res = await fetch(`/api/analytics/conferences/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Failed to delete conference');
    return res.json();
}

export async function updateConference(id, data) {
    const res = await fetch(`/api/analytics/conferences/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });
    if (!res.ok) throw new Error('Failed to update conference');
    return res.json();
}

export async function uploadConference(formData) {
    const res = await fetch('/api/analytics/process-conference', {
        method: 'POST',
        body: formData
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || 'Upload failed');
    return result;
}

// Notes are private to chairs. `emptyText` says so to everyone else.
export async function fetchNotes(query) {
    const res = await fetch(`/api/analytics/notes?${query}`);
    return {
        notes: res.ok ? await res.json() : [],
        emptyText: res.status === 403 ? 'Only chairs can see notes.' : 'No notes yet.'
    };
}
