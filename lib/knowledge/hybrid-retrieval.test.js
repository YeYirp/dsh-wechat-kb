import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createEmbeddingClient, normalizeVector } from './embedding-client.js';
import { waitForHybridBackfill } from './hybrid-retrieval.js';
import { addLocalDocument, isKnowledgeHit, replaceLocalDocumentContent, searchLocalKnowledge } from './local-store.js';

async function fixture(run, response = undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'kb-hybrid-'));
    const received = [];
    const server = createServer(async (request, reply) => {
        let raw = '';
        for await (const data of request) raw += data.toString();
        const body = JSON.parse(raw);
        received.push({ path: request.url, body, headers: request.headers });
        const vectors = (body.input ?? [body.prompt]).map((input) => !input.includes('\n') || input.includes('blue lever') ? [1, 0] : [0.1, 1]);
        if (response) return response(request, reply, body, vectors);
        if (request.url === '/api/embed') return reply.end(JSON.stringify({ embeddings: vectors }));
        if (request.url === '/api/embeddings') return reply.end(JSON.stringify({ embedding: vectors[0] }));
        reply.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })).reverse() }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://localhost:${server.address().port}`;
    const path = join(dir, 'knowledge.json');
    let fixtureActive = true;
    const enhanced = { enabled: true, embeddingBaseUrl: `${base}/v1`, embeddingModel: 'fixture-multilingual', isActive: () => fixtureActive };
    try { await run({ dir, path, enhanced, received, base }); }
    finally {
        fixtureActive = false;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await waitForHybridBackfill(path);
        await rm(dir, { recursive: true, force: true });
    }
}

function hasStoredDoc(received, text) {
    return received.some(({ body }) => (body.input ?? [body.prompt]).some((input) => input.includes('\n') && input.includes(text)));
}

async function until(condition) {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) await sleep(15);
    assert.ok(condition());
}

test('default stays legacy; OpenAI-compatible vectors reverse lexical ordering, persist, and only changed blocks re-embed', async () => fixture(async ({ path, enhanced, received, dir }) => {
    const first = await addLocalDocument(path, 'Reset hydraulic pump', 'To reset the hydraulic pump, press the reset button on the hydraulic pump. Reset the hydraulic pump again if needed.');
    await addLocalDocument(path, 'Maintenance instructions', 'To reset the hydraulic pump, pull the blue lever.');
    const question = 'How to reset the hydraulic pump?';
    assert.equal((await searchLocalKnowledge(path, question, 2, { enhanced: { ...enhanced, enabled: false } }))[0].documentTitle, 'Reset hydraulic pump');
    assert.equal(received.length, 0);
    assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.hybrid')));
    const lexical = await searchLocalKnowledge(path, question, 2, { enhanced: { ...enhanced, embeddingModel: '' } });
    assert.equal(lexical[0].documentTitle, 'Reset hydraulic pump');
    const hybrid = await searchLocalKnowledge(path, question, 2, { enhanced });
    assert.equal(hybrid[0].documentTitle, 'Maintenance instructions');
    assert.ok(hybrid.every(isKnowledgeHit));
    assert.ok(hasStoredDoc(received, 'blue lever'));
    const vectorFiles = (await readdir(`${path}.hybrid/vectors`, { recursive: true })).filter((name) => name.endsWith('.json'));
    assert.ok(vectorFiles.length >= 2);
    for (const file of vectorFiles) assert.ok(!(await readFile(join(`${path}.hybrid/vectors`, file), 'utf8')).includes(enhanced.embeddingModel));
    received.length = 0;
    await searchLocalKnowledge(path, question, 2, { enhanced });
    assert.equal(received.length, 1, 'cached document vectors are not sent again');
    assert.deepEqual(received[0].body.input, [question]);
    await replaceLocalDocumentContent(path, first.id, 'To reset the hydraulic pump, hold the green handle for two minutes.');
    received.length = 0;
    await searchLocalKnowledge(path, question, 2, { enhanced });
    assert.ok(hasStoredDoc(received, 'green handle'));
    assert.ok(!hasStoredDoc(received, 'blue lever'));
}));

