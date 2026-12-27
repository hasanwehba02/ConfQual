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
3. **Reviewer.** Open **Chair submissions**, choose the conference, and select
   **Revoke reviewer access** next to the person, once for each track. They lose
   access to their assigned papers and PDFs immediately.
4. **Author.** In the same edition, revoke their entry in the author invitations
   list. This stops new Invited Demos submissions and edits. It does not remove
   papers they already submitted.
5. **Imported-paper nominations.** Select **Revoke nomination** for any that are
   not yet confirmed.
6. **Pending invitations.** Check all four lists again: members (in **Members**),
   chairs and authors (in **Conference setup**), and reviewers (in **Chair
   submissions**). Revoke anything sent to any address the person uses. This also
   covers a second account, which the app cannot link to the first. An old pending
   invitation also blocks a new one to the same address until you revoke it.
7. **Workspace role or support grant.** If they have any workspace role or a
   temporary support grant, ask your operator to remove it. The app has no screen
   for either.

Then ask the person to sign in and confirm the conference is gone, or have your
operator check.

## Known gaps

| Gap | Effect | What to do now |
|---|---|---|
| No single removal action or combined view of a person's roles | A role is easy to miss | Follow every step above |
| A chair with a conflict on any paper in a track cannot revoke any reviewer on that track | This includes the lead chair. It keeps reviewer assignments private. If the lead is the only chair, nobody can revoke those reviewers | Ask a chair without a conflict on the track. If there is none, the lead can appoint one under **Conference setup** |
| Revoking an author leaves their papers in place | They and their coauthors can still open them | No removal in the app; ask your operator |
| Coauthor access cannot be removed by a chair | The coauthor keeps read access | The paper's owner can remove them while editing is open |
| Research Papers is open to any verified account | They can still submit as an ordinary author | Cannot be blocked for one account |
| A confirmed imported-paper link cannot be revoked | The author keeps the linked paper | No removal in the app; ask your operator |
| Revoking one role leaves pending invitations for other roles | They could accept, for example, an older chair invitation | Step 6 |
| Lead chairs cannot be removed or replaced in the app | Needs a database change | See "Database Setup" in the README |

For this rule, being listed as a coauthor counts only after the chair confirms it.
Conflicts from an imported paper still count after the import is deleted. If an
import was deleted before migration 024, its conflicts are unknown, so every
chair is blocked on that track. Ask your operator to restore the conflict record
from a backup.

An assisting chair can revoke reviewers and any reviewer invitation, including
one the lead chair sent. They cannot cancel an invitation to become a chair.

Removing access cannot recall files the person has already downloaded.
