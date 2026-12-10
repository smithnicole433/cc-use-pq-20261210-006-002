import { h, head, label, link, money, pick, statusNames, reasons, table } from './widgets.js';
import { combineMonths, firstShortfall, peakMonth } from '../terms/overview.js';

const reasonLabel = code => reasons[code] ?? code;

function reasonDetail(item, app) {
  switch (item.reason) {
    case 'applied':
      return '政策口径可抵 ' + money(item.allow) + '，实际到账 ' + money(item.offset) + '，本期足额。';
    case 'pool':
      return item.offset === 0
        ? '县域年度额度不足、池子已无余额，本期贴息为 0（年度额度不足零抵扣）。'
        : '年度额度不足：政策口径可抵 ' + money(item.allow) + '，池内仅到账 ' + money(item.offset) +
          '，少到账 ' + money(item.gap) + '；部分抵扣且额度不足，需要追查。';
    case 'annual-cap':
      return '该政策单笔年度上限为 ' + money(app?.annualCap ?? 0) + '，本年度已用满，本期贴息为 0。';
    case 'expired':
      return '政策有效期截止 ' + (app?.policyEnd ?? '—') + '，本期已超政策期，贴息为 0（政策到期零抵扣）。';
    case 'purpose':
      return '资金用途或期数不在「' + (app?.policyTitle ?? '该政策') + '」适用范围，本期贴息为 0（用途不符零抵扣）。';
    default:
      return reasonLabel(item.reason);
  }
}

const badge = status => h('span', { class: 'badge badge-' + status, 'data-cert-status': status }, statusNames[status]);

