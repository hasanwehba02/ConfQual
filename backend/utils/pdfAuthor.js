const { inflateSync } = require('node:zlib');

// A hostile file must not keep the server busy, so every search gives up after a few tries.
const MAX_TRIES = 50;
const MAX_INFLATED = 4 * 1024 * 1024;
const blank = value => !value || /^(anonymous|anon\.?|unknown|author|authors?\(s\))$/i.test(value);

// The text that follows each occurrence of a marker, at most `length` characters.
function* after(text, marker, length) {
    let at = -1;
    for (let tries = 0; tries < MAX_TRIES && (at = text.indexOf(marker, at + 1)) !== -1; tries++) {
        yield { index: at + marker.length, part: text.slice(at + marker.length, at + marker.length + length) };
    }
}

function namedIn(text) {
    // A text string is (literal) or <hex>. Either may be UTF-16, so NUL bytes are dropped.
    const plain = value => value.replace(/[\0þÿ]/g, '').trim();
    for (const { part } of after(text, '/Author', 2100)) {
        const value = /^\s{0,20}(?:\(((?:\\[\s\S]|[^\\()]){0,500})\)|<([0-9A-Fa-f\s]{0,2000})>)/.exec(part);
        if (value && !blank(plain(value[2] === undefined ? value[1] : Buffer.from(value[2].replace(/\s/g, ''), 'hex').toString('latin1')))) return true;
    }
    for (const { part } of after(text, '<dc:creator>', 2000)) {
        const end = part.indexOf('</dc:creator>');
        if (end !== -1 && !blank(part.slice(0, end).replace(/<[^>]*>/g, '').trim())) return true;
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
    for (const { index, part } of after(text, '/ObjStm', 320)) {
        const head = /^[^]{0,300}?stream\r?\n/.exec(part);
        if (!head) continue;
        try {
            const inflated = inflateSync(buffer.subarray(index + head[0].length), { maxOutputLength: left });
            left -= inflated.length;
            if (namedIn(inflated.toString('latin1'))) return true;
        } catch (error) {
            // Not a stream this can read, or larger than what is left.
            if (error.code === 'ERR_BUFFER_TOO_LARGE') break;
        }
        if (left <= 0) break;
    }
    return false;
}

module.exports = { pdfNamesAuthor };
