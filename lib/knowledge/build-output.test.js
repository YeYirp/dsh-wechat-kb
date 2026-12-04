import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { addLocalDocument, listLocalSummaries, searchLocalKnowledge } from './local-store.js';
/** Host 入口只依赖插件自己的本地库，Web 设置仍使用独立 bundle。 */
test('主机端保留独立本地知识库与摘要能力', async () => {
    assert.equal(typeof addLocalDocument, 'function');
    assert.equal(typeof listLocalSummaries, 'function');
    assert.equal(typeof searchLocalKnowledge, 'function');
    const packageJson = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    const sourceClient = await readFile(new URL('./web-client.js', import.meta.url), 'utf8');
    for (const bundle of [client, sourceClient]) {
        assert.match(bundle, /上传文件夹/);
        assert.match(bundle, /webkitdirectory/);
        assert.match(bundle, /file\.webkitRelativePath \|\| file\.name/);
        assert.match(bundle, /服务器返回 HTTP/);
        assert.match(bundle, /上传失败 \$\{failures\.length\}\/\$\{list\.length\} 份/);
    }
    assert.equal(packageJson.exports['./client'], './lib/client.js');
    assert.equal(packageJson.exports['./package.json'], './package.json');
    assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'));
    const host = await readFile(new URL('./index.js', import.meta.url), 'utf8');
    const webClient = await readFile(new URL('./web-client.js', import.meta.url), 'utf8');
    assert.match(host, /addLocalDocument/);
    assert.doesNotMatch(host, /dsh-plugin\/rag|ProjectBinding|KnowledgeSetupService/);
    assert.match(webClient, /__ModuleLoader__\.load/);
    assert.match(webClient, /var module = \{ exports: \{\} \}/);
    assert.match(webClient, /settings\.section/);
    assert.match(webClient, /sectionHeader.*sectionLabel/);
    assert.match(webClient, /addEventListener\("pointerdown".*true\)/);
    assert.match(webClient, /dsh-taskboard-entry.*dsh-ssh-entry.*data-active/);
    assert.match(webClient, /limit:\s*"30"/);
    assert.match(webClient, /new AbortController\(\)/);
    assert.match(webClient, /documentView !== "source"/);
    assert.match(webClient, /setRefreshRevision/);
    assert.match(webClient, /\.inert =/);
    assert.match(webClient, /role:\s*"tabpanel"/);
    assert.match(webClient, /prefers-reduced-motion:reduce/);
    assert.match(webClient, /dsw-alias-state-error-primary/);
});
test('Web bundle 可在 DSH ModuleLoader factory 中执行并返回插件导出', async () => {
    const webClient = await readFile(new URL('./web-client.js', import.meta.url), 'utf8');
    let registration;
    runInNewContext(webClient, {
        window: {
            __ModuleLoader__: {
                load(value) { registration = value; },
            },
        },
    });
    assert.equal(registration?.id, 'dsh-project-knowledge-review');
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
