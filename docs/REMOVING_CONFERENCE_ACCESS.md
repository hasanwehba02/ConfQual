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
   chair invitations list, select **Revoke chair access** next to their entry, or
   **Revoke invitation** if it is still pending. Only the lead chair can do this.
   Revoking an assisting chair also cancels the reviewer invitations they sent that
   nobody has accepted. Reviewers who already accepted stay. If one of them has not
   set up an authenticator yet, send them a new reviewer invitation for its code.
3. **Reviewer.** Open **Chair submissions**, choose the conference, and select
   **Revoke reviewer access** next to the person, once for each track. They lose
   access to their assigned papers and PDFs immediately.
   Then select **Subreviewers** and **Withdraw** each entry that names any address
   they use, and **Refuse** each one still waiting. The list leaves out papers you
   have a conflict with, so ask another chair to check those.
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
| A chair with a conflict on any paper in a track, including an imported conflict on a nominated paper, cannot revoke any reviewer on that track | This includes the lead chair. It keeps reviewer assignments private. If the lead is the only chair, nobody can revoke those reviewers | Ask a chair without a conflict on the track. If there is none, the lead can appoint one under **Conference setup** |
| Revoking an author leaves their papers in place | They and their coauthors can still open them | No removal in the app; ask your operator |
| Coauthor access cannot be removed by a chair | The coauthor keeps read access | The paper's owner can remove them while editing is open |
| Research Papers is open to any verified account | They can still submit as an ordinary author | Cannot be blocked for one account |
| A confirmed imported-paper link cannot be revoked | The author keeps the linked paper | No removal in the app; ask your operator |
| Revoking one role leaves pending invitations for other roles | They could accept, for example, an older chair invitation | Step 6 |
| Lead chairs cannot be removed or replaced in the app | Needs a database change | See "Database Setup" in the README |

For this rule, being listed as a coauthor counts only after the chair confirms it.
Conflicts from an imported paper still count after the import is deleted.

### "An imported conflict of interest does not say who it belongs to"

An author or conflict in an imported paper could not be matched to a person, so
the app cannot tell whether it concerns someone who handles the paper.

A chair resolves this in **Chair submissions**, under **Unnamed imported conflicts**.
The list shows the submission number, sheet, row and member number, never the paper
or its reviews. Look the row up in the original workbook, then:

- **Save these people**: enter the addresses of everyone the row stands for. They
  stay excluded and everyone else gets access back.
- **Nobody is meant**: give a reason.

A second chair has to confirm either answer before the paper opens, so nobody can
open a paper alone by naming someone else. A chair who is named can no longer see or
change the answer. If that leaves no second chair, the lead chair can invite one.

Every answer is kept with the chair and the time, and can be undone, which closes
the paper again. A chair does not see entries about a paper they have a conflict
with, so another chair answers those. The operator is still needed if no other chair
can answer, if the import was deleted before the answer, or if the paper was imported
before the app recorded such rows. For the last case, importing the workbook again
into a new edition is better than a correction. A paper without any author list stays closed.

Until it is resolved:

- No chair or reviewer can open or change that paper, and no reviewer can be
  assigned to it. Other papers stay available. **Chair submissions** shows how many
  papers are closed, but not which ones.
- Nobody can revoke reviewers on that track, or end an assignment on that paper.
  Only an answer or a correction lifts this.
- The author keeps the paper, its reviews and any decision already released. A
  decision that was recorded but not released waits. A chair cannot release an
  update either.
- In the program editor the paper is shown only as “A paper on hold”, and its entry
  cannot be changed. It stays in the published program if it is already there.
  Otherwise it is left out until the record is corrected.
- An imported paper in this state cannot be nominated, and setup only counts it.

If you need your operator, give them the original workbook. Importing it again
into the same edition does not correct people already imported.

The same papers close again for everyone if the import is deleted after the link.
Restoring a paper marked as deleted reopens it. There is no correction for a paper
whose import was removed completely, except to restore a backup.

