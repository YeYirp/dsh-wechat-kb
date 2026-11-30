import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const host = readFileSync(new URL('./host.js', import.meta.url), 'utf8');

test('HTTP 接口不再做鉴权或返回 401', () => {
    for (const forbidden of ['查令牌', '拒绝(res)', '401', '令牌不对或未登录', 'x-bridge-token']) {
        assert.equal(host.includes(forbidden), false, `host.js 仍包含鉴权逻辑：${forbidden}`);
    }
});

test('桥接与设置接口仍然注册', () => {
    for (const path of ['/receive', '/outbox', '/outbox/ack', '/state', '/save', '/send', '/bridge/start', '/bridge/stop']) {
        assert.ok(host.includes(`路由前缀}/${path.slice(1)}`), `缺少路由：${path}`);
    }
});
