const db = require('../config/database');
const { subreviewerAccess } = require('./nativeDelegation');

async function resolveWorkspace(user) {
    if (!user?.sub) {
        throw new Error('Authenticated user id required');
    }

    return db.withTransaction(async (client) => {
        await client.query(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            [user.sub]
        );
        const existing = await client.query(
            `SELECT wm.workspace_id, wm.role
             FROM workspace_member wm
             WHERE wm.user_id = $1
             ORDER BY wm.created_at ASC
             LIMIT 1`,
            [user.sub]
        );

        if (existing.rows[0]) {
            return {
                workspaceId: existing.rows[0].workspace_id,
                role: existing.rows[0].role
            };
        }

        const created = await client.query(
            `INSERT INTO workspace (owner_user_id, name)
             VALUES ($1, $2)
             RETURNING id`,
            [user.sub, workspaceName(user)]
        );
        const workspaceId = created.rows[0].id;

        await client.query(
            `INSERT INTO workspace_member (workspace_id, user_id, role)
             VALUES ($1, $2, 'admin')
             ON CONFLICT (workspace_id, user_id) DO NOTHING`,
            [workspaceId, user.sub]
        );

        return { workspaceId, role: 'admin' };
    });
}

async function resolveAuthContext(user, authUser) {
    if (!user?.sub) {
        throw new Error('Authenticated user id required');
    }

    const { rows: [membership] } = await db.query(
        `SELECT wm.workspace_id, wm.role
         FROM workspace_member wm
         WHERE wm.user_id = $1
         ORDER BY wm.created_at ASC
         LIMIT 1`,
        [user.sub]
    );
    const email = authUser?.email_confirmed_at && typeof authUser.email === 'string'
        ? authUser.email.trim().toLowerCase()
        : null;
    if (membership) {
        const mfaRequired = ['admin', 'chair'].includes(membership.role) || await hasPrivilegedConferenceContext(user.sub, email);
        return {
            workspaceId: membership.workspace_id,
            role: membership.role,
            conferenceOnly: false,
            accessUnavailable: false,
            mfaRequired
        };
    }

    const { rows: [conferenceMember] } = await db.query(
        `SELECT cm.role
         FROM conference_member cm
         WHERE cm.user_id = $1
         LIMIT 1`,
        [user.sub]
    );
    const viewerContext = async (conferenceOnly = true) => ({
        workspaceId: null,
        role: 'viewer',
        conferenceOnly,
        accessUnavailable: !conferenceOnly,
        mfaRequired: await hasPrivilegedConferenceContext(user.sub, email)
    });

    const invitationQueries = [
        [
            `SELECT i.id FROM conference_invitation i
             WHERE i.email = $1 AND i.status = 'pending' AND i.expires_at > clock_timestamp()
               AND EXISTS (
                   SELECT 1 FROM conference_member lead
                   WHERE (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
                     AND lead.user_id = i.invited_by AND lead.role = 'lead_chair'
               ) LIMIT 1`,
            email ? [email] : null
        ],
        [
            `SELECT i.id FROM native_author_invitation i
             JOIN conference_publication p ON p.draft_id = i.draft_id
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE (i.accepted_by = $2 AND i.status = 'accepted')
                OR ($1::text IS NOT NULL AND i.email = $1 AND i.status = 'pending'
                    AND i.expires_at > clock_timestamp()) LIMIT 1`,
            [email, user.sub]
        ],
        [
            `SELECT i.id FROM native_chair_invitation i
             JOIN conference_publication p ON p.draft_id = i.draft_id
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE (i.accepted_by = $2 AND i.status = 'accepted')
                OR ($1::text IS NOT NULL AND i.email = $1 AND i.status = 'pending'
                    AND i.expires_at > clock_timestamp()) LIMIT 1`,
            [email, user.sub]
        ],
        [
            `SELECT i.id FROM native_reviewer_invitation i
             JOIN conference_publication p ON p.draft_id = i.draft_id
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE (i.accepted_by = $2 AND i.status = 'accepted' AND EXISTS (
                    SELECT 1 FROM native_reviewer_appointment a
                    WHERE a.invitation_id = i.id AND a.revoked_at IS NULL
               )) OR ($1::text IS NOT NULL AND i.email = $1 AND i.status = 'pending'
                    AND i.expires_at > clock_timestamp()) LIMIT 1`,
            [email, user.sub]
        ],
        [`SELECT dg.id ${subreviewerAccess()} LIMIT 1`, [user.sub, email]],
        [
            `SELECT 1 FROM conference_publication p
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             JOIN draft_track_policy t ON t.draft_id = p.draft_id AND
               ((t.track = 'research' AND t.version = p.research_version) OR
                (t.track = 'demos' AND t.version = p.demos_version))
             JOIN native_conference_author j ON j.draft_id = p.draft_id AND j.account_id = $2
             WHERE $1::text IS NOT NULL AND t.template->>'admission' = 'open'
               AND t.deadline > clock_timestamp()
             LIMIT 1`,
            [email, user.sub]
        ],
        [
            `SELECT 1 FROM native_submission s
             JOIN conference_publication p ON p.draft_id = s.draft_id
             JOIN LATERAL (
                 SELECT r.status, r.coauthors FROM native_submission_revision r
                 WHERE r.submission_id = s.id ORDER BY r.version DESC LIMIT 1
             ) current_revision ON true
             WHERE current_revision.status IN ('draft', 'submitted')
               AND (s.author_id = $2
                    OR EXISTS (
                        SELECT 1 FROM native_submission_coauthor c
                        WHERE c.submission_id = s.id AND c.account_id = $2
                    )
                    OR ($1::text IS NOT NULL AND current_revision.status = 'submitted'
                        AND current_revision.coauthors @> jsonb_build_array(jsonb_build_object('email', $1))
                        AND NOT EXISTS (
                            SELECT 1 FROM native_submission_coauthor c
                            WHERE c.submission_id = s.id AND (c.email = $1 OR c.account_id = $2)
                        )
                    )) LIMIT 1`,
            [email, user.sub]
        ],
        [
            `SELECT 1 FROM native_import_continuation c
             JOIN conference_draft d ON d.id = c.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE (c.status = 'nominated' AND $1::text IS NOT NULL AND c.nominated_email = $1
                    AND c.expires_at > clock_timestamp() AND EXISTS (
                        SELECT 1 FROM paper p
                        JOIN paper_author_new a ON a.workspace_id = p.workspace_id AND a.paper_id = p.id
                          AND a.is_corresponding IS TRUE
                        JOIN participant person ON person.workspace_id = p.workspace_id
                          AND person.edition_id = p.edition_id AND person.id = a.participant_id
                        JOIN researcher r ON r.workspace_id = person.workspace_id AND r.id = person.researcher_id
                        WHERE p.workspace_id = c.workspace_id AND p.edition_id = c.edition_id AND p.id = c.paper_id
                          AND NOT COALESCE(p.is_deleted, false) AND person.id = c.participant_id
                          AND lower(trim(r.email)) = c.nominated_email
                    )) OR (c.claimed_by = $2 AND c.status IN ('claimed', 'linked'))
             LIMIT 1`,
            [email, user.sub]
        ]
    ];

    for (const [sql, params] of invitationQueries) {
        if (!params) continue;
        const { rows } = await db.query(sql, params);
        if (rows?.[0]) return viewerContext();
    }
    if (await hasActiveSupportGrant(user, authUser)) {
        return {
            workspaceId: null,
            role: 'viewer',
            conferenceOnly: true,
            accessUnavailable: false,
            mfaRequired: true,
            supportOnly: true
        };
    }
    return viewerContext(Boolean(conferenceMember));
}

