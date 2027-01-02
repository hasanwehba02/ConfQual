const trackTemplates = Object.freeze({
    research: Object.freeze({ admission: 'open', form: 'blind_pdf', anonymous: true }),
    demos: Object.freeze({ admission: 'invited', form: 'short_abstract', anonymous: false })
});

// The same papers, with the authors shown to the reviewers.
const namedResearch = Object.freeze({ admission: 'open', form: 'pdf', anonymous: false });

function isUtcInstant(value) {
    const instant = typeof value === 'string' ? new Date(value) : new Date(NaN);
    return Number.isFinite(instant.getTime()) && instant.toISOString() === value && /^[1-9]\d{3}-/.test(value);
}

function evaluateTrackPolicy(policy, { actor, at, invited, eligible, conflicted }) {
    if (!Object.hasOwn(trackTemplates, policy.track)) return { allowed: false, reason: 'unknown_track' };
    if (!['open', 'invited'].includes(policy.template?.admission)) {
        return { allowed: false, reason: 'unknown_admission' };
    }
    if (actor === 'chair') {
        if (conflicted) return { allowed: false, reason: 'conflict' };
        return eligible === true
            ? { allowed: true }
            : { allowed: false, reason: 'chair_access_required' };
    }
    if (actor !== 'author') return { allowed: false, reason: 'unknown_actor' };
    if (!(at instanceof Date && at < new Date(policy.deadline))) {
        return { allowed: false, reason: 'deadline_closed' };
    }
    if (policy.template.admission === 'invited' && invited !== true) {
        return { allowed: false, reason: 'invitation_required' };
    }
    return { allowed: true };
}

function rehearseTrackPolicy(policy) {
    const deadline = new Date(policy.deadline);
    const before = new Date(deadline.getTime() - 1);
    return {
        version: policy.version,
        template: policy.template,
        scenarios: [
            ['Author without an invitation before the deadline', { actor: 'author', at: before }],
            ['Invited author before the deadline', { actor: 'author', invited: true, at: before }],
            ['Invited author at the deadline', { actor: 'author', invited: true, at: deadline }],
            ['Invited author after the deadline', { actor: 'author', invited: true, at: new Date(deadline.getTime() + 1) }],
            ['Eligible chair', { actor: 'chair', eligible: true }],
            ['Conflicted lead chair', { actor: 'chair', eligible: true, conflicted: true }]
        ].map(([label, scenario]) => ({ label, ...evaluateTrackPolicy(policy, scenario) }))
    };
}

function validatePublicationPolicies(policies, { demos: usesDemos = true } = {}) {
    const research = policies.find(policy => policy.track === 'research');
    const demos = policies.find(policy => policy.track === 'demos');
    const errors = [];
    if (!research) errors.push('Save the Research Papers policy.');
    if (usesDemos && !demos) errors.push('Save the Invited Demos policy.');
    if (usesDemos && research && demos && !(new Date(demos.deadline) > new Date(research.deadline))) {
        errors.push('The Invited Demos deadline must be later than the Research Papers deadline.');
    }
    return {
        ready: errors.length === 0,
        revisions: policies.map(({ track, version }) => ({ track, version })),
        errors
    };
}

module.exports = { trackTemplates, namedResearch, isUtcInstant, evaluateTrackPolicy, rehearseTrackPolicy, validatePublicationPolicies };
