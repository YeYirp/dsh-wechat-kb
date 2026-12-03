import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importUploadedFiles } from './file-import.js';
import { addLocalDocument, replaceLocalDocumentContent, searchLocalKnowledge, updateLocalDocumentMetadata } from './local-store.js';
import { startLocalVectorIndex } from './local-vector-index.js';
import { createLocalEmbedding } from './local-embedding.js';

test('committed JSON triggers local E5 indexing without search; disabling preserves bytes and re-enabling fills gaps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-save-vectors-'));
    const path = join(dir, 'knowledge.json');
    const calls = [];
    const backend = {
        modelId: 'test-local-e5',
        async embed(inputs) {
            for (const input of inputs) {
                if (!input.startsWith('passage: ')) continue;
                const files = await readdir(`${path}.documents`);
                const documents = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => JSON.parse(await readFile(join(`${path}.documents`, file), 'utf8'))));
                assert.ok(documents.some(({ content }) => input.endsWith(content.trim())), 'passage must already be on disk');
            }
            calls.push(...inputs);
            return inputs.map(() => [4, 1]);
        },
    };
    const vectors = async () => Object.fromEntries(await Promise.all((await readdir(`${path}.hybrid/vectors`, { recursive: true })).filter((name) => name.endsWith('.json')).map(async (name) => [name, await readFile(join(`${path}.hybrid/vectors`, name), 'utf8')])));
    let index = startLocalVectorIndex(path, backend);
    try {
        const doc = await addLocalDocument(path, 'Pump reset', 'Press the blue lever to reset the hydraulic pump.');
        await index.waitForIdle();
        assert.deepEqual(calls, ['passage: Pump reset\nPress the blue lever to reset the hydraulic pump.']);
        const before = await vectors();
        assert.equal(Object.keys(before).length, 1);
        index.stop();
        const upload = await importUploadedFiles([{ fileName: 'workshop.txt', bytes: Buffer.from('Turn the yellow knob to reset the workshop pump.') }], { storePath: path });
        assert.equal(upload.imported.length, 1);
        await searchLocalKnowledge(path, 'How to reset the workshop pump?', 3, { enhanced: { enabled: true, localEmbeddingEnabled: false, localEmbedding: backend } });
        assert.equal(calls.length, 1);
        assert.deepEqual(await vectors(), before);
        index = startLocalVectorIndex(path, backend);
        await index.waitForIdle();
        assert.equal(calls.length, 2);
        assert.match(calls[1], /^passage: .*\nTurn the yellow knob/);
        await updateLocalDocumentMetadata(path, doc.id, { summary: 'Separate summary.' });
        await index.waitForIdle();
        assert.equal(calls.length, 2);
        await replaceLocalDocumentContent(path, doc.id, 'Hold the green switch to reset the hydraulic pump.');
        await index.waitForIdle();
        assert.equal(calls.length, 3);
        assert.match(calls[2], /^passage: .*\nHold the green switch/);
        assert.equal(Object.keys(await vectors()).length, 3);
    } finally {
        index.stop();
        await index.waitForIdle();
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});

const realCache = process.env.DSH_E5_TEST_CACHE;
test('real multilingual E5 persists a 384-dimensional vector after saving and without searching', { skip: !realCache, timeout: 45_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-real-save-vectors-'));
    const path = join(dir, 'knowledge.json');
    const backend = createLocalEmbedding({ cacheDir: realCache });
    const index = startLocalVectorIndex(path, backend, { retryMs: 40 });
    // The queue intentionally does not keep the plugin process alive when no requests are pending.
    const hold = setInterval(() => {}, 1000);
    try {
        await addLocalDocument(path, '路由器复位', '请打开路由器管理页面，然后重置无线网络密码。');
        const timer = AbortSignal.timeout(30_000);
        await Promise.race([index.waitForIdle(), new Promise((_, reject) => timer.addEventListener('abort', () => reject(new Error(JSON.stringify(backend.getStatus()))), { once: true }))]);
        const vectorDir = `${path}.hybrid/vectors`;
        const [file] = (await readdir(vectorDir, { recursive: true })).filter((name) => name.endsWith('.json'));
        const raw = await readFile(join(vectorDir, file), 'utf8');
        const { vector } = JSON.parse(raw);
        assert.equal(vector.length, 384);
        assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-6);
        index.stop();
        backend.dispose();
        assert.equal(await readFile(join(vectorDir, file), 'utf8'), raw);
    } finally {
        clearInterval(hold);
        index.stop();
        backend.dispose();
        await index.waitForIdle();
        await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
