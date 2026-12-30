import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL(`../public/js/${name}`, import.meta.url), 'utf8').replaceAll('export function ', 'function ');

test('the program CSV neutralises formulas and keeps sessions without papers', () => {
    const context = { window: {} };
    vm.runInNewContext(`${read('csvExport.js')}\n${read('programView.js')}\nglobalThis.programCsv = programCsv;`, context);
    const times = { starts_local: '2028-05-10T09:00', ends_local: '2028-05-10T09:20', starts_at: '2028-05-10T07:00:00.000Z', ends_at: '2028-05-10T07:20:00.000Z' };
    const lines = context.programCsv({ time_zone: 'Europe/Berlin', sessions: [
        { ...times, title: '=HYPERLINK("x")', room: '@Hall', session_chair: '', papers: [{ ...times, title: '+Paper', authors: ['-Ada', 'Cora'], presenter: 'Cora' }] },
        { ...times, title: 'Break', room: 'Foyer', session_chair: '', papers: [] }
    ] }).split('\r\n');
    assert.equal(lines.length, 4);
    assert.ok(lines[1].startsWith(`"'=HYPERLINK(""x"")","'@Hall","",`), lines[1]);
    assert.ok(lines[1].includes(`"'+Paper","'-Ada; Cora","Cora"`), lines[1]);
    assert.ok(lines[2].startsWith('"Break","Foyer"'), lines[2]);
});
