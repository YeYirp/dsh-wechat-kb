import assert from 'node:assert/strict';
import test from 'node:test';
import { isTrustedLocalRequest, registerSettingsBridge } from './settings-bridge.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWLEDGE_SETTINGS_NAMESPACE, MINERU_API_KEY_REF } from './settings.js';

function settingsHarness({ revision = 7, ref = MINERU_API_KEY_REF, rejectSecret = false, localStorePath = 'test-store.json' } = {}) {
    let handler;
    let knowledgeHandler;
    const writes = [];
    const secrets = new Map();
    const settings = {
        writable: true,
        describe(options) {
            assert.deepEqual(options, { redactSecrets: true });
            return [{ ns: KNOWLEDGE_SETTINGS_NAMESPACE, value: { mineruApiKeyEnv: ref, ocrApiKeyEnv: 'OCR_TEST_REF', asrApiKeyEnv: 'ASR_TEST_REF' }, revision }];
        },
        async update(ns, patch, expectedRevision) { writes.push({ ns, patch, expectedRevision }); },
    };
    const ctx = {
        settings,
        get(name) {
            assert.equal(name, 'credentials');
            return { async set(key, value) {
                if (rejectSecret) throw new Error(value);
                secrets.set(key, value);
            } };
        },
        inject(_deps, callback) { callback(ctx); },
        effect(callback) { callback(); },
        webServer: { register(route) {
            if (route.kind === 'exact') handler = route.handler;
            if (route.kind === 'prefix') knowledgeHandler = route.handler;
            return () => {};
        } },
    };
    registerSettingsBridge(ctx, () => ({ localStorePath, enabled: true }));
    return { writes, secrets, async invokeKnowledge(fileName, chunks) {
        const req = { method: 'POST', url: '/api/project-knowledge-review/knowledge/import', headers: { 'x-dsh-knowledge-file-name': encodeURIComponent(fileName), 'content-type': 'application/pdf' }, socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield Buffer.alloc(chunk); } };
        const res = { setHeader() {}, end(value) { this.body = value; } };
        await knowledgeHandler(req, res);
        return { status: res.statusCode, payload: JSON.parse(res.body) };
    }, async invoke(method, body) {
        const req = { ...request(method), headers: { 'content-type': 'application/json' },
            async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); } };
        let payload;
        const res = { setHeader() {}, end(value) { payload = JSON.parse(value); } };
        await handler(req, res);
        return { status: res.statusCode, payload };
    }, async invokeKnowledgeRoute(method, suffix) {
        const req = { ...request(method), url: `/api/project-knowledge-review/knowledge${suffix}`, headers: {}, async *[Symbol.asyncIterator]() {} };
        const { PassThrough } = await import('node:stream');
        const stream = new PassThrough();
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        const res = Object.assign(stream, { setHeader(name, value) { (this.headers ??= {})[name] = value; } });
        await knowledgeHandler(req, res);
        if (!stream.readableEnded) await new Promise((resolve) => stream.on('end', resolve));
        return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
    } };
}

