const { extractValue, getHeaderMap } = require('../utils/excelHelper');
const { externalId } = require('./workbookMapping');

const words = name => String(name ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);

// Finds the participant a committee sheet's row refers to. The sheet's own header decides the numbering:
// "Member #" is the committee's "#", while "Person #" is the number the Authors sheet uses.
function memberLookup(sheet, context, position, labels = ['member #', 'person #']) {
    const headers = getHeaderMap(sheet);
    const column = labels.map(label => headers[label]).find(Boolean) ?? position;
    const byPerson = Object.entries(headers).some(([label, index]) => index === column && /^(reviewer )?person\b/.test(label));
    let nameMismatches = 0;
    const participantFor = (number, row) => {
        if (byPerson || !context.members) return context.participantMap[externalId(number)];
        const member = context.members.get(externalId(number));
        const given = headers['member name'] ? words(extractValue(row.getCell(headers['member name']))) : [];
        const known = words(member?.name);
        if (given.length && known.length && !given.some(word => known.includes(word))) nameMismatches++;
        return member?.participantId;
    };
    return { participantFor, mismatches: () => nameMismatches ? { nameMismatches } : {} };
}

module.exports = memberLookup;
