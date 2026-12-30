// Proposes reviewers for papers that need more. Papers with the fewest possible reviewers go
// first, and each gets the free reviewer with the fewest papers.
// `hidden` is the part of a load the chair may not know about. It counts but is not shown.
// shortcut: greedy, so it can miss a full assignment that exists. Use a flow solver if chairs hit that.
function suggestAssignments({ papers, reviewers, conflicts, perPaper, maxLoad }) {
    const load = new Map(reviewers.map(reviewer => [reviewer.id, reviewer.load]));
    const limit = reviewer => Math.min(maxLoad, reviewer.capacity ?? maxLoad);
    // By paper: building a key for every pair of a large track is what takes the time.
    const conflicted = new Map(papers.map(paper => [paper.id, new Set()]));
    for (const pair of conflicts) {
        const [paper, reviewer] = pair.split(':');
        conflicted.get(paper)?.add(reviewer);
    }
    const isConflicted = (paper, reviewer) => conflicted.get(paper.id).has(reviewer.id);
    const possible = paper => reviewers.filter(reviewer => !isConflicted(paper, reviewer) && !paper.assigned.includes(reviewer.id));
    const suggestions = [];
    const unmet = [];
    // Worked out once per paper: doing it inside the sort blocked every other request for seconds.
    const choices = new Map(papers.map(paper => [paper, possible(paper)]));
    for (const paper of [...papers].sort((a, b) => choices.get(a).length - choices.get(b).length || a.id.localeCompare(b.id))) {
        let missing = perPaper - paper.assigned.length;
        const ranked = choices.get(paper).filter(reviewer => load.get(reviewer.id) < limit(reviewer))
            .sort((a, b) => load.get(a.id) - load.get(b.id) || a.email.localeCompare(b.email));
        for (const reviewer of ranked.slice(0, Math.max(missing, 0))) {
            suggestions.push({ submission_id: paper.id, title: paper.title, appointment_id: reviewer.id, email: reviewer.email, expertise: reviewer.expertise,
                reason: `No known conflict. Has ${load.get(reviewer.id) - (reviewer.hidden ?? 0)} of at most ${limit(reviewer)} papers before this one.` });
            load.set(reviewer.id, load.get(reviewer.id) + 1);
            missing -= 1;
        }
        if (missing > 0) {
            const conflictCount = reviewers.filter(reviewer => isConflicted(paper, reviewer)).length;
            const full = possible(paper).filter(reviewer => load.get(reviewer.id) >= limit(reviewer)).length;
            unmet.push({ submission_id: paper.id, title: paper.title, missing,
                reason: `Reviewers on this track: ${reviewers.length}. With a conflict: ${conflictCount}. Already assigned: ${paper.assigned.length}. At the limit: ${full}.` });
        }
    }
    return { suggestions, unmet };
}

module.exports = { suggestAssignments };
