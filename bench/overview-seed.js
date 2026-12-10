// 概览演练的确定性台账种子：
// 溪桥县内，两家同名“溪桥便民店”的 24 期已确认凭据相互重叠，
// 另加两张其他门店的额度占用凭据、一张同名预留（待办）和一张同名已释放凭据。
// 种子只通过 journal 事务写入，冻结口径与生产办理完全一致。

import { quote } from '../settlement/subsidy.js';

export const OVERVIEW_STORE = '溪桥便民店';
export const OVERVIEW_COUNTY = 'brook';

const loan = yuan => yuan * 100;
const even24 = (first, extra = {}) => ({
  county: OVERVIEW_COUNTY, product: 'evenly', policy: 'reopen', use: 'upgrade',
  first, term: 24, amount: loan(120000), ...extra,
});

// 期望的关键结论（与引擎实算一致，供验收脚本断言）。
export const OVERVIEW_EXPECTED = {
  peakMonth: '2027-08',
  peakNet: 1075480,        // #3 净 531480 + #4 净 544000（分）
  firstRiskMonth: '2027-07',
  coreIds: [3, 4],
  reservedId: 5,
  cancelledId: 6,
  purposeId: 7,
  overlapMonths: ['2027-06', '2029-05'],
};

export function overviewSeedPlan() {
  return [
    { key: 'ov-seed-helper-east', merchant: '溪桥茶行（东）', app: even24('2027-01'), status: 'confirmed' },
    { key: 'ov-seed-helper-west', merchant: '溪桥五金铺（西）', app: even24('2027-01'), status: 'confirmed' },
    { key: 'ov-seed-core-a', merchant: OVERVIEW_STORE, app: even24('2027-01'), status: 'confirmed', core: 'A' },
    { key: 'ov-seed-core-b', merchant: OVERVIEW_STORE, app: even24('2027-06'), status: 'confirmed', core: 'B' },
    { key: 'ov-seed-reserved', merchant: OVERVIEW_STORE, app: even24('2028-01'), status: 'reserved' },
    { key: 'ov-seed-cancelled', merchant: OVERVIEW_STORE, app: even24('2027-03'), status: 'cancelled' },
    { key: 'ov-seed-purpose', merchant: '溪桥花艺店',
      app: even24('2027-01', { use: 'seasonal' }), status: 'confirmed' },
  ];
}

export function seedOverview(store, { clock = () => new Date('2026-12-10T10:00:00.000Z') } = {}) {
  const created = [];
  for (const item of overviewSeedPlan()) {
    const preview = quote(store.snapshot(), item.app);
    const held = store.perform('reserve', item.key + '-reserve', {
      application: preview.flow.app, stamp: preview.stamp, merchant: item.merchant, operator: '种子经办',
    });
    let row = held.result;
    if (item.status !== 'reserved') {
      const done = store.perform('conclude', item.key + '-conclude', {
        id: row.id, certificate: row.certificate, status: item.status,
        operator: '复核组', note: '概览演练种子：' + (item.core ? '重叠核心凭据 ' + item.core : item.status),
      });
      row = done.result;
    }
    created.push({ ...item, id: row.id, certificate: row.certificate, status: row.status });
  }
  const byCore = Object.fromEntries(created.filter(row => row.core).map(row => [row.core, row]));
  return {
    created,
    coreA: byCore.A,
    coreB: byCore.B,
    reserved: created[4],
    cancelled: created[5],
    purpose: created[6],
    clock: clock(),
  };
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  const { openJournal } = await import('../journal/store.js');
  const filename = process.env.COUNTY_DB ?? 'var/county.sqlite3';
  const store = openJournal(filename);
  try {
    const result = seedOverview(store);
    console.log(JSON.stringify({ file: filename, rows: result.created.map(row => ({
      id: row.id, merchant: row.merchant, status: row.status, certificate: row.certificate })) }, null, 2));
  } finally {
    store.close();
  }
}
