import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { recognizeImageBytes, recognizeDocumentBytes, extractMineruMarkdownZip } from './media-services.js';

function zip(text, expanded) {
    const name = Buffer.from('output/full.md');
    const bytes = Buffer.from(text), compressed = deflateRawSync(bytes);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(8, 8); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(8, 10); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(expanded ?? bytes.length, 24); central.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + name.length + compressed.length, 16);
    return Buffer.concat([local, name, compressed, central, name, end]);
}
const config = { mineruEnabled: true, mineruApiKey: async () => 'secret-token', mineruBaseUrl: 'https://mineru.net/api', mineruMaxBytes: 1024, mineruTimeoutMs: 5000, allowLegacyOcr: false };
async function mocked(stub, run) { const saved = fetch; globalThis.fetch = stub; try { await run(); } finally { globalThis.fetch = saved; } }
function json(data, status = 200) { return new Response(JSON.stringify({ code: 0, data }), { status }); }
function precisionStub(calls, options = {}) {
    let dataId;
    return async (raw, init = {}) => {
        const url = String(raw); calls.push({ url, init });
        if (url.endsWith('/file-urls/batch')) {
            const body = JSON.parse(init.body); dataId = body.files[0].data_id;
            assert.equal(body.model_version, 'vlm');
            assert.equal(init.headers.authorization, 'Bearer secret-token');
            return json({ batch_id: 'batch', file_urls: [options.upload || 'https://8.8.8.8/upload'] });
        }
        if (url.endsWith('/upload')) { assert.equal(init.method, 'PUT'); assert.equal(init.headers?.authorization, undefined); return new Response(''); }
        if (url.endsWith('/extract-results/batch/batch')) return json({ extract_result: [{ data_id: 'unrelated', state: 'failed' }, { data_id: dataId, state: 'done', full_zip_url: options.result || 'https://8.8.8.8/result.zip' }] });
        if (url.endsWith('/result.zip')) { assert.equal(init.headers?.authorization, undefined); return new Response(zip('# Precision\n\nParsed text')); }
        throw new Error('unexpected route');
    };
}
test('precision images use batch VLM, token only on API, ignore agent size setting', async () => {
    const calls = [];
    await mocked(precisionStub(calls), async () => assert.equal(await recognizeImageBytes(config, Buffer.alloc(11 * 1024 * 1024), 'image/png', 'image.png'), '# Precision\n\nParsed text'));
    assert.equal(calls.length, 4);
    assert.equal(JSON.parse(calls[0].init.body).files[0].name, 'image.png');
    assert.equal(calls.every(({ init }) => init.redirect === 'error' || init.redirect === 'manual'), true);
});
test('precision reusable document entry supports PDF and Office names', async () => {
    for (const extension of ['pdf', 'doc', 'docx', 'ppt', 'pptx']) {
        const calls = [];
        await mocked(precisionStub(calls), async () => assert.match(await recognizeDocumentBytes(config, Buffer.from('document'), 'application/octet-stream', `report.${extension}`), /Parsed text/));
        assert.equal(JSON.parse(calls[0].init.body).files[0].name, `report.${extension}`);
    }
});
test('precision rejects private upload/result URLs without fetching them', async () => {
    for (const options of [{ upload: 'http://127.0.0.1/upload' }, { result: 'http://10.0.0.1/result.zip' }]) {
        const calls = [];
        await mocked(precisionStub(calls, options), async () => assert.rejects(recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf'), /精准解析失败/));
        assert.equal(calls.some(({ url }) => /127\.0\.0\.1|10\.0\.0\.1/.test(url)), false);
    }
});
test('precision blocks private redirect and mapped IPv6 result URLs', async () => {
    for (const result of ['https://8.8.8.8/redirect', 'http://[::ffff:127.0.0.1]/result.zip']) {
        const calls = [], original = precisionStub(calls, { result });
        await mocked(async (url, init) => String(url).endsWith('/redirect') ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }) : original(url, init), async () => assert.rejects(recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf')));
        assert.equal(calls.some(({ url }) => url.includes('/private') || url.includes('::ffff:')), false);
    }
});
test('precision respects configured environment token', async () => {
    const key = 'DSH_PRECISION_TEST_TOKEN'; const previous = process.env[key]; process.env[key] = 'secret-token';
    try {
        await mocked(precisionStub([]), async () => assert.match(await recognizeDocumentBytes({ ...config, mineruApiKey: '', mineruApiKeyEnv: key }, Buffer.from('pdf'), 'application/pdf', 'report.pdf'), /Parsed text/));
    } finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});
test('precision uses existing retry policy for transient API errors', async () => {
    let count = 0; const original = precisionStub([]);
    await mocked(async (url, init) => {
        if (String(url).endsWith('/file-urls/batch') && count++ === 0) return new Response('', { status: 503 });
        return original(url, init);
    }, async () => assert.match(await recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf'), /Parsed text/));
    assert.equal(count, 2);
});
test('token error falls back to legacy and never logs token/provider text', async () => {
    const warnings = [], logs = []; const savedWarn = console.warn, savedInfo = console.info;
    console.warn = (value) => warnings.push(value); console.info = (value) => logs.push(value);
    try {
        await mocked(async (raw) => {
            if (String(raw).includes('mineru.net')) return new Response(JSON.stringify({ code: -1, msg: 'secret-token provider-private-text' }));
            return new Response(JSON.stringify({ choices: [{ message: { content: 'legacy' } }] }));
        }, async () => assert.equal(await recognizeImageBytes({ ...config, allowLegacyOcr: true, baseUrl: 'https://legacy.test/v1', model: 'vision', timeoutMs: 5000 }, Buffer.from('image'), 'image/png', 'image.png'), 'legacy'));
        assert.equal(warnings.length, 1); assert.doesNotMatch(warnings.join(''), /secret-token|provider-private-text/); assert.deepEqual(logs, ['[knowledge] OCR route=legacy success']);
    } finally { console.warn = savedWarn; console.info = savedInfo; }
});
test('Token never sent to configurable nonofficial host', async () => {
    let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected'); }, async () => assert.rejects(recognizeDocumentBytes({ ...config, mineruBaseUrl: 'https://attacker.test/api' }, Buffer.from('pdf'), 'application/pdf', 'report.pdf')));
    assert.equal(calls, 0);
});
test('bounded ZIP reads only full.md and rejects inflated or forged lengths', () => {
    assert.equal(extractMineruMarkdownZip(zip('text')), 'text');
    assert.throws(() => extractMineruMarkdownZip(zip('text', 33 * 1024 * 1024)));
    assert.throws(() => extractMineruMarkdownZip(zip('text', 1)));
    assert.throws(() => extractMineruMarkdownZip(zip('x'.repeat(33 * 1024 * 1024), 1)));
    assert.throws(() => extractMineruMarkdownZip(Buffer.from('not a zip')));
});
test('precision enforces fixed 200MB bound before network calls', async () => {
    let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected'); }, async () => assert.rejects(recognizeDocumentBytes(config, { byteLength: 200 * 1024 * 1024 + 1 }, 'application/pdf', 'report.pdf')));
    assert.equal(calls, 0);
});
