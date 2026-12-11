import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { extractMineruMarkdownZip, recognizeDocumentBytes, recognizeImageBytes } from './media-services.js';

function zip(text, expanded) {
    const name = Buffer.from('output/full.md');
    const bytes = Buffer.from(text);
    const compressed = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(expanded ?? bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + name.length, 12);
    end.writeUInt32LE(local.length + name.length + compressed.length, 16);
    return Buffer.concat([local, name, compressed, central, name, end]);
}

const config = {
    mineruEnabled: true,
    mineruApiKey: async () => 'secret-token',
    mineruBaseUrl: 'https://mineru.net/api',
    mineruMaxBytes: 1024,
    mineruTimeoutMs: 5000,
    allowLegacyOcr: false,
};

async function mocked(stub, run) {
    const saved = globalThis.fetch;
    globalThis.fetch = stub;
    try {
        await run();
    }
    finally {
        globalThis.fetch = saved;
    }
}

function json(data, status = 200) {
    return new Response(JSON.stringify({ code: 0, data }), { status });
}

function precisionStub(calls, options = {}) {
    let dataId;
    return async (raw, init = {}) => {
        const url = String(raw);
        calls.push({ url, init });
        if (url.endsWith('/file-urls/batch')) {
            const body = JSON.parse(init.body);
            dataId = body.files[0].data_id;
            assert.equal(body.model_version, 'vlm');
            assert.equal(init.headers.authorization, 'Bearer secret-token');
            return json({ batch_id: 'batch', file_urls: [options.upload || 'https://8.8.8.8/upload'] });
        }
        if (url.endsWith('/upload')) {
            assert.equal(init.method, 'PUT');
            assert.equal(init.headers?.authorization, undefined);
            return new Response('');
        }
        if (url.endsWith('/extract-results/batch/batch'))
            return json({ extract_result: [{ data_id: 'unrelated', state: 'failed' }, { data_id: dataId, state: 'done', full_zip_url: options.result || 'https://8.8.8.8/result.zip' }] });
        if (url.endsWith('/result.zip')) {
            assert.equal(init.headers?.authorization, undefined);
            return new Response(zip('# Precision\n\nParsed text'));
        }
        throw new Error('unexpected route');
    };
}

test('精准解析走批量 VLM，Token 只发 API，上传与结果地址不带 Token', async () => {
    const calls = [];
    await mocked(precisionStub(calls), async () => {
        assert.equal(await recognizeImageBytes(config, Buffer.alloc(11 * 1024 * 1024), 'image/png', 'image.png'), '# Precision\n\nParsed text');
    });
    assert.equal(calls.length, 4);
    assert.equal(JSON.parse(calls[0].init.body).files[0].name, 'image.png');
    assert.equal(calls.every(({ init }) => init.redirect === 'error' || init.redirect === 'manual'), true);
});

test('整件文档入口同时支持 PDF 与 Office 文件名', async () => {
    for (const extension of ['pdf', 'doc', 'docx', 'ppt', 'pptx']) {
        const calls = [];
        await mocked(precisionStub(calls), async () => {
            assert.match(await recognizeDocumentBytes(config, Buffer.from('document'), 'application/octet-stream', `report.${extension}`), /Parsed text/);
        });
        assert.equal(JSON.parse(calls[0].init.body).files[0].name, `report.${extension}`);
    }
});

test('私网上传地址或结果地址一律不请求', async () => {
    for (const options of [{ upload: 'http://127.0.0.1/upload' }, { result: 'http://10.0.0.1/result.zip' }]) {
        const calls = [];
        await mocked(precisionStub(calls, options), async () => {
            await assert.rejects(recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf'), /精准解析失败/);
        });
        assert.equal(calls.some(({ url }) => /127\.0\.0\.1|10\.0\.0\.1/.test(url)), false);
    }
});

test('重定向到私网、IPv4 映射的 IPv6 结果地址同样被拦', async () => {
    for (const result of ['https://8.8.8.8/redirect', 'http://[::ffff:127.0.0.1]/result.zip']) {
        const calls = [];
        const original = precisionStub(calls, { result });
        await mocked(async (url, init) => (String(url).endsWith('/redirect')
            ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } })
            : original(url, init)), async () => {
            await assert.rejects(recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf'));
        });
        assert.equal(calls.some(({ url }) => url.includes('/private') || url.includes('::ffff:')), false);
    }
});

test('Token 只发往官方地址，配置成别的域名时一次请求都不发', async () => {
    let calls = 0;
    await mocked(async () => { calls += 1; throw new Error('unexpected'); }, async () => {
        await assert.rejects(recognizeDocumentBytes({ ...config, mineruBaseUrl: 'https://attacker.test/api' }, Buffer.from('pdf'), 'application/pdf', 'report.pdf'));
    });
    assert.equal(calls, 0);
});

test('临时 API 错误按既有重试策略重试一次', async () => {
    let count = 0;
    const original = precisionStub([]);
    await mocked(async (url, init) => {
        if (String(url).endsWith('/file-urls/batch') && count++ === 0)
            return new Response('', { status: 503 });
        return original(url, init);
    }, async () => {
        assert.match(await recognizeDocumentBytes(config, Buffer.from('pdf'), 'application/pdf', 'report.pdf'), /Parsed text/);
    });
    assert.equal(count, 2);
});

test('单文件超过 200MB 时不发任何网络请求', async () => {
    let calls = 0;
    await mocked(async () => { calls += 1; throw new Error('unexpected'); }, async () => {
        await assert.rejects(recognizeDocumentBytes(config, { byteLength: 200 * 1024 * 1024 + 1 }, 'application/pdf', 'report.pdf'));
    });
    assert.equal(calls, 0);
});

test('结果压缩包只读 full.md，膨胀或伪造的长度一律拒绝', () => {
    assert.equal(extractMineruMarkdownZip(zip('text')), 'text');
    assert.throws(() => extractMineruMarkdownZip(zip('text', 33 * 1024 * 1024)));
    assert.throws(() => extractMineruMarkdownZip(zip('text', 1)));
    assert.throws(() => extractMineruMarkdownZip(zip('x'.repeat(33 * 1024 * 1024), 1)));
    assert.throws(() => extractMineruMarkdownZip(Buffer.from('not a zip')));
});