For the operator: **if the paper is not nominated yet**, correct the import itself.

```sql
-- What is missing: people without an email, and papers with rows that matched nobody
SELECT p.id AS paper_id, p.conflicts_complete, person.id AS participant_id, r.id AS researcher_id, r.first_name, r.last_name
FROM paper p LEFT JOIN (
  SELECT workspace_id, paper_id, participant_id FROM paper_author_new
  UNION SELECT workspace_id, paper_id, participant_id FROM conflict
  UNION SELECT a.workspace_id, a.paper_id, pc.evaluator_participant_id FROM paper_author_new a
    JOIN person_conflict pc ON pc.workspace_id = a.workspace_id AND pc.author_participant_id = a.participant_id
) named ON named.workspace_id = p.workspace_id AND named.paper_id = p.id
LEFT JOIN participant person ON person.id = named.participant_id
LEFT JOIN researcher r ON r.id = person.researcher_id
WHERE p.edition_id = <edition id>
  AND (p.conflicts_complete IS NOT TRUE OR COALESCE(lower(trim(r.email)), '') IN ('', 'hidden'));

-- One person whose email you know
UPDATE researcher SET email = '<email>' WHERE id = <researcher id>;

-- Once every author and conflict in the workbook is present for the paper
UPDATE paper SET conflicts_complete = true WHERE id = <paper id>;
```

**If it is nominated, claimed or linked**, correct the record kept with it. This
works whether or not the import still exists, and a later nomination of the same
paper uses it too. List what is unresolved:

```sql
SELECT id, title, status, edition_id, paper_id, keys FROM (
  SELECT c.*, COALESCE(source_conflicts, (
      SELECT k.source_conflicts FROM native_import_continuation k
      WHERE k.workspace_id = c.workspace_id AND k.paper_id = c.paper_id
        AND array_to_string(k.source_conflicts, ' ') NOT LIKE '%unknown:%' LIMIT 1
    ), import_conflict_keys(id)) AS keys
  FROM native_import_continuation c
  WHERE status IN ('claimed', 'linked') OR (status = 'nominated' AND expires_at > now())
) open WHERE keys IS NULL OR array_to_string(keys, ' ') LIKE '%unknown:%';
```

| Entry | Meaning | Correction |
|---|---|---|
| `unknown:<number>` | A `participant` without an email. People with the same name and no email share one entry | Add a key for anyone else it stands for first, then replace it with that person's key |
| `unknown:rows` | The import could not match some rows, or predates this check | Compare the paper's authors and conflicts with the workbook, add a key for each missing person, then remove the entry |
| NULL | Nothing was kept | Start with `SET source_conflicts = ARRAY['unknown:rows']`, then correct that entry as above |

The block lifts as soon as no `unknown` entry is left. The people you named stay
excluded and everyone else gets access back, so run these in order. An archived
conference accepts only the first correction of a record: reopen it if you need more.

```sql
-- Add a person
UPDATE native_import_continuation SET source_conflicts = array_append(
  COALESCE(source_conflicts, import_conflict_keys(id)), import_conflict_key(id, '<email>'))
WHERE id = '<id>';

-- Replace an entry, after adding anyone else it stands for
UPDATE native_import_continuation SET source_conflicts = array_replace(
  COALESCE(source_conflicts, import_conflict_keys(id)), 'unknown:<number>', import_conflict_key(id, '<email>'))
WHERE id = '<id>';

-- Remove an entry, once everyone it stands for has a key
UPDATE native_import_continuation SET source_conflicts = array_remove(
  COALESCE(source_conflicts, import_conflict_keys(id)), 'unknown:rows')
WHERE id = '<id>';
```

An assisting chair can revoke reviewers and any reviewer invitation, including
one the lead chair sent. They cannot cancel an invitation to become a chair.

Removing access cannot recall files the person has already downloaded.