export async function render({ query, read, live }) {
  const filters = {
    county: query.get('county') ?? '',
    store: query.get('store') ?? '',
    start: query.get('start') || '2027-01',
    end: query.get('end') || '2030-12',
  };
  const selectedMonth = { value: query.get('month') ?? '' };
  const idParam = new Set((query.get('ids') ?? '').split(',').map(Number)
    .filter(value => Number.isInteger(value) && value > 0));

  const meta = await read('overview-candidates', {});
  if (!live()) return [];
  const candidates = meta.candidates;
  const selected = new Set([...idParam].filter(id => candidates.some(item => item.id === id)));
  const reads = new Map();
  const seq = new Map();

  const countyPick = pick('county', [['', '全部县域'], ...meta.counties.map(item => [item.id, item.title])], filters.county);
  const storePick = pick('store', [['', '全部门店（在下方逐张勾选凭据）'],
    ...meta.stores.map(item => [item.merchant, item.merchant + '（' + item.countyTitle + '）'])], filters.store);
  const startInput = h('input', { type: 'month', value: filters.start, min: '2027-01', max: '2030-12', required: true });
  const endInput = h('input', { type: 'month', value: filters.end, min: '2027-01', max: '2030-12', required: true });

  const selectionLine = h('p', { class: 'muted selection-line', 'data-selection-summary': '' });
  const certListZone = h('div', { class: 'cert-list', 'data-cert-list': '' });
  const summaryZone = h('section', { class: 'card summary-card', 'data-zone': 'summary', 'data-overview-state': 'loading' });
  const tableZone = h('div', { 'data-zone': 'table' });
  const evidenceZone = h('section', { class: 'card evidence-zone', 'data-zone': 'evidence',
    'aria-live': 'polite', 'aria-label': '单月凭据查证' });

  function candidate(id) { return candidates.find(item => item.id === id); }
  function bumpSeq(id) { const next = (seq.get(id) ?? 0) + 1; seq.set(id, next); return next; }
  function readEntries() {
    return [...selected].map(id => reads.get(id)).filter(row => row?.state === 'ok').map(row => row.data);
  }
  function failedIds() { return [...selected].filter(id => reads.get(id)?.state === 'error'); }
  function loadingIds() { return [...selected].filter(id => { const row = reads.get(id); return !row || row.state === 'loading'; }); }

  function writeUrl() {
    const params = new URLSearchParams(location.search);
    params.set('view', 'overview');
    if (filters.county) params.set('county', filters.county); else params.delete('county');
    if (filters.store) params.set('store', filters.store); else params.delete('store');
    params.set('start', filters.start);
    params.set('end', filters.end);
    if (selected.size) params.set('ids', [...selected].sort((a, b) => a - b).join(','));
    else params.delete('ids');
    if (selectedMonth.value) params.set('month', selectedMonth.value);
    else params.delete('month');
    history.replaceState(null, '', '/?' + params.toString());
  }

  function ensureLoad(id) {
    const token = bumpSeq(id);
    reads.set(id, { state: 'loading' });
    renderSummary();
    read('overview-series', { id, start: filters.start, end: filters.end })
      .then(data => {
        if (!live() || seq.get(id) !== token || !selected.has(id)) return;
        reads.set(id, { state: 'ok', data });
        renderSummary();
      })
      .catch(error => {
        if (!live() || seq.get(id) !== token || !selected.has(id)) return;
        reads.set(id, { state: 'error', error });
        renderSummary();
      });
  }

  function visibleCandidates() {
    return candidates.filter(item =>
      (!filters.county || item.county === filters.county) &&
      (!filters.store || item.merchant === filters.store));
  }

  function renderCertList() {
    certListZone.replaceChildren();
    const visible = visibleCandidates();
    if (!visible.length) {
      certListZone.append(h('p', { class: 'muted' }, '当前门店/县域筛选下没有凭据，可放宽筛选后再勾选。'));
      return;
    }
    for (const item of visible) {
      const checkbox = h('input', { type: 'checkbox', 'data-cert-check': String(item.id),
        'aria-label': '纳入凭据 #' + item.id + ' ' + item.merchant + ' ' + statusNames[item.status],
        checked: selected.has(item.id) });
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) { selected.add(item.id); ensureLoad(item.id); }
        else { selected.delete(item.id); bumpSeq(item.id); reads.delete(item.id); renderSummary(); }
        writeUrl();
      });
      certListZone.append(h('div', { class: 'cert-row', 'data-cert-row': String(item.id), 'data-status': item.status },
        checkbox,
        h('div', { class: 'cert-main' },
          h('p', { class: 'cert-title' }, h('strong', {}, '#' + item.id), ' ' + item.merchant, badge(item.status)),
          h('p', { class: 'cert-meta muted' }, item.countyTitle + ' · ' + item.productTitle + ' · ' +
            item.policyTitle + '（' + item.useTitle + '）· 首期 ' + item.first + ' · ' + item.term +
            ' 期 · 凭据号 ' + item.certificate.slice(0, 16) + '…'),
          h('p', { class: 'cert-totals muted' }, '全期贴息 ' + money(item.offset) + ' · 全期净还款 ' + money(item.paid))),
        h('a', { class: 'cert-oldlink', href: '/?view=history&id=' + item.id, 'data-old-link': '' }, '旧链接查验')));
    }
  }

  function renderSelectionLine() {
    const confirmed = [...selected].filter(id => candidate(id)?.status === 'confirmed').length;
    const reference = selected.size - confirmed;
    selectionLine.textContent = '已选定 ' + selected.size + ' 张凭据：已确认 ' + confirmed + ' 张进入合计' +
      (reference ? '；参照 ' + reference + ' 张（预留/已释放，不计入确认合计）' : '') + '。';
  }

  function renderGap(failed) {
    const okIds = [...selected].filter(id => reads.get(id)?.state === 'ok');
    return h('div', { class: 'gap-banner', role: 'alert', 'data-gap': failed.join(',') },
      h('p', { class: 'gap-title' }, '有入选凭据暂时读不到，不能把缺失当期当作还款为零：'),
      h('ul', { 'data-gap-list': '' }, ...failed.map(id => {
        const item = candidate(id);
        return h('li', { 'data-gap-cert': String(id) },
          '凭据 #' + id + (item ? '（' + item.merchant + ' · ' + item.countyTitle +
            ' · 凭据号 ' + item.certificate.slice(0, 12) + '…）' : '') +
          ' 读取失败：' + (reads.get(id)?.error?.message || '暂时无法读取'));
      })),
      h('p', { 'data-read-ok': okIds.join(',') || null },
        okIds.length ? '当前可辨认、可采信的已读依据：' + okIds.map(id => '#' + id).join('、') + '。'
          : '目前没有任何已读到的凭据依据。'));
  }

  function renderTable(rows, complete, failed) {
    tableZone.replaceChildren();
    const card = h('section', { class: 'card', 'data-month-card': '' }, h('h2', {}, '月份净还款合计'));
    if (!rows.length) {
      card.append(h('p', { class: 'muted' }, '所选区间内没有已读到的还款月份。'));
      tableZone.append(card);
      return;
    }
    const trs = rows.map(row => h('tr', { 'data-month-row': row.month, class: row.risk ? 'risk-row' : '',
      'data-partial': complete ? null : 'true' },
      h('td', { class: 'month-cell' }, row.month,
        row.risk ? h('span', { class: 'risk-dot', title: '存在贴息未足额期次', 'aria-label': '风险月份' }, '●') : null),
      h('td', { class: 'num', 'data-total-net': String(row.confirmedNet) }, money(row.confirmedNet)),
      h('td', { class: 'num' }, money(row.confirmedOffset)),
      h('td', { class: 'num' }, money(row.confirmedGross)),
      h('td', { class: 'reason-cell' }, row.riskReasons.length
        ? row.riskReasons.map(code => h('span', { class: 'reason-tag reason-' + code, 'data-reason': code }, reasonLabel(code))).flat()
        : h('span', { class: 'ok-text' }, '全部足额')),
      h('td', {}, h('button', { type: 'button', class: 'month-open', 'data-open-month': row.month,
        'aria-pressed': selectedMonth.value === row.month ? 'true' : 'false',
        onclick: () => { selectedMonth.value = row.month; writeUrl(); renderSummary(); } },
        '查证 ' + row.month))));
    card.append(table(['月份', '已确认净还款合计', '贴息到账', '原应还合计', '抵扣归因', '单月查证'], trs));
    if (!complete) {
      card.append(h('p', { class: 'warning table-gap-note', 'data-table-gap': failed.join(',') },
        '合计仅按已读到的凭据计算；缺失 ' + failed.map(id => '#' + id).join('、') + ' 未按零计入，月份可能不完整。'));
    }
    tableZone.append(card);
  }

  function amountItem(labelText, value, attrs = {}) {
    return h('div', { class: 'amount-item' }, h('span', { class: 'amount-label' }, labelText),
      h('strong', { class: 'amount-value', ...attrs }, money(value)));
  }

  function renderEvidence(rows) {
    evidenceZone.replaceChildren(h('h2', {}, '单月凭据查证'));
    evidenceZone.removeAttribute('data-evidence-month');
    const month = selectedMonth.value;
    if (!month) {
      evidenceZone.append(h('p', { class: 'muted' }, '点击月份行的“查证 YYYY-MM”，打开贡献到该月的每张凭据及其对应期次。'));
      return;
    }
    const monthRow = rows.find(row => row.month === month);
    evidenceZone.setAttribute('data-evidence-month', month);
    evidenceZone.append(h('p', { class: 'evidence-month-line', 'data-evidence-month-head': month },
      '月份 ', h('strong', {}, month),
      monthRow ? ' · 已确认净还款合计 ' + money(monthRow.confirmedNet) + '（' + monthRow.confirmedCount + ' 笔）' : ''));
    if (!monthRow || !monthRow.contributions.length) {
      evidenceZone.append(h('p', { class: 'muted' }, '当前已读凭据在该月没有期次；若有读取缺口请先补读。'));
      return;
    }
    for (const item of monthRow.contributions) {
      const entry = readEntries().find(data => data.id === item.id);
      const app = entry?.app;
      evidenceZone.append(h('section', { class: 'evidence-card', 'data-evidence-cert': String(item.id),
        'data-evidence-month': month, 'data-evidence-reason': item.reason, 'data-counted': item.counted ? 'true' : 'false' },
        h('div', { class: 'evidence-head' },
          h('h3', {}, '#' + item.id + ' ' + item.merchant), badge(item.status),
          h('span', { class: 'counted-tag ' + (item.counted ? 'counted-yes' : 'counted-no'), 'data-counted-tag': '' },
            item.counted ? '计入已确认合计' : '不计入确认合计（' + statusNames[item.status] + '）')),
        h('p', { class: 'hash evidence-cert', 'data-certificate': item.certificate }, '凭据号 ' + item.certificate),
        h('p', { class: 'evidence-period' }, '对应期次：第 ',
          h('strong', { 'data-evidence-at': String(item.at) }, String(item.at)),
          ' 期 / 共 ' + (app?.term ?? '?') + ' 期 · ' + item.month +
          (app ? ' · ' + app.countyTitle + ' · ' + app.productTitle + ' · ' + app.policyTitle + ' · ' + app.useTitle : '')),
        h('div', { class: 'amount-grid' },
          amountItem('原应还金额（本金+利息+服务费）', item.gross, { 'data-evidence-gross': String(item.gross) }),
          amountItem('归还本金', item.principal), amountItem('利息', item.interest),
          amountItem('服务费', item.servicing),
          amountItem('贴息到账', item.offset, { 'data-evidence-offset': String(item.offset) }),
          amountItem('贴息后净还款', item.net, { 'data-evidence-net': String(item.net) })),
        h('p', { class: 'reason-line', 'data-evidence-reason-line': '' },
          '抵扣原因：', h('strong', { 'data-evidence-reason-text': item.reason }, reasonLabel(item.reason)),
          ' — ' + reasonDetail(item, app)),
        h('nav', { class: 'evidence-links' },
          link('打开 #' + item.id + ' 凭据原页（旧链接，可查曲线与 CSV）',
            { view: 'history', id: item.id, year: item.month.slice(0, 4), at: item.month }))));
    }
    const failed = failedIds();
    if (failed.length) {
      evidenceZone.append(h('p', { class: 'warning', 'data-evidence-gap': failed.join(',') },
        '缺失凭据 ' + failed.map(id => '#' + id).join('、') + ' 无法在本月核对；以上卡片仅来自已读依据。'));
    }
  }

  function renderSummary() {
    renderSelectionLine();
    const failed = failedIds();
    const loading = loadingIds();
    const complete = failed.length === 0 && loading.length === 0;
    const entries = readEntries();
    const rows = combineMonths(entries);
    summaryZone.dataset.overviewState = !selected.size ? 'empty' : complete ? 'complete' : 'incomplete';
    summaryZone.replaceChildren(h('h2', {}, '核对结论'));
    if (!selected.size) {
      summaryZone.append(h('p', { class: 'muted' }, '请在下方凭据清单勾选；两张已确认凭据都勾选后，同月合计会同时包含两个还款承诺。'));
      tableZone.replaceChildren();
      renderEvidence([]);
      return;
    }
    if (failed.length) summaryZone.append(renderGap(failed));
    const peak = peakMonth(rows);
    const risk = firstShortfall(rows);

    const peakBlock = h('div', { class: 'finding', 'data-peak': '' });
    if (peak && complete) {
      peakBlock.setAttribute('data-peak-state', 'complete');
      peakBlock.append(
        h('p', { class: 'finding-label' }, '最高净还款月（所选已确认凭据合计）'),
        h('p', { class: 'finding-value' }, h('strong', { 'data-peak-month': peak.month }, peak.month), ' · ',
          h('span', { 'data-peak-total': String(peak.confirmedNet), 'data-total-net': String(peak.confirmedNet) }, money(peak.confirmedNet))),
        h('p', { class: 'muted' }, '当月 ' + peak.confirmedCount + ' 张已确认凭据同时还款，合计包含全部承诺。'));
    } else if (peak) {
      peakBlock.setAttribute('data-peak-state', 'incomplete');
      peakBlock.append(
        h('p', { class: 'finding-label' }, '已读凭据中的最高净还款月（非完整结论）'),
        h('p', { class: 'finding-value provisional' },
          h('strong', { 'data-peak-provisional-month': peak.month }, peak.month), ' · ',
          h('span', { 'data-peak-provisional-total': String(peak.confirmedNet) }, money(peak.confirmedNet))),
        h('p', { class: 'warning' }, failed.length
          ? '尚有 ' + failed.length + ' 张入选凭据未读到，缺失笔不能按零处理；补读前不能给出看似完整的最高还款月。'
          : '凭据期次仍在读取，结论暂未定稿。'));
    } else {
      peakBlock.setAttribute('data-peak-state', 'missing');
      peakBlock.append(h('p', { class: 'finding-label' }, '最高净还款月'),
        h('p', { class: 'warning', 'data-peak-missing': failed.join(',') },
          '入选凭据均未读到，无法确定最高净还款月；请先排除读取缺口。'));
    }

    const riskBlock = h('div', { class: 'finding', 'data-risk': '' });
    if (risk) {
      const first = risk.contributions[0];
      riskBlock.setAttribute('data-risk-state', 'found');
      riskBlock.append(
        h('p', { class: 'finding-label' }, '本来能抵的贴息未足额起点'),
        h('p', { class: 'finding-value' }, h('strong', { 'data-risk-from': risk.month }, risk.month), ' · ',
          h('span', {}, '#' + first.id + ' 第 ' + first.at + ' 期（' + reasonLabel(first.reason) + '）')),
        h('ul', { class: 'risk-hits', 'data-risk-hits': '' }, ...risk.contributions.map(item =>
          h('li', { 'data-risk-hit': item.id + ':' + item.month },
            '#' + item.id + ' ' + item.merchant + ' 第 ' + item.at + ' 期：' + reasonLabel(item.reason) +
            (item.reason === 'pool' ? '（可抵 ' + money(item.allow) + '，到账 ' + money(item.offset) + '）' : '')))));
    } else if (complete) {
      riskBlock.setAttribute('data-risk-state', 'none');
      riskBlock.append(h('p', { class: 'finding-label' }, '贴息足额情况'),
        h('p', {}, '所选已确认凭据在 ' + filters.start + ' 至 ' + filters.end + ' 区间内各期贴息均按规则足额到账。'));
    } else {
      riskBlock.setAttribute('data-risk-state', 'pending');
      riskBlock.append(h('p', { class: 'finding-label' }, '贴息缺口排查'),
        h('p', { class: 'muted' }, '等待凭据读取完成后定位最早未足额期次。'));
    }
    summaryZone.append(h('div', { class: 'findings-grid' }, peakBlock, riskBlock), selectionLine);
    renderTable(rows, complete, failed);
    renderEvidence(rows);
  }

  const filterForm = h('form', { class: 'overview-filter', onsubmit: event => {
    event.preventDefault();
    filters.county = countyPick.value;
    filters.store = storePick.value;
    filters.start = startInput.value;
    filters.end = endInput.value;
    selectedMonth.value = '';
    writeUrl();
    renderCertList();
    for (const id of selected) ensureLoad(id);
    renderSummary();
  } },
    h('div', { class: 'pair' }, label('县域', countyPick), label('门店名称', storePick)),
    h('div', { class: 'pair month-pair' }, label('起始月份', startInput), label('截止月份', endInput)),
    h('button', { type: 'submit' }, '应用门店与区间'));

  renderCertList();
  for (const id of selected) ensureLoad(id);
  renderSummary();
  writeUrl();

  return [
    head('还款概览', '按具体门店与月份区间核对多笔融资：最高净还款月、贴息未足额起点与同月逐笔出处。'),
    h('section', { class: 'card', 'data-filter-card': '' }, filterForm),
    h('section', { class: 'card', 'data-credential-picker': '' },
      h('h2', {}, '选定纳入比较的凭据'),
      h('p', { class: 'muted' }, '同名门店按凭据编号、县域、条款与凭据号区分。勾选后逐张读取区间期次；只有已确认凭据进入已确认净还款合计，预留安排只作待办，已释放凭据仍可经旧链接查验。'),
      selectionLine, certListZone),
    summaryZone, tableZone, evidenceZone,
  ];
}
