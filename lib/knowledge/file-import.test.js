import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyFile, describeImportResult, extractTextFromBuffer, importLocalPaths, importUploadedFiles, supportedExtensions } from './file-import.js';
import { getLocalDocument, listLocalSummaries, searchLocalKnowledge } from './local-store.js';

test('目录导入不被 200 份上限截断，排在后面的文件也能检索到', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-import-'));
    const source = join(directory, '文章');
    const storePath = join(directory, 'knowledge.json');
    try {
        await mkdir(join(source, '分类二'), { recursive: true });
        for (let index = 1; index <= 210; index += 1) {
            const folder = index > 200 ? join(source, '分类二') : source;
            const 编号 = String(index).padStart(3, '0');
            await writeFile(join(folder, `资料${编号}.md`), `# 资料${编号}\n\n第 ${编号} 号资料讲的是切割头抬刀高度怎么设置。\n`, 'utf8');
        }
        await writeFile(join(source, '分类二', '蜂窝板切割参数.md'), '# 蜂窝板切割参数\n\n蜂窝板切割要把气压降到 0.8bar，焦点上移 2mm。\n', 'utf8');

        const result = await importLocalPaths(source, { storePath });
        const rendered = describeImportResult(result);

        assert.equal(rendered.status, 'READY');
        assert.equal(rendered.importedCount, 211);
        assert.equal(rendered.failedCount, 0);
        assert.equal((await listLocalSummaries(storePath)).total, 211);
        assert.equal((await searchLocalKnowledge(storePath, '蜂窝板切割气压多少', 3))[0]?.documentTitle, '蜂窝板切割参数');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('路径不存在与空目录都记进 failed，不抛错', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-import-'));
    const empty = join(directory, '空目录');
    const storePath = join(directory, 'knowledge.json');
    try {
        await mkdir(empty, { recursive: true });
        const result = await importLocalPaths([empty, join(directory, '不存在.md')].join('\n'), { storePath });
        const rendered = describeImportResult(result);
        assert.equal(rendered.status, 'FAILED');
        assert.equal(rendered.importedCount, 0);
        assert.equal(rendered.failedCount, 2);
        assert.deepEqual(rendered.failed.map((item) => item.reason).sort(), ['目录中没有可导入的文件', '路径不存在']);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('超过 3 份时不回摘要，省 token', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-import-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const uploads = [1, 2, 3, 4].map((index) => ({ fileName: `资料${index}.md`, bytes: Buffer.from(`第 ${index} 份资料的正文内容，长度足够。`) }));
        const result = await importUploadedFiles(uploads, { storePath });
        assert.equal(result.imported.length, 4);
        assert.equal(result.imported.every((item) => item.summary === undefined), true);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('原件只在显式开启时保存', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-original-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const plain = await importUploadedFiles([{ fileName: 'note.md', bytes: Buffer.from('# 工位复位\n\n按住蓝色复位杆。\n') }], { storePath });
        const saved = await importUploadedFiles([{ fileName: 'original.md', bytes: Buffer.from('# Controller setup\n\nSet the controller to profile B before startup.') }], { storePath, preserveOriginals: true });
        const plainDoc = await getLocalDocument(storePath, plain.imported[0].documentId);
        const originalDoc = await getLocalDocument(storePath, saved.imported[0].documentId);
        assert.equal(plainDoc.originalFile, undefined);
        assert.equal(originalDoc.originalFile.name, 'original.md');
        const originalBytes = await readFile(join(storePath + '.originals', originalDoc.originalFile.path));
        assert.match(originalBytes.toString(), /profile B/);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('图片 OCR 的结果原样入库，不再做无字图判定', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');
    const 带标记 = await extractTextFromBuffer(png, 'a.png', { recognizeImage: async () => 'NO_TEXT' });
    assert.equal(带标记.text, 'NO_TEXT');
    assert.equal(带标记.ocr, true);

    const 有字 = await extractTextFromBuffer(png, 'b.png', { recognizeImage: async () => '铭牌型号 BCS100' });
    assert.equal(有字.text, '铭牌型号 BCS100');
    assert.equal(有字.ocr, true);

    const 失败 = await extractTextFromBuffer(png, 'c.png', { recognizeImage: async () => { throw new Error('OCR 挂了'); } });
    assert.match(失败.text, /图片资料：c\.png（OCR 未识别出文字，原图已保留）/);
    assert.equal(失败.imageOnly, true);
});

test('文件类型判定：音频已不再支持，旧版 Office 明确提示', () => {
    assert.equal(classifyFile('a.mp3').kind, 'unsupported');
    assert.equal(classifyFile('a.wav').kind, 'unsupported');
    assert.equal(classifyFile('a.doc').kind, 'legacy');
    assert.equal(classifyFile('a.docx').kind, 'word');
    assert.equal(classifyFile('a.xlsx').kind, 'excel');
    assert.equal(classifyFile('a.pptx').kind, 'slides');
    assert.equal(classifyFile('a.pdf').kind, 'pdf');
    assert.equal(classifyFile('a.png').kind, 'image');
    assert.equal(classifyFile('a.md').kind, 'text');
    const 扩展名 = supportedExtensions();
    assert.equal(扩展名.includes('.mp3'), false);
    assert.ok(扩展名.includes('.pdf'));
    assert.ok(扩展名.includes('.png'));
});

test('不支持的格式和空正文给出明确报错', async () => {
    await assert.rejects(() => extractTextFromBuffer(Buffer.from('x'), 'a.mp3', {}), /不支持的文件类型/);
    await assert.rejects(() => extractTextFromBuffer(Buffer.from('x'), 'a.doc', {}), /暂不支持旧版/);
    await assert.rejects(() => extractTextFromBuffer(Buffer.from('   '), 'a.txt', {}), /没有可提取的文字内容/);
});
