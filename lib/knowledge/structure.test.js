import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { extractTextFromBuffer } from './file-import.js';
import { buildKnowledgeBlocks, normalizeBlockText } from './structure.js';

/** 最小 OPC 包：只放测试要用的条目，不带任何二进制素材。 */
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

const wordBytes = wordPackage({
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

test('Markdown 与 HTML 表格保留列顺序、空单元格、表头和章节上下文', () => {
    const blocks = buildKnowledgeBlocks('# Manual\n\n### Settings\n\n| Pressure | Speed | Notes |\n| --- | --- | --- |\n| 8 bar | | a\\|b |\n\n<table><tr><th>Voltage</th><th>Current</th></tr><tr><td>24&nbsp;V</td><td>3 A</td></tr></table>\n\n```md\n# Not a section\n```\n\n<!-- page: 3 -->\nMore text');
    const rows = blocks.filter((block) => block.kind === 'table');
    assert.deepEqual(rows[1].cells, ['8 bar', '', 'a|b']);
    assert.deepEqual(rows[1].columnHeaders, ['Pressure', 'Speed', 'Notes']);
    assert.deepEqual(rows[3].cells, ['24 V', '3 A']);
    assert.deepEqual(rows[3].sectionPath, ['Manual', 'Settings']);
    assert.equal(blocks.filter((block) => block.kind === 'heading').length, 2);
    assert.equal(blocks.at(-1).page, 3);
});

test('块 ID 在无关插入后保持稳定，重复块可区分，超长文本切分不破坏代理对', () => {
    const baseline = buildKnowledgeBlocks('# A\n\nRepeated text\n\nRepeated text\n\n## B\n\nDifferent content');
    const inserted = buildKnowledgeBlocks('# A\n\nAdditional paragraph\n\nRepeated text\n\nRepeated text\n\n## B\n\nDifferent content');
    assert.deepEqual(baseline.map((block) => block.id), inserted.filter((block) => block.text !== 'Additional paragraph').map((block) => block.id));
    assert.equal(new Set(baseline.map((block) => block.id)).size, baseline.length);
    const text = '😀文字'.repeat(825);
    const split = buildKnowledgeBlocks(text);
    assert.equal(split.map((block) => block.text).join(''), text);
    assert.ok(split.every((block) => block.text.length <= 1000 && !/[\uD800-\uDBFF]$/.test(block.text)));
});

test('块文本归一化是纯函数', () => {
    assert.equal(normalizeBlockText('  a\r\nb  '), 'a\nb');
    assert.equal(normalizeBlockText(''), '');
});

test('Word 结构化解析：继承标题层级、表格单元格和内嵌图 OCR 位置', async () => {
    const legacy = await extractTextFromBuffer(wordBytes, 'manual.docx');
    assert.deepEqual(await extractTextFromBuffer(wordBytes, 'manual.docx', { structuredParse: false }), legacy);
    assert.equal(legacy.blocks, undefined);
    const result = await extractTextFromBuffer(wordBytes, 'manual.docx', {
        structuredParse: true,
        recognizeImage: async (_bytes, _mime, imageName) => {
            assert.equal(imageName, 'laser.png');
            return 'Image serial 731';
        },
    });
    const blocks = result.blocks;
    assert.deepEqual(blocks.map((block) => block.kind), ['heading', 'table', 'table', 'ocr', 'heading']);
    assert.equal(blocks[0].level, 2);
    assert.deepEqual(blocks[2].cells, ['3000 W', '']);
    assert.deepEqual(blocks[2].columnHeaders, ['Power', 'Speed']);
    assert.deepEqual(blocks[3].sectionPath, ['Cutting & Setup']);
    assert.equal(blocks[3].imageName, 'laser.png');
    assert.match(result.text, /Image serial 731/);
});

test('内嵌图 OCR 的结果原样进块，不再做无字图判定', async () => {
    const result = await extractTextFromBuffer(wordBytes, 'manual.docx', {
        structuredParse: true,
        recognizeImage: async () => 'NO_TEXT',
    });
    const ocr = result.blocks.find((block) => block.kind === 'ocr');
    assert.equal(ocr.text, 'NO_TEXT');
    assert.match(result.text, /NO_TEXT/);
});
