import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { extractTextFromBuffer, importLocalPaths } from './file-import.js';
import { getLocalDocument } from './local-store.js';
import { buildKnowledgeBlocks } from './structure.js';

// Minimal in-memory OPC/PDF protocol fixtures, with no binary assets or test-time dependencies.
function wordPackage(files) {
    const entries = [];
    const central = [];
    let offset = 0;
    for (const [key, value] of Object.entries(files)) {
        const name = Buffer.from(key);
        const bytes = Buffer.from(value);
        const data = deflateRawSync(bytes);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50);
        local.writeUInt16LE(name.length, 26);
        const item = Buffer.alloc(46);
        item.writeUInt32LE(0x02014b50);
        item.writeUInt16LE(8, 10);
        item.writeUInt32LE(data.length, 20);
        item.writeUInt32LE(bytes.length, 24);
        item.writeUInt16LE(name.length, 28);
        item.writeUInt32LE(offset, 42);
        entries.push(local, name, data);
        central.push(item, name);
        offset += local.length + name.length + data.length;
    }
    const trailer = Buffer.alloc(22);
    trailer.writeUInt32LE(0x06054b50);
    trailer.writeUInt16LE(central.length / 2, 10);
    trailer.writeUInt32LE(offset, 16);
    return Buffer.concat([...entries, ...central, trailer]);
}

function pdfFixture(lastPage = 'BT /F1 12 Tf 60 730 Td (Last page body.) Tj ET') {
    const body = [
        '<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>',
        '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] >>',
        '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>',
        '<< /Type /Page /Parent 2 0 R >>',
        '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 6 0 R >> >> /Contents 10 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        'BT /F1 24 Tf 60 730 Td (Service Guide) Tj /F1 12 Tf 0 -30 Td (First page body.) Tj ET',
        '<< /Type /Outlines /First 9 0 R /Last 9 0 R /Count 1 >>',
        '<< /Title (Service Guide) /Parent 8 0 R /Dest [3 0 R /Fit] >>',
        lastPage,
    ];
    let file = '%PDF-1.4\n';
    const offsets = [0];
    for (const [i, str] of body.entries()) {
        offsets.push(file.length);
        file += `${i + 1} 0 obj\n${str.startsWith('BT') ? `<< /Length ${str.length} >>\nstream\n${str}\nendstream` : str}\nendobj\n`;
    }
    const start = file.length;
    file += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((i) => `${String(i).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
    return Buffer.from(file);
}

test('Markdown and HTML tables preserve column order, empty cells, headers and section context', () => {
    const blocks = buildKnowledgeBlocks('# Manual\n\n### Settings\n\n| Pressure | Speed | Notes |\n| --- | --- | --- |\n| 8 bar | | a\\|b |\n\n<table><tr><th>Voltage</th><th>Current</th></tr><tr><td>24&nbsp;V</td><td>3 A</td></tr></table>\n\n```md\n# Not a section\n```\n\n<!-- page: 3 -->\nMore text');
    const rows = blocks.filter((block) => block.kind === 'table');
    assert.deepEqual(rows[1].cells, ['8 bar', '', 'a|b']);
    assert.deepEqual(rows[1].columnHeaders, ['Pressure', 'Speed', 'Notes']);
    assert.deepEqual(rows[3].cells, ['24 V', '3 A']);
    assert.deepEqual(rows[3].sectionPath, ['Manual', 'Settings']);
    assert.equal(blocks.filter((block) => block.kind === 'heading').length, 2);
    assert.equal(blocks.at(-1).page, 3);
});

