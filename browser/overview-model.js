// 还款概览的纯计算：月份区间、按凭据汇总、风险标记与缺口判定。
// 不依赖 DOM，Node 测试与浏览器视图共用同一套口径。

export const RISK_REASONS = ['pool', 'expired', 'purpose', 'annual-cap'];

export function shiftMonth(month, count) {
  const [year, part] = month.split('-').map(Number);
  const index = year * 12 + part - 1 + count;
  return Math.floor(index / 12) + '-' + String(index % 12 + 1).padStart(2, '0');
}

export function monthRange(from, to) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(from) || !/^20\d\d-(0[1-9]|1[0-2])$/.test(to)) return [];
  const start = Number(from.slice(0, 4)) * 12 + Number(from.slice(5)) - 1;
  const end = Number(to.slice(0, 4)) * 12 + Number(to.slice(5)) - 1;
  if (end < start) return [];
  const months = [];
  for (let index = start; index <= end; index++) {
    months.push(Math.floor(index / 12) + '-' + String(index % 12 + 1).padStart(2, '0'));
  }
  return months;
}

export function spanMonths(first, term) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(first) || !Number.isInteger(term) || term <= 0) return [];
  return monthRange(first, shiftMonth(first, term - 1));
}

export function isRiskRow(row) {
  return Boolean(row && row.reason && row.reason !== 'applied');
}

function sumRows(rows, key) {
  return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
}

// evidence: Map<id, { state: 'loading'|'ok'|'error', data?, error? }>
// meta:    Map<id, { first, term, status }>
// selected: Iterable<id>，调用方保证只放已确认凭据。
export function buildBoard({ range, selected, evidence, meta }) {
  const ids = [...selected];
  const loadingIds = ids.filter(id => evidence.get(id)?.state === 'loading');
  const failedIds = ids.filter(id => evidence.get(id)?.state === 'error');
  const readyIds = ids.filter(id => evidence.get(id)?.state === 'ok');
  const complete = ids.length > 0 && loadingIds.length === 0 && failedIds.length === 0;

  const rows = range.map(month => {
    const contributions = [];
    const missing = [];
    const pending = [];
    for (const id of ids) {
      const item = evidence.get(id);
      if (item?.state === 'ok') {
        const row = item.data.months.find(line => line.month === month);
        if (row) contributions.push({ id, row });
        continue;
      }
      const span = spanMonths(meta.get(id)?.first, meta.get(id)?.term);
      if (span.includes(month)) {
        if (item?.state === 'error') missing.push(id);
        else pending.push(id);
      }
    }
    return {
      month,
      contributions,
      missing,
      pending,
      gross: sumRows(contributions.map(c => c.row), 'gross'),
      principal: sumRows(contributions.map(c => c.row), 'principal'),
      interest: sumRows(contributions.map(c => c.row), 'interest'),
      servicing: sumRows(contributions.map(c => c.row), 'servicing'),
      offset: sumRows(contributions.map(c => c.row), 'offset'),
      net: sumRows(contributions.map(c => c.row), 'net'),
      want: sumRows(contributions.map(c => c.row), 'want'),
      risks: contributions.filter(c => isRiskRow(c.row)).map(c =>
        ({ id: c.id, reason: c.row.reason, offset: c.row.offset, want: c.row.want })),
      complete: missing.length === 0 && pending.length === 0,
    };
  });

  const knownRows = rows.filter(row => row.contributions.length > 0);
  const peak = knownRows.reduce((best, row) => (!best || row.net > best.net ? row : best), null);
  const firstRisk = rows.find(row => row.risks.length > 0) ?? null;
  const totals = rows.reduce((acc, row) => ({
    gross: acc.gross + row.gross, principal: acc.principal + row.principal,
    interest: acc.interest + row.interest, servicing: acc.servicing + row.servicing,
    offset: acc.offset + row.offset, net: acc.net + row.net, want: acc.want + row.want,
  }), { gross: 0, principal: 0, interest: 0, servicing: 0, offset: 0, net: 0, want: 0 });

  return { rows, totals, peak, firstRisk, complete, loadingIds, failedIds, readyIds };
}

// 某月证据卡片的可信状态：已读凭据逐期行可核对；失败/加载中的入选凭据给出缺口。
export function monthEvidence({ month, selected, evidence, meta }) {
  const cards = [];
  const gaps = [];
  for (const id of [...selected]) {
    const item = evidence.get(id);
    if (item?.state === 'ok') {
      const row = item.data.months.find(line => line.month === month);
      if (row) cards.push({ id, data: item.data, row });
      else cards.push({ id, data: item.data, row: null });
    } else {
      const span = spanMonths(meta.get(id)?.first, meta.get(id)?.term);
      const inSpan = span.includes(month);
      if (inSpan) gaps.push({ id, state: item?.state ?? 'loading', message: item?.error?.message ?? '' });
    }
  }
  return { cards, gaps };
}
