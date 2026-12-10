import { directory } from '../terms/catalog.js';
import { must } from '../terms/checks.js';
import { candidateView, seriesView } from '../terms/overview.js';
import { atNumber, verifyDecision } from './decisions.js';

// 概览候选凭据：同一门店名可能对应多张凭据，因此逐张返回编号、县域、状态、
// 条款与凭据号，供复核人明确勾选；不按门店名合并成一行。
export function overviewCandidates(state, region) {
  if (region) must(directory().counties.some(item => item.id === region), 'county', '县域无效');
  const candidates = state.quotes
    .filter(row => !region || row.flow.app.county === region)
    .map(candidateView)
    .toReversed();
  const stores = new Map();
  for (const candidate of candidates) {
    const key = candidate.county + '\u0000' + candidate.merchant;
    const existing = stores.get(key);
    if (existing) existing.ids.push(candidate.id);
    else stores.set(key, { merchant: candidate.merchant, county: candidate.county,
      countyTitle: candidate.countyTitle, ids: [candidate.id] });
  }
  return {
    revision: state.revision,
    counties: directory().counties.map(item => ({ id: item.id, title: item.title })),
    stores: [...stores.values()],
    candidates,
  };
}

// 单张凭据的区间期次。逐张请求便于某张凭据暂时读不到时单独揭示缺口，
// 也让旧链接（/api/statement 与 history 页）继续按原凭据查验。
export function overviewSeries(state, id, start, end) {
  const row = atNumber(state, id);
  verifyDecision(row);
  return seriesView(row, start, end);
}
