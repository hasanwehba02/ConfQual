// The text of each notification. It names the paper but never the outcome, so reading a
// mailbox reveals no decision.
const allowed = ['conference_name', 'conference_year', 'paper_title', 'sign_in_link', 'reviews', 'due'];
const templates = {
    // Names no paper: an email can be read by others, and a title may point to its authors.
    review_reminder: {
        subject: 'Reviews due for {{conference_name}} {{conference_year}}',
        body: 'Hello,\n\nYou still have {{reviews}} to submit for {{conference_name}} {{conference_year}}. Due: {{due}}.\n\nSign in to ConfQual and open My reviews: {{sign_in_link}}\n\nYou get this email because you accepted to review for this conference. If you cannot review, please tell the chairs.'
    },
    decision_released: {
        subject: 'A decision on your paper is available',
        body: 'A decision on "{{paper_title}}" is available for {{conference_name}} {{conference_year}}. Sign in to ConfQual and open My submissions to read it.'
    },
    decision_updated: {
        subject: 'The decision on your paper was updated',
        body: 'The decision on "{{paper_title}}" for {{conference_name}} {{conference_year}} was updated. Sign in to ConfQual and open My submissions to read it.'
    }
};

function renderNotification(name, variables) {
    if (!Object.hasOwn(templates, name)) throw new Error('Unknown notification template');
    if (Object.keys(variables).some(key => !allowed.includes(key))) throw new Error('Notification variable not allowed');
    const fill = text => text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
        if (!Object.hasOwn(variables, key)) throw new Error('Notification variable missing');
        return String(variables[key]);
    });
    return { subject: fill(templates[name].subject), body: fill(templates[name].body) };
}

module.exports = { renderNotification };
