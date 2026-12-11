import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const host = readFileSync(new URL('./host.js', import.meta.url), 'utf8');

test('HTTP 接口不做鉴权，也不返回 401', () => {
    for (const forbidden of ['查令牌', '拒绝(res)', '401', '令牌不对或未登录', 'x-bridge-token']) {
        assert.equal(host.includes(forbidden), false, `host.js 仍包含鉴权逻辑：${forbidden}`);
    }
});

test('桥接与设置接口仍然注册', () => {
    for (const path of ['receive', 'outbox', 'outbox/ack', 'state', 'save', 'send', 'bridge/start', 'bridge/stop']) {
        assert.ok(host.includes(`路由前缀}/${path}`), `缺少路由：${path}`);
    }
});

test('宿主里已经没有主人、外人和好感度', () => {
    for (const forbidden of ['主人', '外人只能聊天', '是主人', 'fromMaster', '好感度', 'wechat-affinity.json', '记好感度']) {
        assert.equal(host.includes(forbidden), false, `host.js 仍包含：${forbidden}`);
    }
});

test('出站不再收集视频链接，也不再拦原文照抄', () => {
    for (const forbidden of ['videoUrls', '相关视频', '有原文照抄', 'hasVerbatimCopy', 'snippets']) {
        assert.equal(host.includes(forbidden), false, `host.js 仍包含：${forbidden}`);
    }
});

test('命中图不再按有没有文字分档', () => {
    assert.equal(host.includes('图有文字'), false);
    assert.match(host, /图不分有字无字/);
});

test('视觉模型默认值是 DeepSeek-V4.1-Flash', () => {
    assert.match(host, /视觉模型: 'DeepSeek-V4\.1-Flash'/);
    assert.equal(host.includes('deepseek-flash'), false);
});
