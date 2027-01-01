const client = require("../config/database");

/**
 * researcherRepository.js
 * Manages the global researcher table (replaces old author + program_committee_member tables)
 * A researcher is a person who can participate in editions as author, evaluator, or SC chair
 */

const emailCache = new Map();
const nameCache = new Map();

function cacheResearcher(researcher) {
    if (!researcher) return;
    const workspaceId = client.getWorkspaceId();
    if (researcher.email) {
        emailCache.set(`${workspaceId}:${researcher.email.trim().toLowerCase()}`, researcher);
    }
    // A shared name must not lend one person's email to another who has none.
    if (!researcher.email && (researcher.first_name || researcher.last_name)) {
        const key = `${(researcher.first_name || '').trim().toLowerCase()}::${(researcher.last_name || '').trim().toLowerCase()}`;
        nameCache.set(`${workspaceId}:${key}`, researcher);
    }
}

/**
 * Find or create a researcher by email (deduplicated globally)
 * @param {Object} data - { firstName, lastName, email, country, affiliation, webPage }
 * @param {Function} canBe - rejects a name match that is known to be someone else
 * @returns {Object} researcher record
 */
async function findOrCreateResearcher({ firstName, lastName, email, country, affiliation, webPage }, canBe = () => true) {
    const workspaceId = client.getWorkspaceId();
    const fn = (firstName || '').trim();
    const ln = (lastName || '').trim();
    const normalizedEmail = email && email.trim() !== '' && email.toLowerCase() !== 'hidden'
        ? email.trim().toLowerCase()
        : null;

    const emailKey = `${workspaceId}:${normalizedEmail}`;
    if (normalizedEmail && emailCache.has(emailKey)) {
        return emailCache.get(emailKey);
    }

    const nameKey = `${fn.toLowerCase()}::${ln.toLowerCase()}`;
    const scopedNameKey = `${workspaceId}:${nameKey}`;
    if (!normalizedEmail && nameCache.has(scopedNameKey) && canBe(nameCache.get(scopedNameKey))) {
        return nameCache.get(scopedNameKey);
    }

    // Try to find existing researcher by email (if provided and valid)
    if (normalizedEmail) {
        const existing = await client.query(
            `SELECT * FROM researcher WHERE LOWER(TRIM(email)) = $1`,
            [normalizedEmail]
        );

        if (existing.rows.length > 0) {
            cacheResearcher(existing.rows[0]);
            return existing.rows[0];
        }
    }

    // Try to find by name match (fallback for researchers without email)
    const nameMatch = await client.query(
        `SELECT * FROM researcher
         WHERE LOWER(TRIM(first_name)) = $1
         AND LOWER(TRIM(last_name)) = $2
         AND (email IS NULL OR email = $3)
         ORDER BY id`,
        [fn.toLowerCase(), ln.toLowerCase(), normalizedEmail]
    );

    const match = nameMatch.rows.find(canBe);
    if (match) {
        cacheResearcher(match);
        return match;
    }

    // Create new researcher
    const result = await client.query(
        `INSERT INTO researcher (first_name, last_name, email, country, affiliation, web_page)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [
            fn,
            ln,
            normalizedEmail,
            country || null,
            affiliation || null,
            webPage || null
        ]
    );

    const created = result.rows[0];
    cacheResearcher(created);
    return created;
}

/**
 * Bulk find-or-create researchers.
 * Returns a Map keyed by the input index → researcher row.
 *
 * Strategy:
 *   - Rows WITH email   → single INSERT … ON CONFLICT DO UPDATE, then fetch all by email
 *   - Rows WITHOUT email → per-row name-match fallback (rare, preserves dedup correctness)
 *
 * @param {Array<{firstName,lastName,email,country,affiliation,webPage,externalPersonId}>} items
 * @param {number} editionId - two person numbers in one edition are two people, whatever their names
 * @returns {Promise<Map<number, Object>>} index → researcher
 */
async function bulkFindOrCreateResearchers(items, editionId) {
    const resultMap = new Map(); // index → researcher

    const { rows: known } = await client.query(
        'SELECT researcher_id, external_person_id FROM participant WHERE edition_id = $1', [editionId]);
    const personNumbers = new Map(known.map(row => [row.researcher_id, String(row.external_person_id)]));

    // An address under several last names is a placeholder, so it identifies nobody.
    const lastNames = new Map();
    for (const { email, lastName } of items) {
        const address = (email || '').trim().toLowerCase();
        lastNames.set(address, (lastNames.get(address) ?? new Set()).add((lastName || '').trim().toLowerCase()));
    }

    const withEmail = [];
    const withoutEmail = [];

    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const normalizedEmail = it.email && it.email.trim() !== '' && it.email.toLowerCase() !== 'hidden'
            ? it.email.trim().toLowerCase()
            : null;
        if (normalizedEmail && lastNames.get(normalizedEmail).size === 1) {
            withEmail.push({ index: i, ...it, normalizedEmail });
        } else {
            withoutEmail.push({ index: i, ...it, email: null });
        }
    }

    // --- Bulk path for rows that have an email ---
    if (withEmail.length > 0) {
        const people       = [...new Map(withEmail.toReversed().map(r => [r.normalizedEmail, r])).values()].reverse();
        const firstNames   = people.map(r => (r.firstName  || '').trim());
        const surnames     = people.map(r => (r.lastName   || '').trim());
        const emails       = people.map(r => r.normalizedEmail);
        const countries    = people.map(r => r.country    || null);
        const affiliations = people.map(r => r.affiliation || null);
        const webPages     = people.map(r => r.webPage    || null);

        // Single upsert — inserts new rows, updates name/affiliation on conflict
        await client.query(`
            INSERT INTO researcher (first_name, last_name, email, country, affiliation, web_page)
            SELECT * FROM unnest(
                $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]
            )
            ON CONFLICT (workspace_id, email) WHERE email IS NOT NULL AND email <> 'hidden'
            DO UPDATE SET
                first_name  = COALESCE(NULLIF(EXCLUDED.first_name,  ''), researcher.first_name),
                last_name   = COALESCE(NULLIF(EXCLUDED.last_name,   ''), researcher.last_name),
                country     = COALESCE(EXCLUDED.country,     researcher.country),
                affiliation = COALESCE(EXCLUDED.affiliation, researcher.affiliation),
                web_page    = COALESCE(EXCLUDED.web_page,    researcher.web_page)
        `, [firstNames, surnames, emails, countries, affiliations, webPages]);

        // Fetch all by email in one query
        const fetched = await client.query(
            `SELECT * FROM researcher WHERE LOWER(TRIM(email)) = ANY($1::text[])`,
            [emails]
        );
        const byEmail = new Map(fetched.rows.map(r => [r.email.trim().toLowerCase(), r]));

        for (const item of withEmail) {
            const row = byEmail.get(item.normalizedEmail);
            if (row) {
                cacheResearcher(row);
                resultMap.set(item.index, row);
            }
        }
    }

    // --- Sequential fallback for rows without email ---
    for (const item of withoutEmail) {
        const number = String(item.externalPersonId);
        const researcher = await findOrCreateResearcher(item, ({ id }) => personNumbers.has(id)
            ? personNumbers.get(id) === number
            : Boolean((item.firstName || '').trim() && (item.lastName || '').trim()));
        personNumbers.set(researcher.id, number);
        resultMap.set(item.index, researcher);
    }

    return resultMap;
}

module.exports = {
    findOrCreateResearcher,
    bulkFindOrCreateResearchers,
};
