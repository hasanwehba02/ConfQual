import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import pdf from '../utils/pdfAuthor.js';

const named = text => pdf.pdfNamesAuthor(Buffer.from(text, 'latin1'));
const packed = text => Buffer.concat([Buffer.from('1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>\nstream\r\n'), deflateSync(Buffer.from(text, 'latin1')), Buffer.from('\nendstream')]);

test('file properties that name an author are found, blank and neutral ones are not', () => {
    for (const text of ['/Author (Ada Reviewer)', '/Author(\\(A\\) B)', '/Author <FEFF0041006400610020004C>', '/Author (\xfe\xff\0A\0d\0a)',
        '<dc:creator><rdf:Seq><rdf:li>Ada Reviewer</rdf:li></rdf:Seq></dc:creator>']) assert.equal(named(text), true, text);
    for (const text of ['', '/Author ()', '/Author ( )', '/Author (Anonymous)', '/Author <FEFF>', '/Authors (x)', '/Title (Ada)',
        '<dc:creator><rdf:Seq><rdf:li></rdf:li></rdf:Seq></dc:creator>']) assert.equal(named(text), false, text);
});

test('compressed properties are read, and a huge or broken stream is not a problem', () => {
    assert.equal(pdf.pdfNamesAuthor(packed('<< /Author (Ada Reviewer) >>')), true);
    assert.equal(pdf.pdfNamesAuthor(packed('<< /Producer (Tool) >>')), false);
    assert.equal(pdf.pdfNamesAuthor(packed('x'.repeat(50 * 1024 * 1024))), false);
    assert.equal(named('/Type /ObjStm >>\nstream\nnot compressed'), false);
});

test('a hostile file is given up on quickly', () => {
    const size = 10 * 1024 * 1024;
    for (const piece of ['<dc:creator>', '/Author(', '/Author (a', '/Type /ObjStm ', `/Type /ObjStm\nstream\n${packed('').toString('latin1')}`]) {
        const started = performance.now();
        named(piece.repeat(Math.ceil(size / piece.length)));
        assert.ok(performance.now() - started < 500, piece.slice(0, 20));
    }
});
