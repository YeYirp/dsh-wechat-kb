import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { addLocalDocument, listLocalSummaries, searchLocalKnowledge } from './local-store.js';

test('主机端保留独立本地知识库与摘要能力', async () => {
    assert.equal(typeof addLocalDocument, 'function');
    assert.equal(typeof listLocalSummaries, 'function');
    assert.equal(typeof searchLocalKnowledge, 'function');
    const packageJson = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(packageJson.exports['./client'], './lib/client.js');
    assert.equal(packageJson.exports['./package.json'], './package.json');
    assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'));
    assert.equal(packageJson.dsh.bundle.patch, './cordis.patch.yml');
});

test('前端只有一份可加载的 client bundle，旧的重复副本已移除', async () => {
    await access(new URL('../client.js', import.meta.url));
    for (const removed of ['../wechat-client.js', './web-client.js']) {
        await assert.rejects(access(new URL(removed, import.meta.url)), { code: 'ENOENT' });
    }
});

test('client bundle 支持上传文件夹并报出失败份数', async () => {
    const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    assert.match(client, /上传文件夹/);
    assert.match(client, /webkitdirectory/);
    assert.match(client, /file\.webkitRelativePath \|\| file\.name/);
    assert.match(client, /服务器返回 HTTP/);
    assert.match(client, /上传失败 \$\{failures\.length\}\/\$\{list\.length\} 份/);
});

test('宿主入口只依赖插件自己的本地库', async () => {
    const host = await readFile(new URL('./index.js', import.meta.url), 'utf8');
    assert.match(host, /addLocalDocument/);
    assert.doesNotMatch(host, /dsh-plugin\/rag|ProjectBinding|KnowledgeSetupService/);
    assert.doesNotMatch(host, /transcribeAudio|import_audio_asr/);
});

test('Web bundle 能在 DSH ModuleLoader factory 里跑起来并返回插件导出', async () => {
    const webClient = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    let registration;
    runInNewContext(webClient, {
        window: {
            __ModuleLoader__: {
                load(value) { registration = value; },
            },
        },
    });
    assert.equal(registration?.id, 'dsh-wechat-kb');
    const component = () => null;
    const modules = {
        react: { useEffect: () => undefined, useMemo: (value) => value(), useRef: (value) => ({ current: value }), useState: (value) => [value, () => undefined] },
        'react/jsx-runtime': { jsx: component, jsxs: component, Fragment: Symbol('Fragment') },
        'react-dom/client': { createRoot: () => ({ render: () => undefined, unmount: () => undefined }) },
        '@deepseek-ai/dsh-client-ui-primitives': { Button: component, Input: component, StateDot: component },
    };
    const exports = registration?.factory((id) => {
        if (!(id in modules))
            throw new Error(`测试缺少浏览器外部模块：${id}`);
        return modules[id];
    });
    assert.equal(typeof exports?.apply, 'function');
    assert.equal(Array.from(exports?.inject).join(','), 'slots,connection');
});

test('设置页已经不带主人、外人和旧版音频入口', async () => {
    const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    assert.equal(client.includes('外人只能聊天'), false);
    assert.equal(client.includes("'主人'"), false);
    assert.equal(/asrEnabled|asrModel|音频转写/.test(client), false);
});

let hostDependenciesAvailable = true;
try {
    await import('@deepseek-ai/dsh-tools');
}
catch {
    hostDependenciesAvailable = false;
}

test('插件 Host 入口可动态导入且保留配置与 apply 导出', { skip: hostDependenciesAvailable ? false : '当前安装未把 @deepseek-ai/dsh-tools 暴露给插件目录，改由 DSH 宿主注入' }, async () => {
    const host = await import('./index.js');
    assert.equal(typeof host.apply, 'function');
    assert.ok(host.Config);
});
