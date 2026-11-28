const { extractValue } = require('../../utils/excelHelper');

function mapAuthor(row, headerMap, useFallback = true) {
    if (headerMap) {
        const getVal = (name) => {
            const idx = headerMap[name.toLowerCase()];
            return idx ? extractValue(row.getCell(idx)) : null;
        };
        const fallback = (index) => useFallback ? extractValue(row.getCell(index)) : null;
        return {
            externalPersonId: getVal('person #') ?? getVal('member #') ?? fallback(7),
            firstName: getVal('first name') ?? fallback(2),
            lastName: getVal('last name') ?? fallback(3),
            email: getVal('email') ?? fallback(4),
            country: getVal('country') ?? fallback(5),
            affiliation: getVal('affiliation') ?? fallback(6),
            webPage: getVal('web page') ?? null
        };
    }
    return {
        externalPersonId: extractValue(row.getCell(7)),
        firstName: extractValue(row.getCell(2)),
        lastName: extractValue(row.getCell(3)),
        email: extractValue(row.getCell(4)),
        country: extractValue(row.getCell(5)),
        affiliation: extractValue(row.getCell(6))
    };
}

module.exports = mapAuthor;
