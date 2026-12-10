import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openJournal } from '../journal/store.js';
import { server } from '../server.js';
import { overviewSeries } from '../journal/overview.js';
import { list } from '../settlement/decisions.js';
import { quote } from '../settlement/subsidy.js';
import { buildBoard, monthEvidence, monthRange, spanMonths } from '../browser/overview-model.js';

const clock = () => new Date('2026-12-10T10:00:00.000Z');
const yuan = value => value * 100;
const core = { county: 'brook', product: 'evenly', policy: 'reopen', use: 'upgrade',
  first: '2027-01', term: 24, amount: yuan(120000) };

function seed(store, request, app, merchant, status) {
  const preview = quote(store.snapshot(), app);
  const held = store.perform('reserve', request, { application: preview.flow.app,
    stamp: preview.stamp, merchant, operator: '种子经办' });
  if (status && status !== 'reserved') {
    store.perform('conclude', request + '-conclude', { id: held.result.id,
      certificate: held.result.certificate, status, operator: '复核组', note: '概览测试种子' });
  }
  return held.result;
}

function row(id, month, net, reason = 'applied', extra = {}) {
  return { month, period: 1, principal: 100, interest: 40, servicing: 0, gross: 140,
    offset: 0, net, reason, want: 40, ...extra };
}

test('月份区间与期次跨度按日历月展开', () => {
  assert.deepEqual(monthRange('2027-11', '2028-02'), ['2027-11', '2027-12', '2028-01', '2028-02']);
  assert.equal(monthRange('2028-02', '2027-01').length, 0);
  assert.equal(spanMonths('2027-06', 24).at(-1), '2029-05');
  assert.equal(spanMonths('bad', 24).length, 0);
});

test('同一月两张已确认凭据同时还款时合计包含两个承诺', () => {
  const evidence = new Map([
    [3, { state: 'ok', data: { months: [row('3', '2027-08', 531480, 'applied', { gross: 534000, offset: 2520, want: 2520 })] } }],
    [4, { state: 'ok', data: { months: [row('4', '2027-08', 544000, 'pool', { gross: 544000, offset: 0, want: 19320 }),
      row('4', '2027-07', 544160, 'pool', { gross: 546000, offset: 1840, want: 19320 })] } }],
  ]);
  const meta = new Map([[3, { first: '2027-01', term: 24, status: 'confirmed' }],
    [4, { first: '2027-06', term: 24, status: 'confirmed' }]]);
  const board = buildBoard({ range: ['2027-07', '2027-08'], selected: [3, 4], evidence, meta });
  assert.equal(board.complete, true);
  const august = board.rows.find(r => r.month === '2027-08');
  assert.equal(august.contributions.length, 2);
  assert.equal(august.net, 531480 + 544000);
  assert.equal(august.gross, 534000 + 544000);
  assert.equal(board.peak.month, '2027-08');
  assert.equal(board.firstRisk.month, '2027-07');
  assert.equal(board.firstRisk.risks[0].id, 4);
  assert.equal(board.firstRisk.risks[0].reason, 'pool');
  assert.equal(board.totals.net, 531480 + 544000 + 544160);
  const detail = monthEvidence({ month: '2027-08', selected: [3, 4], evidence, meta });
  assert.equal(detail.cards.length, 2);
  assert.deepEqual(detail.gaps, []);
});

test('入选凭据读取失败时标记缺口，不把缺失当零且最高月只能是暂定值', () => {
  const evidence = new Map([
    [3, { state: 'ok', data: { months: [row('3', '2027-08', 531480)] } }],
    [4, { state: 'error', error: new Error('boom') }],
  ]);
  const meta = new Map([[3, { first: '2027-01', term: 24, status: 'confirmed' }],
    [4, { first: '2027-06', term: 24, status: 'confirmed' }]]);
  const board = buildBoard({ range: ['2027-08'], selected: [3, 4], evidence, meta });
  assert.equal(board.complete, false);
  assert.deepEqual(board.failedIds, [4]);
  const august = board.rows[0];
  assert.deepEqual(august.missing, [4]);
  assert.equal(august.net, 531480); // 只汇总已读凭据
  assert.equal(august.complete, false);
  assert.ok(board.peak); // 仍给出已读最高，但视图必须按 incomplete 呈现
  const detail = monthEvidence({ month: '2027-08', selected: [3, 4], evidence, meta });
  assert.equal(detail.cards[0].id, 3);
  assert.equal(detail.gaps[0].id, 4);
});

