const { getHeaderMap } = require('../utils/excelHelper');
const { externalId } = require('./workbookMapping');

// Finds the participant a committee sheet's row refers to. The sheet's own header decides the numbering:
// "Member #" is the committee's "#", while "Person #" is the number the Authors sheet uses.
function memberLookup(sheet, context, position, labels = ['member #', 'person #']) {
    const headers = getHeaderMap(sheet);
    const column = labels.map(label => headers[label]).find(Boolean) ?? position;
    const byPerson = Object.entries(headers).some(([label, index]) => index === column && /^(reviewer )?person\b/.test(label));
    return byPerson || !context.members
        ? number => context.participantMap[externalId(number)]
        : number => context.members.get(externalId(number));
}

module.exports = memberLookup;