test('stable block IDs survive unrelated insertions and distinguish duplicates', () => {
    const baseline = buildKnowledgeBlocks('# A\n\nRepeated text\n\nRepeated text\n\n## B\n\nDifferent content');
    const inserted = buildKnowledgeBlocks('# A\n\nAdditional paragraph\n\nRepeated text\n\nRepeated text\n\n## B\n\nDifferent content');
    assert.deepEqual(baseline.map((block) => block.id), inserted.filter((block) => block.text !== 'Additional paragraph').map((block) => block.id));
    assert.equal(new Set(baseline.map((block) => block.id)).size, baseline.length);
    const text = '😀文字'.repeat(825);
    const split = buildKnowledgeBlocks(text);
    assert.equal(split.map((block) => block.text).join(''), text);
    assert.ok(split.every((block) => block.text.length <= 1000 && !/[\uD800-\uDBFF]$/.test(block.text)));
});

test('opt-in Word parses inherited heading levels, row cells and embedded image OCR placement', async () => {
    const bytes = wordPackage({
        'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr><w:r><w:t>Cutting &amp; Setup</w:t></w:r></w:p>
        <w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Power</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Speed</w:t></w:r></w:p></w:tc></w:tr>
        <w:tr><w:tc><w:p/><w:p><w:r><w:t>3000 W</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>
        <w:p><w:r><w:drawing><a:blip r:embed="rId2"/></w:drawing></w:r></w:p>
        <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Maintenance</w:t></w:r></w:p>
        </w:body></w:document>`,
        'word/styles.xml': '<w:styles><w:style w:type="paragraph" w:styleId="Child"><w:basedOn w:val="Base"/></w:style><w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style></w:styles>',
        'word/_rels/document.xml.rels': '<Relationships><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/laser.png"/></Relationships>',
        'word/media/laser.png': 'nonempty image bytes consumed by fake OCR',
    });
    const legacy = await extractTextFromBuffer(bytes, 'manual.docx');
    assert.deepEqual(await extractTextFromBuffer(bytes, 'manual.docx', { structuredParse: false }), legacy);
    assert.equal(legacy.blocks, undefined);
    const result = await extractTextFromBuffer(bytes, 'manual.docx', { structuredParse: true, recognizeImage: async (_bytes, _mime, imageName) => {
        assert.equal(imageName, 'laser.png');
        return 'Image serial 731';
    } });
    const blocks = result.blocks;
    assert.deepEqual(blocks.map((block) => block.kind), ['heading', 'table', 'table', 'ocr', 'heading']);
    assert.equal(blocks[0].level, 2);
    assert.deepEqual(blocks[2].cells, ['3000 W', '']);
    assert.deepEqual(blocks[2].columnHeaders, ['Power', 'Speed']);
    assert.deepEqual(blocks[3].sectionPath, ['Cutting & Setup']);
    assert.equal(blocks[3].imageName, 'laser.png');
    assert.match(result.text, /Image serial 731/);
});

test('opt-in PDF honors actual outline headings and does not renumber blank pages', async () => {
    const bytes = pdfFixture();
    const legacy = await extractTextFromBuffer(bytes, 'manual.pdf');
    assert.deepEqual(await extractTextFromBuffer(bytes, 'manual.pdf', { structuredParse: false }), legacy);
    assert.equal(legacy.blocks, undefined);
    const enhanced = await extractTextFromBuffer(bytes, 'manual.pdf', { structuredParse: true });
    assert.equal(enhanced.pageCount, 3);
    assert.deepEqual(enhanced.blocks.map(({ page, kind, sectionPath }) => ({ page, kind, sectionPath })), [
        { page: 1, kind: 'heading', sectionPath: ['Service Guide'] },
        { page: 1, kind: 'paragraph', sectionPath: ['Service Guide'] },
        { page: 3, kind: 'paragraph', sectionPath: ['Service Guide'] },
    ]);
});

test('physical PDF page identity also survives OCR-only pages', async () => {
    const found = new Set();
    const result = await extractTextFromBuffer(pdfFixture(), 'manual.pdf', {
        structuredParse: true,
        recognizeImage: async (_bytes, _mime, imageName) => {
            found.add(imageName);
            return imageName === '第2页整页' ? 'Scanned service note' : 'NO_TEXT';
        },
    });
    assert.ok(found.has('第2页整页'));
    const ocr = result.blocks.find((block) => block.kind === 'ocr');
    assert.equal(ocr.page, 2);
    assert.equal(ocr.ocrKind, 'render');
    assert.equal(ocr.imagePath, undefined);
    assert.equal(ocr.text, 'Scanned service note');
    assert.match(result.text, /Scanned service note/);
});

test('aligned PDF rows become table blocks without classifying nearby prose as a table', async () => {
    const render = (text, x, y) => `1 0 0 1 ${x} ${y} Tm (${text}) Tj`;
    const page = `BT /F1 12 Tf ${[
        ['Recommended starting settings.', 60, 730],
        ['Power', 60, 690], ['Feed', 240, 690],
        ['3000 W', 60, 670], ['7 m/min', 240, 670],
        ['6000 W', 60, 650], ['12 m/min', 240, 650],
        ['Adjust speed as needed.', 60, 610],
        ['Test on scrap first.', 60, 594],
    ].map((fields) => render(...fields)).join(' ')} ET`;
    const result = await extractTextFromBuffer(pdfFixture(page), 'manual.pdf', { structuredParse: true });
    const table = result.blocks.filter((block) => block.kind === 'table');
    assert.deepEqual(table.map((row) => row.cells), [['Power', 'Feed'], ['3000 W', '7 m/min'], ['6000 W', '12 m/min']]);
    assert.ok(table.every((row) => row.page === 3 && !row.header));
    assert.ok(result.blocks.some((block) => block.kind === 'paragraph' && block.text.includes('Adjust speed as needed.')));
    assert.match(result.text, /3000 W\t7 m\/min/);
});

test('opt-in MinerU keeps the configured parser and structures its response', async () => {
    const options = { recognizeDocument: async () => '# Operation\n\n| Setting | Value |\n| --- | --- |\n| Air | 8 bar |' };
    const legacy = await extractTextFromBuffer(Buffer.from('remote fixture'), 'manual.pdf', options);
    const enhanced = await extractTextFromBuffer(Buffer.from('remote fixture'), 'manual.pdf', { ...options, structuredParse: true });
    assert.equal(legacy.blocks, undefined);
    assert.equal(enhanced.text, legacy.text);
    assert.equal(enhanced.parser, 'mineru-precision');
    assert.deepEqual(enhanced.blocks.at(-1).cells, ['Air', '8 bar']);
    assert.equal(enhanced.blocks.at(-1).page, undefined);
});

test('structured local imports persist blocks and aliases without importing alias sidecars', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-structured-test-'));
    try {
        const directory = join(root, 'source');
        await mkdir(directory);
        const source = join(directory, 'manual.docx');
        const storePath = join(root, 'kb.json');
        const content = '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Fixture heading</w:t></w:r></w:p><w:p><w:r><w:t>Fixture content</w:t></w:r></w:p></w:body></w:document>';
        const questions = ['What is the fixture?', 'How do I identify this fixture?', 'What does the example use?'];
        await writeFile(source, wordPackage({ 'word/document.xml': content }));
        await writeFile(source + '.qa.json', JSON.stringify(questions));
        const legacy = await importLocalPaths(source, { storePath, deferSearchCache: true });
        const legacyId = legacy.imported[0].documentId;
        const legacyDoc = await getLocalDocument(storePath, legacyId);
        assert.equal(legacyDoc.blocks, undefined);
        assert.equal(legacyDoc.questionAliases, undefined);
        const enhanced = await importLocalPaths(directory, { storePath, structuredParse: true, deferSearchCache: true, title: 'Structured manual' });
        assert.equal(enhanced.total, 1);
        assert.deepEqual(enhanced.failed, []);
        const stored = await getLocalDocument(storePath, enhanced.imported[0].documentId);
        assert.deepEqual(stored.blocks.map((block) => block.kind), ['heading', 'paragraph']);
        assert.deepEqual(stored.questionAliases, questions);
        assert.deepEqual(await getLocalDocument(storePath, legacyId), legacyDoc);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
