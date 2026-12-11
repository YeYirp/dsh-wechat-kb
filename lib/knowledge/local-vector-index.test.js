import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importUploadedFiles } from './file-import.js';
import { addLocalDocument, replaceLocalDocumentContent, searchLocalKnowledge, updateLocalDocumentMetadata } from './local-store.js';
import { startLocalVectorIndex } from './local-vector-index.js';

function backend(path, calls) {
    return {
        modelId: 'test-local-e5',
        async embed(inputs) {
            for (const input of inputs) {
                if (!input.startsWith('passage: ')) continue;
                const files = await readdir(`${path}.documents`);
                const documents = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => JSON.parse(await readFile(join(`${path}.documents`, file), 'utf8'))));
                assert.ok(documents.some(({ content }) => input.endsWith(content.trim())), '送去做向量的正文必须已经落盘');
            }
            calls.push(...inputs);
            return inputs.map(() => [4, 1]);
        },
    };
}

const 向量文件 = async (path) => Object.fromEntries(await Promise.all(
    (await readdir(`${path}.hybrid/vectors`, { recursive: true }))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => [name, await readFile(join(`${path}.hybrid/vectors`, name), 'utf8')]),
));

test('资料一落盘就补本地向量，不用等有人提问', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-save-vectors-'));
    const path = join(dir, 'knowledge.json');
    const calls = [];
    let index = startLocalVectorIndex(path, backend(path, calls));
    try {
        const doc = await addLocalDocument(path, 'Pump reset', 'Press the blue lever to reset the hydraulic pump.');
        await index.waitForIdle();
        assert.deepEqual(calls, ['passage: Pump reset\nPress the blue lever to reset the hydraulic pump.']);
        assert.equal(Object.keys(await 向量文件(path)).length, 1);

        // 只改摘要不重新生成向量。
        await updateLocalDocumentMetadata(path, doc.id, { summary: '单独改的摘要。' });
        await index.waitForIdle();
        assert.equal(calls.length, 1);

        // 换正文才重新生成。
        await replaceLocalDocumentContent(path, doc.id, 'Hold the green switch to reset the hydraulic pump.');
        await index.waitForIdle();
        assert.equal(calls.length, 2);
        assert.match(calls[1], /^passage: .*\nHold the green switch/);
        assert.equal(Object.keys(await 向量文件(path)).length, 2);
    }
    finally {
        index.stop();
        await index.waitForIdle();
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});

test('索引停掉期间新导入的资料不生成向量，重启后补齐', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-save-vectors-'));
    const path = join(dir, 'knowledge.json');
    const calls = [];
    let index = startLocalVectorIndex(path, backend(path, calls));
    try {
        await addLocalDocument(path, 'Pump reset', 'Press the blue lever to reset the hydraulic pump.');
        await index.waitForIdle();
        const before = await 向量文件(path);
        index.stop();

        const upload = await importUploadedFiles([{ fileName: 'workshop.txt', bytes: Buffer.from('Turn the yellow knob to reset the workshop pump.') }], { storePath: path });
        assert.equal(upload.imported.length, 1);
        await searchLocalKnowledge(path, 'How to reset the workshop pump?', 3, { enhanced: { enabled: true, localEmbeddingEnabled: false, localEmbedding: backend(path, calls) } });
        assert.equal(calls.length, 1);
        assert.deepEqual(await 向量文件(path), before);

        index = startLocalVectorIndex(path, backend(path, calls));
        await index.waitForIdle();
        assert.equal(calls.length, 2);
        assert.match(calls[1], /^passage: .*\nTurn the yellow knob/);
    }
    finally {
        index.stop();
        await index.waitForIdle();
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
