import { quote } from '../settlement/subsidy.js';

// 验收场景：同一门店名下两张完全重叠的 24 期已确认凭据（2028-12 ~ 2030-11）。
// 第一张先签发，第二张按包含第一张确认贴息的年度池重新冻结，于是在 2029-02
// 出现“部分抵扣且年度池不足”，2029-03/04 出现年度额度不足零抵扣；
// 2029-05 起两张都因政策到期零抵扣。另备用途不符、预留待办、已释放三类凭据，
// 用于核对状态边界与同名门店的凭据区分。
export const STORE_NAME = '双溪口杂货铺';
export const COUNTY_ID = 'brook';
export const FOCUS_RANGE = { start: '2028-12', end: '2029-05' };

export const FOCUS_APPLICATION = {
  county: COUNTY_ID, product: 'evenly', policy: 'reopen', use: 'upgrade',
  first: '2028-12', term: 24, amount: 12000000,
};

const CAST = [
  { key: 'ov-seed-01', request: 'ov-seed-01-reserve', merchant: STORE_NAME,
    app: FOCUS_APPLICATION, operator: '经办阿岚', confirm: { key: 'ov-seed-01-confirm', status: 'confirmed', operator: '复核卫工', note: '两张重叠凭据之一，冻结确认' } },
  { key: 'ov-seed-02', request: 'ov-seed-02-reserve', merchant: STORE_NAME,
    app: FOCUS_APPLICATION, operator: '经办阿岚', confirm: { key: 'ov-seed-02-confirm', status: 'confirmed', operator: '复核卫工', note: '同月重叠的第二笔承诺，冻结确认' } },
  { key: 'ov-seed-03', request: 'ov-seed-03-reserve', merchant: STORE_NAME,
    app: { county: COUNTY_ID, product: 'evenly', policy: 'reopen', use: 'seasonal',
      first: '2028-06', term: 12, amount: 6000000 },
    operator: '经办小禾', confirm: { key: 'ov-seed-03-confirm', status: 'confirmed', operator: '复核卫工', note: '用途不符样例' } },
  { key: 'ov-seed-04', request: 'ov-seed-04-reserve', merchant: STORE_NAME,
    app: { county: COUNTY_ID, product: 'seasonal', policy: 'stock', use: 'seasonal',
      first: '2028-03', term: 12, amount: 12000000 },
    operator: '经办阿岚', confirm: null },
  { key: 'ov-seed-05', request: 'ov-seed-05-reserve', merchant: STORE_NAME,
    app: { county: COUNTY_ID, product: 'evenly', policy: 'reopen', use: 'upgrade',
      first: '2028-01', term: 6, amount: 2000000 },
    operator: '经办小禾', confirm: { key: 'ov-seed-05-release', status: 'cancelled', operator: '复核卫工', note: '放弃办理，释放额度，旧链接保留' } },
];

export function seedOverview(store) {
  const ids = {};
  for (const item of CAST) {
    const preview = quote(store.snapshot(), item.app);
    const reserved = store.perform('reserve', item.request, {
      application: preview.flow.app, stamp: preview.stamp,
      merchant: item.merchant, operator: item.operator,
    });
    const id = reserved.result.id;
    ids[item.key] = id;
    if (item.confirm) {
      const row = store.snapshot().quotes[id - 1];
      store.perform('conclude', item.confirm.key, {
        id, certificate: row.certificate, status: item.confirm.status,
        operator: item.confirm.operator, note: item.confirm.note,
      });
    }
  }
  return {
    storeName: STORE_NAME, county: COUNTY_ID, range: FOCUS_RANGE,
    ids: { focusA: ids['ov-seed-01'], focusB: ids['ov-seed-02'], purpose: ids['ov-seed-03'],
      reserved: ids['ov-seed-04'], released: ids['ov-seed-05'] },
  };
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  const { resolve } = await import('node:path');
  const { openJournal } = await import('../journal/store.js');
  const db = process.argv[2] ?? 'var/county.sqlite3';
  const store = openJournal(resolve(db), () => new Date('2026-12-10T10:00:00.000Z'));
  try {
    console.log(JSON.stringify(seedOverview(store), null, 2));
  } finally {
    store.close();
  }
}
