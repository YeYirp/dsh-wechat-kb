import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./host.js', import.meta.url), 'utf8')

// 宿主依赖 DSH 宿主的 peer 包，直接从源码里取出纯函数做单测（跟 lib/host-fallback.test.js 一致）
const helpersCode = source.slice(source.indexOf('const 时段时刻 ='), source.indexOf('function applyWechat(ctx) {'))
  .replaceAll('export function ', 'function ')
const promptCode = source.slice(source.indexOf('export const 取微信知识库规矩 ='), source.indexOf('/** 本地知识库'))
  .replace('export const ', 'const ')
const 载入 = (代码, 名们) => {
  const ctx = vm.createContext({})
  return vm.runInContext(代码 + '\n;({' + 名们.join(',') + '})', ctx)
}
const { 在群自动回复时段, 群命中免艾特名单 } = 载入(helpersCode, ['在群自动回复时段', '群命中免艾特名单'])
const { 取微信知识库规矩 } = 载入(promptCode, ['取微信知识库规矩'])

const 时刻 = (h, m) => new Date(2026, 0, 1, h, m)
const 时段 = (开启, 开始, 结束, 群 = []) => ({ 开启, 开始, 结束, 群 })

test('免@时段默认关闭：任何时刻都不放行', () => {
  assert.equal(在群自动回复时段(时段(false, '09:00', '18:00'), 时刻(12, 0)), false)
})

test('普通时段：开始含、结束不含', () => {
  const w = 时段(true, '09:00', '18:00')
  assert.equal(在群自动回复时段(w, 时刻(8, 59)), false)
  assert.equal(在群自动回复时段(w, 时刻(9, 0)), true)
  assert.equal(在群自动回复时段(w, 时刻(17, 59)), true)
  assert.equal(在群自动回复时段(w, 时刻(18, 0)), false)
})

test('跨午夜时段：22:00 到 02:00', () => {
  const w = 时段(true, '22:00', '02:00')
  assert.equal(在群自动回复时段(w, 时刻(21, 59)), false)
  assert.equal(在群自动回复时段(w, 时刻(22, 0)), true)
  assert.equal(在群自动回复时段(w, 时刻(23, 30)), true)
  assert.equal(在群自动回复时段(w, 时刻(0, 0)), true)
  assert.equal(在群自动回复时段(w, 时刻(1, 59)), true)
  assert.equal(在群自动回复时段(w, 时刻(2, 0)), false)
  assert.equal(在群自动回复时段(w, 时刻(12, 0)), false)
})

test('起止相同或任一时间留空视为全天，非法时间不放行', () => {
  assert.equal(在群自动回复时段(时段(true, '09:00', '09:00'), 时刻(3, 14)), true)
  assert.equal(在群自动回复时段(时段(true, '09:01', ''), 时刻(14, 32)), true)
  assert.equal(在群自动回复时段(时段(true, '', '18:00'), 时刻(0, 5)), true)
  assert.equal(在群自动回复时段(时段(true, '', ''), 时刻(23, 59)), true)
  assert.equal(在群自动回复时段(时段(true, '25:00', '18:00'), 时刻(12, 0)), false)
  assert.equal(在群自动回复时段(时段(true, '09:00', '25:00'), 时刻(12, 0)), false)
})

test('限定群：留空放行所有群，填了按群名或底层 id 精确匹配', () => {
  assert.equal(群命中免艾特名单(时段(true, '09:00', '18:00'), '某群', 'a@chatroom'), true)
  const w = 时段(true, '09:00', '18:00', ['某群', 'b@chatroom'])
  assert.equal(群命中免艾特名单(w, '某群', 'a@chatroom'), true)
  assert.equal(群命中免艾特名单(w, '别的群', 'b@chatroom'), true)
  assert.equal(群命中免艾特名单(w, '别的群', 'a@chatroom'), false)
})

test('提示词按免@时段切换口径', () => {
  const 平时 = 取微信知识库规矩(false)
  const 时段内 = 取微信知识库规矩(true)
  assert.match(平时, /没被真 @ 的消息一个字都不发/)
  assert.doesNotMatch(时段内, /没被真 @ 的消息一个字都不发/)
  assert.match(时段内, /免 @ 时段/)
  assert.match(时段内, /一样必须回一句/)
  assert.match(时段内, /发送器不会替你 @ 人/)
})

test('群里免@时段回话不反手 @ 对方，真 @ 才 @', () => {
  const sendCode = source.slice(source.indexOf('  const 发回微信 = ('), source.indexOf('  const 聊天到会话 ='))
  const sent = []
  const state = {
    取开场白: () => '',
    读配置: () => ({ 总开关: true, 试运行: false }),
    记账: () => {},
    只剩占位: (x) => !x,
    取轮兜底: () => '兜底',
    回给表: new Map(),
    像微信id: () => false,
    回给真名: (x) => x,
    新id: () => 'test-id',
    压队列: (x) => sent.push(x),
    掐短: (x) => x,
  }
  vm.createContext(state)
  vm.runInContext(sendCode + '\n globalThis.send = 发回微信', state)
  assert.equal(state.send('s', '按知识库回答', [], { 群: true, name: '小李', 真艾特: false, 点我: true }, '某群'), true)
  assert.equal(sent[0].艾特, '')
  assert.equal(state.send('s', '按知识库回答', [], { 群: true, name: '小李', 真艾特: true, 点我: true }, '某群'), true)
  assert.equal(sent[1].艾特, '小李')
  assert.equal(state.send('s', '按知识库回答', [], { 群: true, name: '小李', 真艾特: false, 点我: false }, '某群'), false)
  assert.equal(sent.length, 2)
})
