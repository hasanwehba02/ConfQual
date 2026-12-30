const { readWorkbook } = require("../workbookReader");
const mapProgramCommitteeMember = require("../mappers/programCommitteeMapper");
const { externalId } = require("../workbookMapping");
const { extractValue } = require("../../utils/excelHelper");
const participantRepository = require("../../repositories/participantRepository");
const researcherRepository = require("../../repositories/researcherRepository");
const client = require("../../config/database");

async function importProgramCommittee(edition, context) {
    const workbook = await readWorkbook();
    const sheet = workbook.getWorksheet("Program committee");

    if (!sheet) {
        console.log("No 'Program committee' sheet found. Skipping program committee import.");
        return;
    }

    const columns = mapProgramCommitteeMember.committeeColumns(sheet);
    const personByMember = new Map(); // "#" -> "Person #"

    // --- Step 1: Parse all rows first ---
    const seenIds = new Set();
    const members = [];
    let populated = 0;
    let skipped = 0;

    for (let i = 2; i <= sheet.rowCount; i++) {
        const row = sheet.getRow(i);
        if (!row.hasValues) continue;
        populated++;
        const member = mapProgramCommitteeMember(row, edition.id, columns.role, columns);

        if (!member.externalPersonId) { skipped++; continue; }
        const number = externalId(extractValue(row.getCell(columns.member)));
        // One number for two people names neither of them.
        const repeated = personByMember.has(number) && personByMember.get(number) !== member.externalPersonId;
        if (number) personByMember.set(number, repeated ? null : member.externalPersonId);
        if (seenIds.has(member.externalPersonId)) continue;
        seenIds.add(member.externalPersonId);
        members.push(member);
    }

    if (members.length === 0) {
        console.log(`Imported program committee members: 0`);
        console.log(`Skipped rows: ${skipped}`);
        console.log("Program committee imported successfully.\n");
        return { programCommittee: { rows: populated, stored: 0, skipped } };
    }

    // --- Step 2: Bulk find-or-create researchers (2 queries for email rows, 1 per no-email row) ---
    const researcherItems = members.map(m => ({
        externalPersonId: m.externalPersonId,
        firstName:   m.firstName,
        lastName:    m.lastName,
        email:       m.email,
        country:     m.country,
        affiliation: m.affiliation,
        webPage:     null
    }));
    const researcherMap = await researcherRepository.bulkFindOrCreateResearchers(researcherItems, edition.id);
    // researcherMap: index → researcher row

    // --- Step 3: Bulk find-or-create participants (2 queries) ---
    const participantItems = [];
    for (let i = 0; i < members.length; i++) {
        const researcher = researcherMap.get(i);
        if (!researcher) continue;
        participantItems.push({
            index:            i,
            researcherId:     researcher.id,
            editionId:        edition.id,
            externalPersonId: members[i].externalPersonId
        });
    }
    const participantByExtId = await participantRepository.bulkFindOrCreateParticipants(participantItems);
    // participantByExtId: externalPersonId → participant row

    const names = new Map(members.map(m => [m.externalPersonId, `${m.firstName ?? ''} ${m.lastName ?? ''}`]));
    for (const [number, person] of personByMember) {
        if (participantByExtId.has(person)) {
            context.members.set(number, { participantId: participantByExtId.get(person).id, name: names.get(person) });
        }
    }

    // --- Step 4: Bulk upsert evaluator roles (1 query) ---
    const evalItems = members.filter(m => m.role && participantByExtId.has(m.externalPersonId));
    if (evalItems.length > 0) {
        const participantIds = evalItems.map(m => participantByExtId.get(m.externalPersonId).id);
        const roles          = evalItems.map(m => mapRole(m.role));
        const seniors        = evalItems.map((m, i) => roles[i] === 'pc_member' && m.role.toLowerCase().includes('senior'));

        await client.query(`
            INSERT INTO evaluator (participant_id, evaluator_role, is_senior)
            SELECT * FROM unnest($1::int[], $2::text[], $3::bool[])
            ON CONFLICT (participant_id) DO UPDATE
                SET evaluator_role = EXCLUDED.evaluator_role,
                    is_senior      = EXCLUDED.is_senior
        `, [participantIds, roles, seniors]);
    }

    const imported = participantByExtId.size;
    console.log(`Imported program committee members: ${imported}`);
    console.log(`Skipped rows: ${skipped}`);
    console.log("Program committee imported successfully.\n");
    return { programCommittee: { rows: populated, stored: imported, skipped } };
}

function mapRole(role) {
    const lower = role.toLowerCase();
    if (lower.includes('sub-reviewer') || lower.includes('subreviewer')) return 'subreviewer';
    if (lower.includes('chair')) return 'pc_chair';
    return 'pc_member';
}

module.exports = importProgramCommittee;