async function hasActiveSupportGrant(user, authUser) {
    const email = authUser?.email_confirmed_at && typeof authUser.email === 'string'
        ? authUser.email.trim().toLowerCase()
        : null;
    if (!email) return false;
    const { rows: [grant] } = await db.query(`SELECT g.id
        FROM support_grant g
        JOIN workspace_member issuer ON issuer.workspace_id = g.workspace_id
          AND issuer.user_id = g.created_by_user_id AND issuer.role = 'admin'
        JOIN trusted_activation_proof proof ON proof.scope_kind = 'support_grant'
          AND proof.scope_id = g.id AND proof.recipient_email = $2
          AND proof.issuer_user_id = g.created_by_user_id AND proof.revoked_at IS NULL
        WHERE g.support_user_id = $1 AND g.revoked_at IS NULL
          AND g.expires_at > clock_timestamp() AND proof.expires_at > clock_timestamp()
        LIMIT 1`, [user.sub, email]);
    return Boolean(grant);
}

// True for a workspace that only holds imports so far, and a person with no chair or reviewer role
// elsewhere. It decides how the page starts, never what the person may do.
async function isAnalyticsOnly({ workspaceId, role }, user, authUser) {
    if (!workspaceId || !['admin', 'chair'].includes(role)) return false;
    const { rowCount } = await db.query('SELECT 1 FROM conference_draft WHERE workspace_id = $1 LIMIT 1', [workspaceId]);
    const email = authUser?.email_confirmed_at ? authUser.email?.trim().toLowerCase() ?? null : null;
    return !rowCount && !await hasPrivilegedConferenceContext(user.sub, email);
}

async function hasPrivilegedConferenceContext(userId, email) {
    const { rowCount } = await db.query(
        `SELECT 1 FROM (
             SELECT 1 FROM conference_member cm
             WHERE cm.user_id = $1 AND cm.role IN ('lead_chair', 'chair')
             UNION ALL
             SELECT 1 FROM conference_invitation i
             WHERE $2::text IS NOT NULL AND i.email = $2 AND i.role = 'chair'
               AND i.status = 'pending' AND i.expires_at > clock_timestamp()
               AND EXISTS (
                   SELECT 1 FROM conference_member lead
                   WHERE (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
                     AND lead.user_id = i.invited_by AND lead.role = 'lead_chair'
               )
             UNION ALL
             SELECT 1 FROM native_chair_invitation i
             JOIN conference_publication p ON p.draft_id = i.draft_id
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE (i.accepted_by = $1 AND i.status = 'accepted')
                OR ($2::text IS NOT NULL AND i.email = $2 AND i.status = 'pending'
                    AND i.expires_at > clock_timestamp())
             UNION ALL
             SELECT 1 FROM native_reviewer_invitation i
             JOIN conference_publication p ON p.draft_id = i.draft_id
             JOIN conference_draft d ON d.id = p.draft_id
             JOIN workspace_member owner ON owner.workspace_id = d.workspace_id
               AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
             WHERE ((i.accepted_by = $1 AND i.status = 'accepted' AND EXISTS (
                        SELECT 1 FROM native_reviewer_appointment a
                        WHERE a.invitation_id = i.id AND a.revoked_at IS NULL
                    )) OR ($2::text IS NOT NULL AND i.email = $2 AND i.status = 'pending'
                        AND i.expires_at > clock_timestamp()))
             UNION ALL
             SELECT 1 ${subreviewerAccess()}
         ) privileged LIMIT 1`,
        [userId, email]
    );
    return rowCount > 0;
}

function workspaceName(user) {
    const email = typeof user.email === 'string' ? user.email.trim() : '';
    return email ? `${email}'s workspace` : 'My workspace';
}

module.exports = { hasActiveSupportGrant, isAnalyticsOnly, resolveAuthContext, resolveWorkspace };
