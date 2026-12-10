import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get as httpGet } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';
import { server } from '../server.js';
import { openJournal } from '../journal/store.js';
import { seedOverview, STORE_NAME, FOCUS_RANGE } from '../bench/overview-seed.js';
import {
  seriesView, combineMonths, peakMonth, firstShortfall, withAllowance,
} from '../terms/overview.js';

const clock = () => new Date('2026-12-10T10:00:00.000Z');

async function startSeeded(t) {
  const dir = await mkdtemp(join(tmpdir(), 'county-overview-test-'));
  const store = openJournal(join(dir, 'state.sqlite3'), clock);
  const seed = seedOverview(store);
  const service = server(store, dir);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const origin = 'http://127.0.0.1:' + service.address().port;
  t.after(async () => {
    await new Promise(done => service.close(done));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { origin, seed, store };
}

const getJson = async (origin, path) => {
  const response = await fetch(origin + path);
  return { status: response.status, body: await response.json(), headers: response.headers };
};

test('合并模型：两张重叠 24 期凭据同月合计包含两个承诺，风险逐笔归因', t => {
  const store = openJournal(':memory:', clock);
  t.after(() => store.close());
  const seed = seedOverview(store);
  const state = store.snapshot();
  const [a, b] = [seed.ids.focusA, seed.ids.focusB];
  const viewA = seriesView(state.quotes[a - 1], FOCUS_RANGE.start, FOCUS_RANGE.end);
  const viewB = seriesView(state.quotes[b - 1], FOCUS_RANGE.start, FOCUS_RANGE.end);

  // 重算的政策口径上限与冻结原因一致：第二笔 2029-02 部分池不足。
  const withA = withAllowance(state.quotes[a - 1]);
  const withB = withAllowance(state.quotes[b - 1]);
  const febB = withB.find(line => line.month === '2029-02');
  assert.equal(febB.reason, 'pool');
  assert.equal(febB.allow, 18480);
  assert.equal(febB.offset, 18440);
  const marB = withB.find(line => line.month === '2029-03');
  assert.equal(marB.reason, 'pool');
  assert.equal(marB.offset, 0);
  const marA = withA.find(line => line.month === '2029-03');
  assert.equal(marA.reason, 'applied');
  assert.equal(marA.offset, 17640);

  const rows = combineMonths([viewA, viewB]);
  const march = rows.find(row => row.month === '2029-03');
  assert.equal(march.contributions.length, 2);
  assert.equal(march.confirmedCount, 2);
  const expectedNet = viewA.periods.find(p => p.month === '2029-03').net +
    viewB.periods.find(p => p.month === '2029-03').net;
  assert.equal(march.confirmedNet, expectedNet);
  assert.equal(march.confirmedNet, 524360 + 542000);
  assert.ok(march.risk);
  assert.deepEqual(march.riskReasons, ['pool']);

  const risk = firstShortfall(rows);
  assert.equal(risk.month, '2029-02');
  assert.equal(risk.contributions[0].id, b);
  assert.equal(risk.contributions[0].at, 3);
  const peak = peakMonth(rows);
  assert.equal(peak.month, '2029-05', '零抵扣月份净还款更高时，最高月由合并口径如实给出');
  assert.equal(peak.confirmedNet, 1076000);
});

test('预留与已释放凭据可参与对照展示，但不进入已确认合计', t => {
  const store = openJournal(':memory:', clock);
  t.after(() => store.close());
  const seed = seedOverview(store);
  const state = store.snapshot();
  const full = id => seriesView(state.quotes[id - 1], null, null);
  const rows = combineMonths([
    full(seed.ids.focusA), full(seed.ids.focusB),
    full(seed.ids.reserved), full(seed.ids.released),
  ]);
  const dec = rows.find(row => row.month === '2028-12');
  assert.deepEqual(dec.contributions.map(item => item.id), [1, 2, seed.ids.reserved],
    '2028-12 由两张焦点凭据与预留凭据 #4 共同覆盖');
  assert.equal(dec.confirmedCount, 2);
  assert.equal(dec.confirmedNet, 1055680, '合计仍只有两张已确认承诺');
  const reservedContribution = dec.contributions.find(item => item.id === seed.ids.reserved);
  assert.equal(reservedContribution.counted, false);
  assert.equal(reservedContribution.status, 'reserved');

  const june = rows.find(row => row.month === '2028-06');
  const releasedContribution = june.contributions.find(item => item.id === seed.ids.released);
  assert.ok(releasedContribution, '已释放凭据 #5 在其原期次仍可投影查验');
  assert.equal(releasedContribution.counted, false);
  assert.equal(releasedContribution.status, 'cancelled');
  assert.equal(june.confirmedNet, 0, '该月没有已确认凭据覆盖，确认合计为 0 而非混入释放凭据');
});

test('概览候选接口按同名门店逐张返回可区分凭据与状态', async t => {
  const { origin, seed } = await startSeeded(t);
  const data = (await getJson(origin, '/api/overview-candidates')).body;
  assert.equal(data.revision, 9);
  assert.equal(data.candidates.length, 5);
  assert.ok(data.candidates.every(row => row.merchant === STORE_NAME));
  const ids = data.candidates.map(row => row.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  for (const row of data.candidates) {
    assert.match(row.certificate, /^[0-9a-f]{64}$/);
    assert.ok(row.first && row.term >= 3);
    assert.ok(row.countyTitle && row.policyTitle && row.useTitle);
  }
  const storeGroup = data.stores.find(item => item.merchant === STORE_NAME);
  assert.deepEqual(storeGroup.ids.sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(data.candidates.find(row => row.id === seed.ids.reserved).status, 'reserved');
  assert.equal(data.candidates.find(row => row.id === seed.ids.released).status, 'cancelled');

  const badCounty = await getJson(origin, '/api/overview-candidates?county=nowhere');
  assert.equal(badCounty.status, 400);
  assert.equal(badCounty.body.code, 'county');
});

test('区间期次接口返回逐期原因，并校验编号与月份参数', async t => {
  const { origin, seed, store } = await startSeeded(t);
  const path = '/api/overview-series?id=' + seed.ids.focusB + '&start=2028-12&end=2029-05';
  const response = await fetch(origin + path);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, 'confirmed');
  assert.equal(data.certificate, store.snapshot().quotes[seed.ids.focusB - 1].certificate);
  assert.equal(data.periods.length, 6);
  assert.deepEqual(data.periods.map(period => period.month),
    ['2028-12', '2029-01', '2029-02', '2029-03', '2029-04', '2029-05']);
  const feb = data.periods.find(period => period.month === '2029-02');
  assert.equal(feb.reason, 'pool');
  assert.equal(feb.offset, 18440);
  assert.equal(feb.allow, 18480);
  const may = data.periods.find(period => period.month === '2029-05');
  assert.equal(may.reason, 'expired');
  assert.equal(may.offset, 0);

  const cancelled = await getJson(origin, '/api/overview-series?id=' + seed.ids.released);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled', '已释放凭据仍可按原编号读取查验');

  const missing = await getJson(origin, '/api/overview-series?id=999999');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'quote');
  const badId = await getJson(origin, '/api/overview-series?id=abc');
  assert.equal(badId.status, 400);
  const badMonth = await getJson(origin, '/api/overview-series?id=1&start=2029-1');
  assert.equal(badMonth.status, 400);
  assert.equal(badMonth.body.code, 'month');
  const reversed = await getJson(origin, '/api/overview-series?id=1&start=2029-05&end=2028-01');
  assert.equal(reversed.status, 400);
  assert.equal(reversed.body.code, 'month');
});

test('生产响应按 Accept-Encoding 输出 brotli 实传内容', async t => {
  const { origin } = await startSeeded(t);
  const body = await new Promise((resolve, reject) => {
    const request = httpGet(origin + '/api/overview-candidates', {
      headers: { 'Accept-Encoding': 'br' },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ headers: response.headers, buffer: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
  assert.equal(body.headers['content-encoding'], 'br');
  const decoded = JSON.parse(brotliDecompressSync(body.buffer).toString('utf8'));
  assert.equal(decoded.candidates.length, 5);
});
