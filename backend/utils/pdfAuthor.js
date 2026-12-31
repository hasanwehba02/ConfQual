const { inflateSync } = require('node:zlib');

const MAX_INFLATED = 4 * 1024 * 1024;
const blank = value => !value || /^(anonymous|anon\.?|unknown|author|authors?\(s\))$/i.test(value);

function namedIn(text) {
    // A text string is (literal) or <hex>. Either may be UTF-16, so NUL bytes are dropped.
    const plain = value => value.replace(/[\0þÿ]/g, '').trim();
    for (const [, literal, hex] of text.matchAll(/\/Author\s*(?:\(((?:\\[\s\S]|[^\\()]){0,500})\)|<([0-9A-Fa-f\s]{0,2000})>)/g)) {
        if (!blank(plain(hex === undefined ? literal : Buffer.from(hex.replace(/\s/g, ''), 'hex').toString('latin1')))) return true;
    }
    for (const [, creator] of text.matchAll(/<dc:creator>([\s\S]{0,2000}?)<\/dc:creator>/g)) {
        if (!blank(creator.replace(/<[^>]*>/g, '').trim())) return true;
    }
    return false;
}

// Whether the file properties of a PDF seem to name its author. It reads the properties only, not
// the pages, and it misses encrypted files, so "false" is not proof of an anonymous paper.
function pdfNamesAuthor(buffer) {
    const text = buffer.toString('latin1');
    if (namedIn(text)) return true;
    // Newer PDFs keep their properties in compressed object streams.
    let left = MAX_INFLATED;
    for (const { index, 0: head } of text.matchAll(/\/Type\s*\/ObjStm\b[^]{0,300}?stream\r?\n/g)) {
        try {
            const inflated = inflateSync(buffer.subarray(index + head.length), { maxOutputLength: left });
            left -= inflated.length;
            if (namedIn(inflated.toString('latin1'))) return true;
        } catch {
            // Not a stream this can read, or larger than what is left.
        }
        if (left <= 0) break;
    }
    return false;
}

module.exports = { pdfNamesAuthor };
