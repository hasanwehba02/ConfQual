const { stat } = require('node:fs/promises');
const { addAbortSignal } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const JSZip = require('jszip');
const { SaxesParser } = require('saxes');
const { openPromise } = require('yauzl');
const { ImportFormatError } = require('../utils/appError');

const MiB = 1024 * 1024;
const limits = Object.freeze({
    fileBytes: 25 * MiB,
    expandedBytes: 32 * MiB,
    partBytes: 8 * MiB,
    parts: 256,
    sheets: 48,
    sheetRows: 20000,
    rows: 40000,
    columns: 512,
    cells: 120000,
    rangeCells: 120000,
    merges: 512,
    elements: 750000,
    xmlDepth: 64,
    validationMs: 15000
});

function withinLimit(condition, description) {
    if (!condition) throw new ImportFormatError(`Workbook exceeds the ${description} limit. Split it into smaller files and try again.`);
}

function columnNumber(letters) {
    return [...letters.toUpperCase()].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0);
}

function checkCell(ref, budget, maxColumns) {
    const address = ref?.slice(ref.lastIndexOf('!') + 1);
    const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/i.exec(address);
    if (!match) return;
    const left = columnNumber(match[1]);
    const top = Number(match[2]);
    const right = match[3] ? columnNumber(match[3]) : left;
    const bottom = match[4] ? Number(match[4]) : top;
    withinLimit(Math.max(left, right) <= maxColumns && Math.max(top, bottom) <= budget.limits.sheetRows, 'worksheet dimensions');
    if (match[3]) {
        budget.rangeCells += (Math.abs(right - left) + 1) * (Math.abs(bottom - top) + 1);
        withinLimit(budget.rangeCells <= budget.limits.rangeCells, 'spreadsheet range size');
    }
}

function inspectXml(name, budget) {
    const sheet = /xl\/worksheets\/sheet(\d+)\.xml/.exec(name);
    if (!/\.(?:xml|rels|vml)$/i.test(name) && !sheet) return null;
    const { limits } = budget;
    if (sheet) withinLimit(++budget.sheetParts <= limits.sheets && Number(sheet[1]) <= 1024, 'worksheet count or numbering');
    const parser = new SaxesParser();
    let depth = 0;
    let sheetRows = 0;
    let definedName;
    parser.on('doctype', () => { throw new ImportFormatError('XLSX parts cannot contain document type declarations.'); });
    parser.on('opentag', ({ name: qualifiedName, attributes }) => {
        withinLimit(++depth <= limits.xmlDepth && ++budget.elements <= limits.elements, 'XML complexity');
        const tag = qualifiedName.split(':').pop();
        if (name === 'xl/workbook.xml') {
            if (tag === 'sheet') withinLimit(++budget.sheets <= limits.sheets && Number(attributes.sheetId) <= 1024, 'worksheet count or numbering');
            if (tag === 'definedName') definedName = '';
        }
        if (!sheet) return;
        if (tag === 'row') {
            withinLimit(++sheetRows <= limits.sheetRows && ++budget.rows <= limits.rows &&
                Number(attributes.r ?? sheetRows) > 0 && Number(attributes.r ?? sheetRows) <= limits.sheetRows,
                'worksheet row count or numbering');
        } else if (tag === 'c') {
            withinLimit(++budget.cells <= limits.cells, 'workbook cell count');
            checkCell(attributes.r, budget, limits.columns);
        } else if (tag === 'col') {
            withinLimit(Number(attributes.max) <= 16384 && Number(attributes.min) >= 1, 'column formatting');
        } else if (tag === 'mergeCell' || tag === 'hyperlink') {
            if (tag === 'mergeCell') withinLimit(++budget.merges <= limits.merges, 'merged range count');
            checkCell(attributes.ref, budget, limits.columns);
        }
    });
    parser.on('text', text => { if (definedName !== undefined) definedName += text; });
    parser.on('cdata', text => { if (definedName !== undefined) definedName += text; });
    parser.on('closetag', tag => {
        depth--;
        if (definedName === undefined || tag.name.split(':').pop() !== 'definedName') return;
        for (const range of definedName.split(',')) checkCell(range.trim(), budget, 16384);
        definedName = undefined;
    });
    return parser;
}

async function readEntry(archive, entry, budget, signal) {
    const parser = inspectXml(entry.fileName, budget);
    const decoder = new StringDecoder('utf8');
    const stream = addAbortSignal(signal, await archive.openReadStreamPromise(entry));
    const chunks = [];
    let bytes = 0;
    for await (const chunk of stream) {
        bytes += chunk.length;
        budget.bytes += chunk.length;
        withinLimit(bytes <= budget.limits.partBytes && budget.bytes <= budget.limits.expandedBytes, 'expanded workbook size');
        if (parser) parser.write(decoder.write(chunk));
        chunks.push(chunk);
    }
    if (parser) parser.write(decoder.end()).close();
    return Buffer.concat(chunks, bytes);
}

// Feed ExcelJS only the parts read and checked by the streaming ZIP parser.
async function readBoundedWorkbook(filePath, bounds = limits) {
    withinLimit((await stat(filePath)).size <= bounds.fileBytes, 'uploaded file size');
    const signal = AbortSignal.timeout(bounds.validationMs);
    const archive = await openPromise(filePath, { autoClose: false, strictFileNames: true });
    try {
        withinLimit(archive.entryCount <= bounds.parts, 'ZIP entry count');
        const budget = {
            limits: bounds, bytes: 0, elements: 0, cells: 0, rows: 0,
            sheets: 0, sheetParts: 0, rangeCells: 0, merges: 0
        };
        const checked = new JSZip();
        const seen = new Set();
        for await (const entry of archive.eachEntry()) {
            signal.throwIfAborted();
            if (entry.fileName.endsWith('/')) continue;
            if (entry.fileName.split('/').some(component => !component || component === '.' || component === '..') ||
                seen.has(entry.fileName)) throw new ImportFormatError('This workbook has invalid ZIP entry names. Save it again as XLSX.');
            seen.add(entry.fileName);
            withinLimit(entry.uncompressedSize <= bounds.partBytes && budget.bytes + entry.uncompressedSize <= bounds.expandedBytes,
                'expanded workbook size');
            checked.file(entry.fileName, await readEntry(archive, entry, budget, signal), { createFolders: false });
        }
        const data = await checked.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
        signal.throwIfAborted();
        return data;
    } catch (error) {
        if (signal.aborted) throw new ImportFormatError('Workbook validation took too long. Split it into smaller files and try again.');
        throw error;
    } finally {
        archive.close();
    }
}

module.exports = { limits, withinLimit, readBoundedWorkbook };
