import { policy } from '../terms/catalog.js';
import { rounded } from '../terms/checks.js';
import { verifyDecision } from '../settlement/decisions.js';

// 还款概览的只读模型：每张凭据独立给出冻结的逐期依据。
// want 是按凭据自身贴息口径（月率、月上限、单笔年度上限）推得、
// 尚未扣减县域年度池时本期最多可抵的贴息，用来和实抵 offset 对照。
export function overviewSeries(row) {
  verifyDecision(row);
  const app = row.flow.app;
  const rule = policy(app.policy);
  const usedAnnual = {};
  const months = row.flow.months.map(line => {
    const year = line.month.slice(0, 4);
    const current = usedAnnual[year] ?? 0;
    const potential = rounded(line.interest, rule.monthlyRate, 10000);
    const accepted = rule.uses.includes(app.use) && app.term >= rule.minTerm;
    const eligible = accepted && line.month <= rule.end;
    const want = eligible
      ? Math.max(0, Math.min(potential, rule.monthlyCap, rule.annualCap - current))
      : 0;
    usedAnnual[year] = current + line.offset;
    return {
      month: line.month,
      period: line.at,
      principal: line.principal,
      interest: line.interest,
      servicing: line.servicing,
      gross: line.gross,
      offset: line.offset,
      net: line.net,
      reason: line.reason,
      want,
    };
  });
  return {
    id: row.id,
    merchant: row.merchant,
    county: app.county,
    status: row.status,
    certificate: row.certificate,
    operator: row.operator,
    at: row.at,
    app: { product: app.product, policy: app.policy, use: app.use,
      first: app.first, term: app.term, amount: app.amount },
    totalOffset: row.total.offset,
    months,
  };
}
