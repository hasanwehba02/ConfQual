const { extractValue, getHeaderMap } = require('../../utils/excelHelper');

const POSITIONS = { person: 2, firstName: 3, lastName: 4, email: 5, country: 6, affiliation: 7 };

// EasyChair gives every committee row two numbers: "#", which the other sheets call "Member #",
// and "Person #", which Authors uses. The same value can mean different people.
function committeeColumns(sheet) {
    const headers = getHeaderMap(sheet);
    const noPersonColumn = Object.entries(headers).some(([label, column]) => column === 2 && label.includes('name'));
    const person = headers['person #'] ?? headers['member #'] ?? (noPersonColumn ? 1 : POSITIONS.person);
    const firstHeader = Object.values(headers).includes(1);
    return {
        person,
        member: headers['member #'] ?? headers['#'] ?? (firstHeader ? 1 : person),
        firstName: headers['first name'] ?? POSITIONS.firstName,
        lastName: headers['last name'] ?? POSITIONS.lastName,
        email: headers.email ?? POSITIONS.email,
        country: headers.country ?? POSITIONS.country,
        affiliation: headers.affiliation ?? POSITIONS.affiliation,
        role: headers.role ?? 8
    };
}

function mapProgramCommitteeMember(row, editionId, roleIndex = 8, columns = POSITIONS) {
    return {
        editionId,
        externalPersonId: extractValue(row.getCell(columns.person)),
        firstName: extractValue(row.getCell(columns.firstName)),
        lastName: extractValue(row.getCell(columns.lastName)),
        email: extractValue(row.getCell(columns.email)),
        country: extractValue(row.getCell(columns.country)),
        affiliation: extractValue(row.getCell(columns.affiliation)),
        role: extractValue(row.getCell(roleIndex)) || 'Unknown'
    };
}

module.exports = mapProgramCommitteeMember;
module.exports.committeeColumns = committeeColumns;
