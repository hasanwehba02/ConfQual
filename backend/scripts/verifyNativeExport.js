#!/usr/bin/env node
// Checks a conference export without the app or a database:
//   node backend/scripts/verifyNativeExport.js conference-export-2028.tar
const { createHash } = require('node:crypto');
const fs = require('node:fs');

function readTar(buffer) {
    const entries = new Map();
    for (let offset = 0; offset + 512 <= buffer.length && buffer[offset] !== 0;) {
        const text = (start, length) => buffer.toString('ascii', offset + start, offset + start + length).replace(/\0.*$/s, '').trim();
        const size = parseInt(text(124, 12), 8);
        if (!Number.isInteger(size) || offset + 512 + size > buffer.length) throw new Error('The file is cut short or is not a tar archive.');
        if (entries.has(text(0, 100))) throw new Error(`${text(0, 100)} appears twice.`);
        entries.set(text(0, 100), buffer.subarray(offset + 512, offset + 512 + size));
        offset += 512 + Math.ceil(size / 512) * 512;
    }
    return entries;
}

function verifyExport(buffer) {
    const entries = readTar(buffer);
    if (!entries.has('manifest.json')) throw new Error('There is no manifest, so the export is incomplete.');
    const manifest = JSON.parse(entries.get('manifest.json'));
    if (manifest.format !== 'confqual-native-export' || manifest.version !== 1) throw new Error('This verifier reads confqual-native-export version 1.');
    const problems = [];
    const listed = [...manifest.tables, ...manifest.files, ...(manifest.program ? [manifest.program] : [])];
    for (const { path, bytes, sha256 } of listed) {
        const content = entries.get(path);
        if (!content) problems.push(`${path} is missing.`);
        else if (content.length !== bytes || createHash('sha256').update(content).digest('hex') !== sha256) problems.push(`${path} does not match its checksum.`);
    }
    for (const path of entries.keys()) {
        if (path !== 'manifest.json' && !listed.some(entry => entry.path === path)) problems.push(`${path} is not in the manifest.`);
    }
    if (problems.length) return { manifest, problems };
    const rows = new Map(manifest.tables.map(table => [table.name, JSON.parse(entries.get(table.path))]));
    for (const table of manifest.tables) {
        if (rows.get(table.name).length !== table.rows) problems.push(`${table.path} has the wrong number of rows.`);
        for (const { column, table: target, key } of table.references) {
            const known = new Set((rows.get(target) ?? []).map(row => row[key]));
            const broken = rows.get(table.name).filter(row => row[column] !== null && !known.has(row[column])).length;
            if (broken) problems.push(`${table.name}.${column}: ${broken} row(s) point to a missing ${target} row.`);
        }
    }
    const files = new Set(manifest.files.map(file => file.id));
    for (const row of rows.get('native_submission_revision') ?? []) {
        if (row.file_id && !files.has(row.file_id)) problems.push(`The PDF ${row.file_id} is missing.`);
    }
    for (const row of rows.get('native_camera_ready') ?? []) {
        if (!files.has(row.id)) problems.push(`The camera-ready PDF ${row.id} is missing.`);
    }
    return { manifest, problems };
}

if (require.main === module) {
    try {
        if (!process.argv[2]) throw new Error('Usage: verifyNativeExport.js <export.tar>');
        const { manifest, problems } = verifyExport(fs.readFileSync(process.argv[2]));
        if (problems.length) throw new Error(problems.join('\n'));
        console.log(`Valid export: ${manifest.tables.length} tables, ${manifest.files.length} PDFs, ${manifest.omissions.submissions} submissions left out.`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { verifyExport };