test('original file preview endpoint serves only associated bytes and rejects old records', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kb-original-endpoint-'));
    const storePath = join(directory, 'knowledge.json');
    try {
        const data = Buffer.from('%PDF-1.4 sample original');
        const hash = createHash('sha256').update(data).digest('hex');
        const original = `${hash}.pdf`;
        await mkdir(`${storePath}.originals`, { recursive: true });
        await writeFile(join(`${storePath}.originals`, original), data);
        const { addLocalDocument, listLocalSummaries } = await import('./local-store.js');
        const doc = await addLocalDocument(storePath, '有原件', '原件关联的知识内容。', '测试', [], { originalFile: { path: original, name: '说明.pdf', size: data.length, mediaType: 'application/pdf' } });
        const legacy = await addLocalDocument(storePath, '旧资料', '旧内容没有原件。');
        const harness = settingsHarness({ localStorePath: storePath });
        const served = await harness.invokeKnowledgeRoute('GET', `/materials/${encodeURIComponent(doc.id)}/original`);
        assert.equal(served.status, 200);
        assert.equal(served.headers['content-type'], 'application/pdf');
        assert.deepEqual(served.body, data);
        assert.equal((await harness.invokeKnowledgeRoute('GET', `/materials/${encodeURIComponent(legacy.id)}/original`)).status, 404);
        await addLocalDocument(storePath, '坏路径', '测试正文', '测试', [], { originalFile: { path: '../secret.pdf', name: 'x.pdf' } });
        const unsafe = await listLocalSummaries(storePath, undefined, 30);
        assert.equal(unsafe.items.find((item) => item.title === '坏路径').originalFile, undefined);
        const listing = await listLocalSummaries(storePath, undefined, 30);
        assert.equal(listing.items.find((item) => item.id === doc.id).originalFile.name, '说明.pdf');
        assert.equal(listing.items.find((item) => item.id === legacy.id).originalFile, undefined);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('MinerU secret POST uses credential storage and GET/POST return only redacted settings', async () => {
    const harness = settingsHarness();
    const value = randomUUID();
    const result = await harness.invoke('POST', { field: 'mineruApiKey', value, expectedRevision: 7 });
    assert.equal(result.status, 200);
    assert.equal(harness.secrets.get(MINERU_API_KEY_REF), value);
    assert.deepEqual(harness.writes, []);
    assert.equal(JSON.stringify(result.payload).includes(value), false);
    const read = await harness.invoke('GET');
    assert.equal(read.status, 200);
    assert.equal('mineruApiKey' in read.payload.value, false);
    assert.equal(JSON.stringify(read.payload).includes(value), false);
});

test('MinerU credential ref updates retain revision checks and existing OCR/ASR fields', async () => {
    const harness = settingsHarness();
    for (const field of ['mineruApiKeyEnv', 'ocrApiKeyEnv', 'asrApiKeyEnv']) {
        const result = await harness.invoke('POST', { field, value: 'CUSTOM_TEST_REF', expectedRevision: 7 });
        assert.equal(result.status, 200);
        assert.deepEqual(harness.writes.at(-1), { ns: KNOWLEDGE_SETTINGS_NAMESPACE, patch: { [field]: 'CUSTOM_TEST_REF' }, expectedRevision: 7 });
    }
});

test('MinerU secret rejects stale revisions, blank values and blank refs without storing', async () => {
    const harness = settingsHarness();
    assert.equal((await harness.invoke('POST', { field: 'mineruApiKey', value: randomUUID(), expectedRevision: 6 })).status, 400);
    assert.equal((await harness.invoke('POST', { field: 'mineruApiKey', value: ' ' })).status, 400);
    assert.equal(harness.secrets.size, 0);
    const blankRef = settingsHarness({ ref: '' });
    assert.equal((await blankRef.invoke('POST', { field: 'mineruApiKey', value: randomUUID() })).status, 400);
    assert.equal(blankRef.secrets.size, 0);
});

test('MinerU credential failure does not echo submitted secret', async () => {
    const value = randomUUID();
    const harness = settingsHarness({ rejectSecret: true });
    const result = await harness.invoke('POST', { field: 'mineruApiKey', value });
    assert.equal(result.status, 400);
    assert.equal(JSON.stringify(result.payload).includes(value), false);
});
/** 构造最小请求对象；只校验“本机回环 + 非跨站”这两道边界。 */
function request(method, origin, host = '127.0.0.1:3080', fetchSite, remoteAddress = '127.0.0.1') {
    return {
        method,
        headers: { ...(origin ? { origin } : {}), host, ...(fetchSite ? { 'sec-fetch-site': fetchSite } : {}) },
        socket: { remoteAddress },
    };
}
test('写接口只允许本机回环地址且拒绝跨站请求', () => {
    assert.equal(isTrustedLocalRequest(request('POST', 'http://127.0.0.1:3080')), true);
    assert.equal(isTrustedLocalRequest(request('POST', undefined)), true);
    assert.equal(isTrustedLocalRequest(request('POST', 'http://localhost:3080')), true);
    assert.equal(isTrustedLocalRequest(request('POST', 'http://127.0.0.1:3080', '127.0.0.1:3080', 'cross-site')), false);
    assert.equal(isTrustedLocalRequest(request('POST', 'http://127.0.0.1:3080', '127.0.0.1:3080', undefined, '10.0.0.5')), false);
});
test('manual file upload failure states the configured size limit', async () => {
    const harness = settingsHarness();
    const result = await harness.invokeKnowledge('large.pdf', [65 * 1024 * 1024]);
    assert.equal(result.status, 400);
    assert.match(result.payload.message, /64 MiB 限制/);
});

test('无 Origin 的本机只读诊断仍可查询状态', () => {
    assert.equal(isTrustedLocalRequest(request('GET', undefined)), true);
    assert.equal(isTrustedLocalRequest(request('HEAD', undefined)), true);
});
