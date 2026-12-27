# Removing someone's conference access

For lead chairs. There is no single "remove everywhere" action, so work through
every step for each conference and each published edition. Do the steps in this
order: removing roles first means older invitations to the same account for those
roles stop working.

You need your authenticator. The Members list identifies people by account ID,
not name or email, so confirm the ID with the person or your operator first.

## Steps

1. **Conference role.** Open **Members**, choose the conference, and select
   **Remove** next to the account. This ends chair or viewer access immediately.
2. **Assisting chair.** Open **Conference setup** and the published edition. In the
   chair invitations list, select **Revoke invitation** next to their entry, even
   if it says *accepted*. Only the lead chair can do this.
3. **Reviewer.** An accepted reviewer has no button yet. While signed in with your
   authenticator, run this in the browser console, once per track:

   ```js
   const edition = '<draft ID>';
   const base = '/api/conference-access';
   const list = await (await fetch(`${base}/drafts/${edition}/reviewer-invitations`)).json();
   console.table(list); // find the person's appointment_id
   await fetch(`${base}/native-chair/${edition}/reviewer-appointments/<appointment_id>`, { method: 'DELETE' });
   ```

   Status 204 means it worked. Their paper assignments stop working with it.
4. **Author.** In the same edition, revoke their entry in the author invitations
   list. This stops new Invited Demos submissions and edits. It does not remove
   papers they already submitted.
5. **Imported-paper nominations.** Select **Revoke nomination** for any that are
   not yet confirmed.
6. **Pending invitations.** Check all four lists again: members (in **Members**),
   chairs and authors (in **Conference setup**), and reviewers (in **Chair
   submissions**). Revoke anything sent to any address the person uses. This also
   covers a second account, which the app cannot link to the first.
7. **Workspace role.** If they are a workspace admin, ask your operator to remove
   that role. It gives access to the whole workspace, and the app has no screen for it.

Then ask the person to sign in and confirm the conference is gone, or have your
operator check.

## Known gaps

| Gap | Effect | What to do now |
|---|---|---|
| No single removal action or combined view of a person's roles | A role is easy to miss | Follow every step above |
| No button to revoke an accepted reviewer | Needs the browser console | Step 3 |
| A chair with a conflict on one of the reviewer's assigned papers cannot revoke that reviewer | The request returns 404, including for a lead chair | Ask an assisting chair without a conflict |
| A revoked author can accept an older invitation sent to another address | They can submit and edit Invited Demos again | Step 6, straight after step 4 |
| Revoking an author leaves their papers in place | They and their coauthors can still open them | No removal in the app; ask your operator |
| Coauthor access cannot be removed by a chair | The coauthor keeps read access | The paper's owner can remove them while editing is open |
| Research Papers is open to any verified account | They can still submit as an ordinary author | Cannot be blocked for one account |
| A confirmed imported-paper link cannot be revoked | The author keeps the linked paper | No removal in the app; ask your operator |
| Revoking one role leaves pending invitations for other roles | They could accept, for example, an older chair invitation | Step 6 |
| Lead chairs cannot be removed or replaced in the app | Needs a database change | See "Database Setup" in the README |

An assisting chair can revoke reviewers and any reviewer invitation, including
one the lead chair sent. They cannot cancel an invitation to become a chair.

Removing access cannot recall files the person has already downloaded.
