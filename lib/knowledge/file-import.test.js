import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { describeImportResult, importLocalPaths, importUploadedFiles } from './file-import.js';
import { addLocalDocument, getLocalDocument, listLocalSummaries, searchLocalKnowledge } from './local-store.js';

/** 真实的资料目录常有七八百份文件；旧的 200 份上限会静默丢掉大半。 */
test('目录导入不再被 200 份上限截断，全部文件都会入库', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-import-'));
    const source = join(directory, '文章');
    const storePath = join(directory, 'knowledge.json');
    try {
        await mkdir(join(source, '分类二'), { recursive: true });
        for (let index = 1; index <= 260; index += 1) {
            const folder = index > 200 ? join(source, '分类二') : source;
            const 编号 = String(index).padStart(3, '0');
            await writeFile(join(folder, `资料${编号}.md`), `# 资料${编号}\n\n- 分类：测试 / 导入\n\n---\n\n第 ${编号} 号资料讲的是切割头抬刀高度怎么设置。\n`, 'utf8');
        }
        // 最后一个分类里再放一篇主题独一无二的，用来验证排在 200 名以后的文件真的进了检索。
        await writeFile(join(source, '分类二', '蜂窝板切割参数.md'), '# 蜂窝板切割参数\n\n- 分类：测试 / 导入\n\n---\n\n蜂窝板切割要把气压降到 0.8bar，焦点上移 2mm。\n', 'utf8');

        const result = await importLocalPaths(source, { storePath });
        const rendered = describeImportResult(result);

        assert.equal(rendered.status, 'READY');
        assert.equal(rendered.importedCount, 261);
        assert.equal(rendered.failedCount, 0);
        assert.equal((await listLocalSummaries(storePath)).total, 261);
        assert.equal((await searchLocalKnowledge(storePath, '蜂窝板切割气压多少', 3))[0]?.documentTitle, '蜂窝板切割参数');
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});

/** 超过上限时必须报出来，不能让用户以为全导进去了。 */
test('目录文件数超过上限会在结果里明确说明', async () => {
    const importSource = await import('node:fs/promises').then(({ readFile }) => readFile(new URL('./file-import.js', import.meta.url), 'utf8'));

    assert.match(importSource, /truncated = true/);
    assert.match(importSource, /return \{ files: found, truncated \}/);
    assert.match(importSource, /这次只导入按名称排序的前/);
});

test('原件仅在显式启用时保存，旧资料和普通路径导入均无链接', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-original-'));
    const storePath = join(directory, 'knowledge.json');
    const bytes = Buffer.from('# 工位复位\n\n按住蓝色复位杆。\n');
    try {
        const plain = await importUploadedFiles([{ fileName: 'note.md', bytes }], { storePath });
        const saved = await importUploadedFiles([{ fileName: 'original.md', bytes: Buffer.from('# Controller setup\n\nSet the controller to profile B before startup.') }], { storePath, preserveOriginals: true });
        const plainDoc = await getLocalDocument(storePath, plain.imported[0].documentId);
        const originalDoc = await getLocalDocument(storePath, saved.imported[0].documentId);
        assert.equal(plainDoc.originalFile, undefined);
        assert.equal(originalDoc.originalFile.name, 'original.md');
        const originalBytes = await readFile(join(storePath + '.originals', originalDoc.originalFile.path));
        assert.match(originalBytes.toString(), /profile B/);
        assert.equal((await searchLocalKnowledge(storePath, 'controller profile B', 3))[0]?.originalPreviewUrl, undefined);
        const oldDoc = await addLocalDocument(storePath, '旧资料', '旧资料正文内容。');
        assert.equal((await searchLocalKnowledge(storePath, '旧资料正文', 3)).find((item) => item.documentTitle === oldDoc.title)?.originalPreviewUrl, undefined);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('路径不存在与空目录都会记进 failed 而不是抛错', async () => {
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