test('未入选凭据的晚到结果不会进入当前合计', () => {
  const evidence = new Map([
    [3, { state: 'ok', data: { months: [row('3', '2027-08', 100)] } }],
    [9, { state: 'ok', data: { months: [row('9', '2027-08', 9999)] } }],
  ]);
  const meta = new Map([[3, { first: '2027-01', term: 24 }], [9, { first: '2027-01', term: 24 }]]);
  const board = buildBoard({ range: ['2027-08'], selected: [3], evidence, meta });
  assert.equal(board.totals.net, 100);
  assert.equal(board.peak.net, 100);
});

test('概览序列固化凭据口径，区分池不足部分抵扣与到期零抵扣', () => {
  const store = openJournal(':memory:', clock);
  try {
    const helpers = [1, 2].map((n, i) => seed(store, 'ov-helper-' + n, core, '溪桥其他店' + n));
    const a = seed(store, 'ov-core-a', core, '溪桥便民店', 'confirmed');
    const b = seed(store, 'ov-core-b', { ...core, first: '2027-06' }, '溪桥便民店', 'confirmed');
    seed(store, 'ov-reserved', { ...core, first: '2028-01' }, '溪桥便民店', 'reserved');
    seed(store, 'ov-cancelled', { ...core, first: '2027-03' }, '溪桥便民店', 'cancelled');
    assert.equal(helpers.length, 2);
    const boardA = overviewSeries(store.snapshot().quotes[a.id - 1]);
    const boardB = overviewSeries(store.snapshot().quotes[b.id - 1]);
    assert.equal(boardA.status, 'confirmed');
    assert.equal(boardA.certificate, a.certificate);
    const bJuly = boardB.months.find(m => m.month === '2027-07');
    assert.equal(bJuly.reason, 'pool');
    assert.ok(bJuly.offset > 0 && bJuly.offset < bJuly.want, '2027-07 应为部分抵扣');
    const bAug = boardB.months.find(m => m.month === '2027-08');
    assert.equal(bAug.reason, 'pool');
    assert.equal(bAug.offset, 0);
    const bMay2029 = boardB.months.find(m => m.month === '2029-05');
    assert.equal(bMay2029.reason, 'expired');
    const aSep = boardA.months.find(m => m.month === '2027-09');
    assert.equal(aSep.reason, 'annual-cap');
    // 两张核心凭据在 2027-08 同时还款，净合计与原型测算一致
    const sumAug = boardA.months.find(m => m.month === '2027-08').net + bAug.net;
    assert.equal(sumAug, 1075480);
    // 列表元数据带凭据号、期次和县域标题，可供同名门店勾选
    const rows = list(store.snapshot(), 'brook', 'confirmed');
    const sameName = rows.filter(r => r.merchant === '溪桥便民店');
    assert.equal(sameName.length, 2);
    assert.ok(sameName.every(r => /^[a-f0-9]{64}$/.test(r.certificate)));
    assert.ok(sameName.every(r => r.term === 24 && r.countyTitle === '溪桥县'));
  } finally {
    store.close();
  }
});

test('GET /api/overview 逐凭据返回紧凑依据，坏编号与不存在编号被拒绝', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'county-overview-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = openJournal(':memory:', clock);
  t.after(() => store.close());
  const held = seed(store, 'ov-http-1', core, '溪桥便民店', 'confirmed');
  const service = server(store, folder);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => new Promise(resolve => service.close(resolve)));
  const address = 'http://127.0.0.1:' + service.address().port;
  const response = await fetch(address + '/api/overview?id=' + held.id);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, held.id);
  assert.equal(data.months.length, 24);
  assert.match(data.certificate, /^[a-f0-9]{64}$/);
  const bad = await fetch(address + '/api/overview?id=abc');
  assert.equal(bad.status, 400);
  const missing = await fetch(address + '/api/overview?id=99');
  assert.equal(missing.status, 404);
});
