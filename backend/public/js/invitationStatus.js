// What a chair reads after inviting someone.
export const invitationStatus = (result, email) => result?.emailed
    ? `Invitation emailed to ${email}. It ends after seven days.`
    : `Invitation created, but no email was sent. Ask ${email} to sign in at ${window.location.host} with this address. It ends after seven days.`;

// Authors open this link once, and the conference then appears in My submissions.
export const submissionLink = draftId => `${window.location.origin}/?submit=${draftId}`;
