// Proposes reviewers for papers that need more. Papers with the fewest possible reviewers go
// first, and each gets the free reviewer with the fewest papers.
// shortcut: greedy, so it can miss a full assignment that exists. Use a flow solver if chairs hit that.
function suggestAssignments({ papers, reviewers, conflicts, perPaper, maxLoad }) {
    const load = new Map(reviewers.map(reviewer => [reviewer.id, reviewer.load]));
    const isConflicted = (paper, reviewer) => conflicts.has(`${paper.id}:${reviewer.id}`);
    const possible = paper => reviewers.filter(reviewer => !isConflicted(paper, reviewer) && !paper.assigned.includes(reviewer.id));
    const suggestions = [];
    const unmet = [];
    for (const paper of [...papers].sort((a, b) => possible(a).length - possible(b).length || a.id.localeCompare(b.id))) {
        let missing = perPaper - paper.assigned.length;
        const ranked = possible(paper).filter(reviewer => load.get(reviewer.id) < maxLoad)
            .sort((a, b) => load.get(a.id) - load.get(b.id) || a.email.localeCompare(b.email));
        for (const reviewer of ranked.slice(0, Math.max(missing, 0))) {
            suggestions.push({ submission_id: paper.id, title: paper.title, appointment_id: reviewer.id, email: reviewer.email,
                reason: `No known conflict. Has ${load.get(reviewer.id)} of at most ${maxLoad} papers before this one.` });
            load.set(reviewer.id, load.get(reviewer.id) + 1);
            missing -= 1;
        }
        if (missing > 0) {
            const conflicted = reviewers.filter(reviewer => isConflicted(paper, reviewer)).length;
            const full = possible(paper).filter(reviewer => load.get(reviewer.id) >= maxLoad).length;
            unmet.push({ submission_id: paper.id, title: paper.title, missing,
                reason: `Of ${reviewers.length} reviewer(s), ${conflicted} have a conflict, ${paper.assigned.length} are already assigned and ${full} are at the limit.` });
        }
    }
    return { suggestions, unmet };
}

module.exports = { suggestAssignments };