test('incoming dimensions, material, model, source-only shells, and unrelated images cannot leak into enhanced evidence', async () => fixture(async ({ path, enhanced, received }) => {
    const local = { enhanced: { ...enhanced, embeddingModel: '' } };
    await addLocalDocument(path, 'AX900 激光切割气压', '# 切割参数\n\n| 材料 | 厚度 | 气压 |\n| --- | --- | --- |\n| 碳钢 | 6 mm | 4 bar |\n| 不锈钢 | 8 mm | 10 bar |\n| 不锈钢 | 6 mm | 8 bar |', '规格表');
    await addLocalDocument(path, 'AX800 不锈钢激光切割气压', 'AX800 不锈钢 6 mm 的切割气压为 2 bar。');
    await addLocalDocument(path, 'AX900 不锈钢激光切割气压', '# AX900 不锈钢激光切割气压\n\nhttps://example.org/demo.mp4');
    const result = await searchLocalKnowledge(path, 'AX900不锈钢6mm切割气压是多少？', 5, local);
    assert.equal(result.length, 1);
    assert.match(result[0].snippet, /\| 材料 \| 厚度 \| 气压 \|/);
    assert.match(result[0].snippet, /\| 不锈钢 \| 6 mm \| 8 bar \|/);
    assert.deepEqual(result[0].videoUrls, []);
    assert.deepEqual(result[0].sectionPath, ['切割参数']);
    assert.deepEqual(await searchLocalKnowledge(path, 'AX900 不锈钢 12mm 切割气压是多少？', 5, local), []);
    assert.equal(received.length, 0);
    await addLocalDocument(path, 'Photo pump reset', 'Photo pump reset troubleshooting.', 'images', [{ path: 'matching.png', mediaType: 'image/png', page: 3 }, { path: 'unrelated.png', mediaType: 'image/png', page: 3 }], { blocks: [{ kind: 'ocr', text: 'To reset the photo pump, hold down the silver lever.', sectionPath: ['Troubleshooting'], imagePath: 'matching.png', page: 3 }] });
    const [image] = await searchLocalKnowledge(path, 'How to reset the photo pump?', 2, local);
    assert.deepEqual(image.images.map((item) => item.path), ['matching.png']);
    assert.equal(image.relatedImageCount, 1);
    assert.equal(image.page, 3);
}));

test('true local mode rejects redirects, external endpoints by default, and gracefully falls back after endpoint timeout', async () => fixture(async ({ path, enhanced, received }) => {
    assert.equal(createEmbeddingClient({ ...enhanced, embeddingBaseUrl: 'https://example.org/v1' }), null);
    assert.equal(createEmbeddingClient({ ...enhanced, embeddingBaseUrl: 'http://example.org/v1', embeddingAllowRemote: true }), null);
    assert.ok(createEmbeddingClient({ ...enhanced, embeddingBaseUrl: 'https://example.org/v1', embeddingAllowRemote: true }));
    assert.equal(normalizeVector([0, 0]), null);
    assert.equal(normalizeVector([Infinity, 1]), null);
    await addLocalDocument(path, 'Factory reset', 'To reset the factory pump, press the green button.');
    const question = 'How to reset the factory pump?';
    const options = { enhanced: { ...enhanced, embeddingTimeoutMs: 100 } };
    const fallback = await searchLocalKnowledge(path, question, 1, options);
    assert.match(fallback[0].snippet, /green button/);
    assert.equal(received.length, 1);
    options.enhanced.embeddingBaseUrl = options.enhanced.embeddingBaseUrl.replace('/v1', '/redirect');
    const redirected = await searchLocalKnowledge(path, question, 1, options);
    assert.deepEqual(redirected, fallback);
    assert.deepEqual(received.map((entry) => entry.path), ['/v1/embeddings', '/redirect/embeddings']);
}, (request, reply) => {
    if (request.url === '/redirect/embeddings') { reply.statusCode = 302; reply.setHeader('location', '/do-not-follow'); reply.end(); }
}));

test('native Ollama formats, bounded background corpus backfill, and consent recheck', async () => fixture(async ({ path, enhanced, received, base }) => {
    for (const endpoint of ['api/embed', 'api/embeddings']) {
        const client = createEmbeddingClient({ ...enhanced, embeddingBaseUrl: `${base}/${endpoint}` });
        assert.deepEqual(await client.embed(['basic query']), [[1, 0]]);
    }
    await addLocalDocument(path, 'Pump reset', 'To reset the pump, press the blue lever.');
    await addLocalDocument(path, 'Educational grant policy', 'To qualify for a student grant, file the application in the summer.');
    let active = true;
    const options = { enhanced: { ...enhanced, isActive: () => active && enhanced.isActive() } };
    await searchLocalKnowledge(path, 'How to reset the pump?', 2, options);
    await until(() => hasStoredDoc(received, 'student grant'));
    active = false;
    await sleep(40);
    received.length = 0;
    const hit = await searchLocalKnowledge(path, 'How to reset the pump?', 2, options);
    assert.equal(received.length, 0);
    assert.match(hit[0].snippet, /blue lever/);
}));

test('exact curated aliases retrieve an underlying passage, never the alias or video shell as evidence', async () => fixture(async ({ path, enhanced }) => {
    const options = { enhanced: { ...enhanced, embeddingModel: '' } };
    await addLocalDocument(path, 'Emergency shutdown bulletin', 'Press the black emergency switch.', 'operations', [], { questionAliases: ['What should I do now?'] });
    await addLocalDocument(path, 'Emergency shutdown video', 'https://example.org/emergency.mp4', 'video', [], { questionAliases: ['What should I do now?'] });
    const hit = await searchLocalKnowledge(path, 'What should I do now?', 5, options);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].snippet, 'Press the black emergency switch.');
    assert.ok(isKnowledgeHit(hit[0]));
}));
