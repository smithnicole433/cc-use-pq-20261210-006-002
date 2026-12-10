import { county, policy, product } from './catalog.js';
import { rounded } from './checks.js';

// 还款概览的纯领域模型：候选凭据、冻结期次的可读投影、多凭据同月合并。
// 浏览器与服务端共用，不依赖 Node API，便于逐笔核对与单测。

export function monthKey(value) {
  return typeof value === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(value) ? value : null;
}

export function inRange(month, start, end) {
  return (!start || month >= start) && (!end || month <= end);
}

const REASON_ORDER = ['applied', 'pool', 'annual-cap', 'expired', 'purpose'];

// 凭据冻结时贴息按当时年度池逐期入账；这里用冻结的 offset 累积重算“政策口径本可抵”
// 的上限 allow，用于区分“政策上限”与“县域年度池实际到账”。不修改冻结凭据。
export function withAllowance(row) {
  const rule = policy(row.flow.app.policy);
  const used = {};
  return row.flow.months.map(line => {
    const year = line.month.slice(0, 4);
    const current = used[year] ?? 0;
    const potential = rounded(line.interest, rule.monthlyRate, 10000);
    const cap = Math.max(0, Math.min(potential, rule.monthlyCap, rule.annualCap - current));
    used[year] = current + (line.offset ?? 0);
    return { ...line, allow: cap };
  });
}

export function periodView(line) {
  return {
    at: line.at, month: line.month,
    principal: line.principal, interest: line.interest, servicing: line.servicing,
    gross: line.gross, offset: line.offset ?? 0, net: line.net,
    reason: line.reason, allow: line.allow ?? 0,
  };
}

export function appView(app) {
  const rule = policy(app.policy);
  const kind = product(app.product);
  const region = county(app.county);
  return {
    product: app.product, productTitle: kind.title,
    county: app.county, countyTitle: region.title,
    policy: app.policy, policyTitle: rule.title, policyEnd: rule.end,
    monthlyRate: rule.monthlyRate, monthlyCap: rule.monthlyCap, annualCap: rule.annualCap,
    use: app.use, useTitle: ({ upgrade: '门店设备更新', opening: '新开门店', seasonal: '节令备货' })[app.use] ?? app.use,
    first: app.first, term: app.term, amount: app.amount,
  };
}

export function candidateView(row) {
  const app = appView(row.flow.app);
  return {
    id: row.id, merchant: row.merchant, status: row.status, certificate: row.certificate,
    at: row.at, operator: row.operator,
    county: app.county, countyTitle: app.countyTitle,
    product: app.product, productTitle: app.productTitle,
    policy: app.policy, policyTitle: app.policyTitle, policyEnd: app.policyEnd,
    use: app.use, useTitle: app.useTitle,
    first: app.first, term: app.term, monthCount: row.flow.months.length,
    offset: row.total.offset, paid: row.total.paid,
  };
}

export function seriesView(row, start, end) {
  const app = appView(row.flow.app);
  const periods = withAllowance(row)
    .filter(line => inRange(line.month, start, end))
    .map(periodView);
  return {
    id: row.id, merchant: row.merchant, status: row.status, certificate: row.certificate,
    at: row.at, operator: row.operator, app,
    range: { start: start ?? periods[0]?.month ?? null, end: end ?? periods.at(-1)?.month ?? null },
    periods,
  };
}

export function isShortfall(period) {
  return period.reason !== 'applied' || period.offset < period.allow;
}

// 把若干张已读到的凭据期次按月份合并。只有 confirmed 凭据进入确认合计；
// reserved/cancelled 仍出现在 contributions 里供查证，但 counted=false。
export function combineMonths(entries) {
  const map = new Map();
  for (const entry of entries) {
    const counted = entry.status === 'confirmed';
    for (const period of entry.periods ?? []) {
      let monthRow = map.get(period.month);
      if (!monthRow) {
        monthRow = { month: period.month, principal: 0, interest: 0, servicing: 0,
          gross: 0, offset: 0, net: 0, confirmedGross: 0, confirmedOffset: 0,
          confirmedNet: 0, contributionCount: 0, confirmedCount: 0, contributions: [] };
        map.set(period.month, monthRow);
      }
      monthRow.principal += period.principal;
      monthRow.interest += period.interest;
      monthRow.servicing += period.servicing;
      monthRow.gross += period.gross;
      monthRow.offset += period.offset;
      monthRow.net += period.net;
      const contribution = {
        id: entry.id, certificate: entry.certificate, merchant: entry.merchant,
        status: entry.status, counted, ...period,
        shortfall: isShortfall(period),
        gap: Math.max(0, period.allow - period.offset),
      };
      monthRow.contributions.push(contribution);
      monthRow.contributionCount++;
      if (counted) {
        monthRow.confirmedGross += period.gross;
        monthRow.confirmedOffset += period.offset;
        monthRow.confirmedNet += period.net;
        monthRow.confirmedCount++;
      }
    }
  }
  const rows = [...map.values()].sort((a, b) => a.month < b.month ? -1 : a.month > b.month ? 1 : 0);
  for (const row of rows) {
    row.contributions.sort((a, b) => a.id - b.id || a.at - b.at);
    row.risk = row.contributions.some(item => item.counted && item.shortfall);
    row.riskReasons = [...new Set(row.contributions.filter(item => item.counted && item.shortfall)
      .map(item => item.reason))].sort((a, b) => REASON_ORDER.indexOf(a) - REASON_ORDER.indexOf(b));
  }
  return rows;
}

// 最高净还款月：严格更大才替换，并列时保留更早月份（与单凭据曲线口径一致）。
export function peakMonth(rows, field = 'confirmedNet') {
  return rows.reduce((best, row) => (best === null || row[field] > best[field] ? row : best), null);
}

// 最早出现“本可抵却未足额”的月份及其贡献期次。
export function firstShortfall(rows) {
  for (const row of rows) {
    const hits = row.contributions.filter(item => item.counted && item.shortfall);
    if (hits.length) return { month: row.month, contributions: hits };
  }
  return null;
}

export function storeKey(countyId, merchant) {
  return countyId + '\u0000' + merchant;
}
