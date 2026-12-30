const base = '/api/conference-access';

export function el(tag, text = '') {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
}

// Text people typed, with their line breaks kept.
export function prose(text) {
    const node = el('p', text);
    node.style.whiteSpace = 'pre-wrap';
    node.style.overflowWrap = 'anywhere';
    return node;
}

export function button(text, onClick) {
    const node = el('button', text);
    node.type = 'button';
    node.className = 'btn btn-sm';
    node.addEventListener('click', onClick);
    return node;
}

export async function request(path, signal, body) {
    const response = await fetch(base + path, {
        signal,
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    });
    const data = await response.json();
    signal.throwIfAborted();
    if (!response.ok) throw new Error(data?.error || 'Decision request failed.');
    return data;
}

// Shows a reviewer what the other reviewers of the paper submitted.
export function renderPeerReviews(list, reviews) {
    list.replaceChildren(...reviews.map(review => {
        const item = el('li');
        item.append(el('p', `${review.author} · Recommendation ${review.recommendation} (from -3 to 3) · Confidence ${review.confidence} (from 1 to 5)`),
            prose(review.comments_to_authors));
        return item;
    }));
    if (!reviews.length) list.textContent = 'No other reviews yet.';
}

// Shows the author's responses and the messages of one paper.
export function renderThread(list, { rebuttals, messages }) {
    const entry = (heading, body) => {
        const item = el('li');
        item.append(el('p', heading), prose(body));
        return item;
    };
    list.replaceChildren(
        ...rebuttals.map(row => entry(`Author response, version ${row.version} · ${new Date(row.written_at).toLocaleString()}`, row.body)),
        ...messages.map(row => entry([row.mine ? `${row.author} (you)` : row.author, row.reviewer_email,
            new Date(row.posted_at).toLocaleString()].filter(Boolean).join(' · '), row.body)));
    if (!rebuttals.length && !messages.length) list.textContent = 'No messages yet.';
}
