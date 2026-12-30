// The text of each notification. It names the paper but never the outcome, so reading a
// mailbox reveals no decision.
const allowed = ['conference_name', 'conference_year', 'paper_title', 'sign_in_link'];
const templates = {
    decision_released: {
        subject: 'A decision on your paper is available',
        body: 'A decision on "{{paper_title}}" is available for {{conference_name}} {{conference_year}}. Sign in and open My submissions to read it: {{sign_in_link}}'
    },
    decision_updated: {
        subject: 'The decision on your paper was updated',
        body: 'The decision on "{{paper_title}}" for {{conference_name}} {{conference_year}} was updated. Sign in and open My submissions to read it: {{sign_in_link}}'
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
