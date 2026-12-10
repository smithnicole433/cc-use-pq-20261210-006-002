import { h, head, label, link, money, reasons } from './widgets.js';
import { loadDirectory } from './api.js';
import { buildBoard, monthEvidence, monthRange } from './overview-model.js';

const riskClass = {
  pool: 'risk-pool', expired: 'risk-expired', purpose: 'risk-purpose', 'annual-cap': 'risk-cap',
};
const riskHint = {
  pool: '县域年度池额度不足',
  expired: '政策到期后不再贴息',
  purpose: '用途或期数不符合口径',
  'annual-cap': '达到凭据单笔年度上限',
};

function shortReason(risk) {
  if (risk.reason === 'pool' && risk.offset > 0) return reasons.pool + '·部分抵扣';
  return reasons[risk.reason] ?? risk.reason;
}

export async function render({ query, read, live }) {
  const state = {
    county: query.get('county') ?? '',
    store: query.get('store') ?? '',
    from: query.get('from') || '2027-01',
    to: query.get('to') || '2029-12',
    selected: new Set((query.get('ids') || '').split(',').map(value => Number(value)).filter(Number.isInteger)),
    month: query.get('month') || null,
    riskOnly: false,
  };
  const evidence = new Map(); // id -> { state: 'loading'|'ok'|'error', data?, error? }
  const meta = new Map();    // id -> /api/list 行
  let rows = [];
  let directory = null;
  let board = null;
  let listSeq = 0;

  const countyControl = h('select', { name: 'county', 'aria-label': '账册县域',
    onChange: event => changeCounty(event.target.value) });
  const storeControl = h('select', { name: 'store', 'aria-label': '具体门店（同名请按凭据号选定）',
    onChange: event => chooseStore(event.target.value) });
  const fromInput = h('input', { type: 'month', name: 'from', value: state.from,
    min: '2027-01', max: '2030-12', required: true, 'aria-label': '起始月份' });
  const toInput = h('input', { type: 'month', name: 'to', value: state.to,
    min: '2027-01', max: '2030-12', required: true, 'aria-label': '截止月份' });

  const gapRegion = h('div', { class: 'overview-gap', 'data-gap': '' });
  const credCard = h('section', { class: 'card', 'data-credentials': '', 'aria-label': '凭据选择' });
  const summaryRegion = h('section', { class: 'card overview-summary', 'data-overview-summary': '',
    'aria-live': 'polite' });
  const detailRegion = h('section', { class: 'card overview-detail', 'data-month-detail': '',
    'aria-live': 'polite', 'aria-label': '单月凭据查证' });
  const listBody = h('div', { 'data-month-body': '' });
  const riskFilter = h('input', { type: 'checkbox', 'data-risk-filter': '',
    onChange: event => { state.riskOnly = event.target.checked; paintList(); } });
  const listCard = h('section', { class: 'card', 'data-month-list': '', 'aria-label': '月份概览' },
    h('div', { class: 'list-head' },
      h('h2', {}, '逐月净还款'),
      h('label', { class: 'risk-filter' }, riskFilter, h('span', {}, '只看追查月份'))),
    listBody);

  const rangeForm = h('form', { class: 'card overview-filters', onsubmit: applyRange },
    h('div', { class: 'pair' }, label('账册县域', countyControl),
      label('具体门店（名称可能相同，按凭据号勾选）', storeControl)),
    h('div', { class: 'pair' }, label('区间起始月', fromInput), label('区间截止月', toInput)),
    h('div', { class: 'line' }, h('button', { type: 'submit' }, '更新月份区间'),
      h('span', { class: 'muted' }, '合计只包含勾选的已确认凭据')));

  credCard.addEventListener('change', event => {
    const box = event.target.closest('[data-cred-check]');
    if (!box) return;
    toggleCredential(Number(box.dataset.credCheck), box.checked);
  });
  credCard.addEventListener('click', event => {
    const retry = event.target.closest('[data-retry-id]');
    if (retry) loadCredential(Number(retry.dataset.retryId));
    const action = event.target.closest('[data-cred-action]');
    if (action) setAllConfirmed(action.dataset.credAction === 'all');
  });
  listCard.addEventListener('click', event => {
    const open = event.target.closest('[data-month-open]');
    if (!open) return;
    state.month = open.dataset.monthOpen;
    syncUrl();
    paintDetail();
    listBody.querySelectorAll('[data-month-row]').forEach(row =>
      row.classList.toggle('selected', row.dataset.month === state.month));
  });

  function syncUrl() {
    const params = new URLSearchParams();
    params.set('view', 'overview');
    if (state.county) params.set('county', state.county);
    if (state.store) params.set('store', state.store);
    params.set('from', state.from);
    params.set('to', state.to);
    if (state.selected.size) params.set('ids', [...state.selected].sort((a, b) => a - b).join(','));
    if (state.month) params.set('month', state.month);
    history.replaceState(null, '', '/?' + params);
  }

  function applyRange(event) {
    event.preventDefault();
    const from = fromInput.value, to = toInput.value;
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(from) || !/^20\d\d-(0[1-9]|1[0-2])$/.test(to) || from > to) {
      summaryRegion.replaceChildren(h('p', { class: 'warning', role: 'alert' }, '月份区间无效：起始月不能晚于截止月。'));
      return;
    }
    state.from = from;
    state.to = to;
    syncUrl();
    paintAll();
  }

  async function changeCounty(value) {
    state.county = value;
    state.store = '';
    state.selected.clear();
    state.month = null;
    storeControl.replaceChildren(h('option', { value: '' }, '请先选择具体门店'));
    await loadRows();
    populateStores();
    renderCredentials();
    paintAll();
    syncUrl();
  }

  function chooseStore(name) {
    state.store = name;
    state.month = null;
    const confirmed = rows.filter(row => row.merchant === name && row.status === 'confirmed');
    state.selected = new Set(confirmed.map(row => row.id));
    for (const id of [...state.selected]) evidence.delete(id);
    renderCredentials();
    paintAll();
    syncUrl();
    for (const id of state.selected) loadCredential(id);
  }

  function setAllConfirmed(all) {
    const ids = rows.filter(row => row.merchant === state.store && row.status === 'confirmed').map(row => row.id);
    state.selected = new Set(all ? ids : []);
    renderCredentials();
    paintAll();
    syncUrl();
    for (const id of state.selected) loadCredential(id);
  }

  function toggleCredential(id, checked) {
    if (checked) state.selected.add(id);
    else state.selected.delete(id);
    syncUrl();
    paintAll();
    if (checked) loadCredential(id);
  }

  async function loadRows() {
    const seq = ++listSeq;
    credCard.replaceChildren(h('p', { class: 'muted' }, '正在读取预留台账凭据…'));
    try {
      const [data, catalog] = await Promise.all([
        read('list', { county: state.county }), loadDirectory(read),
      ]);
      if (!live() || seq !== listSeq) return false;
      rows = data.rows;
      directory = catalog;
      meta.clear();
      rows.forEach(row => meta.set(row.id, row));
      return true;
    } catch (error) {
      if (!live() || seq !== listSeq) return false;
      credCard.replaceChildren(
        h('p', { class: 'warning', role: 'alert' }, '台账凭据列表读不到：' + error.message),
        h('button', { type: 'button', onClick: () => void bootstrap() }, '重新读取台账'));
      return false;
    }
  }

  async function bootstrap() {
    const ok = await loadRows();
    if (!ok || !live()) return;
    countyControl.replaceChildren(
      h('option', { value: '' }, '全部县域'),
      ...directory.counties.map(item => h('option', { value: item.id, selected: item.id === state.county }, item.title)));
    populateStores();
    if (state.store && !rows.some(row => row.merchant === state.store)) state.store = '';
    if (!state.store) {
      storeControl.value = '';
      renderCredentials();
      paintAll();
      return;
    }
    storeControl.value = state.store;
    const confirmed = rows.filter(row => row.merchant === state.store && row.status === 'confirmed');
    for (const id of [...state.selected]) {
      if (!confirmed.some(row => row.id === id)) state.selected.delete(id);
    }
    if (state.selected.size === 0) confirmed.forEach(row => state.selected.add(row.id));
    renderCredentials();
    paintAll();
    syncUrl();
    for (const id of state.selected) loadCredential(id);
  }

  function populateStores() {
    const merchants = [];
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.merchant)) continue;
      seen.add(row.merchant);
      merchants.push([row.merchant, row.countyTitle]);
    }
    storeControl.replaceChildren(
      h('option', { value: '' }, '选择具体门店（同名按凭据号区分）'),
      ...merchants.map(([name, title]) => h('option', {
        value: name, selected: name === state.store,
      }, name + (state.county === '' ? '（' + title + '）' : ''))));
  }

  function certShort(certificate) {
    return certificate ? certificate.slice(0, 10) + '…' + certificate.slice(-6) : '凭据号缺失';
  }

  function credentialLine(row) {
    return h('span', { class: 'cred-meta' },
      row.countyTitle + ' · ' + row.term + ' 期 · 首期 ' + row.first +
      ' · 凭据 ' + certShort(row.certificate));
  }

  function renderCredentials() {
    credCard.replaceChildren();
    if (!state.store) {
      credCard.append(h('h2', {}, '选择门店与凭据'),
        h('p', { class: 'muted' }, '先选择具体门店。门店名称可能相同，请用凭据编号、县域和期次范围确认要纳入比较的凭据。'));
      return;
    }
    const matching = rows.filter(row => row.merchant === state.store);
    const confirmed = matching.filter(row => row.status === 'confirmed');
    const reserved = matching.filter(row => row.status === 'reserved');
    const cancelled = matching.filter(row => row.status === 'cancelled');

    const pickBar = h('div', { class: 'cred-actions' },
      h('h2', {}, '纳入比较的已确认凭据（' + confirmed.length + ' 张）'),
      h('span', {},
        h('button', { type: 'button', class: 'link-button', 'data-cred-action': 'all' }, '全选'),
        h('button', { type: 'button', class: 'link-button', 'data-cred-action': 'none' }, '清空')));
    credCard.append(pickBar);
    if (!confirmed.length) {
      credCard.append(h('p', { class: 'warning' }, '这家门店名下没有已确认凭据；预留与已释放安排不能进入净还款合计。'));
    }
    const list = h('div', { class: 'cred-list' });
    for (const row of confirmed) list.append(confirmedItem(row));
    credCard.append(list);

    if (reserved.length) {
      credCard.append(h('h3', { class: 'todo-title' }, '预留安排 · 仅作待办（不进入合计）'),
        h('ul', { class: 'todo-list' }, reserved.map(row => h('li', { 'data-todo': row.id },
          h('span', {}, '#' + row.id + ' ' + row.merchant + ' · ' + row.countyTitle + ' · ' + row.term + ' 期 · 首期 ' + row.first),
          h('span', { class: 'badge reserved' }, statusLabel(row.status)),
          link('打开预留台账凭据 #' + row.id, { view: 'history', id: row.id })))));
    }
    if (cancelled.length) {
      credCard.append(h('h3', { class: 'todo-title' }, '已释放凭据 · 旧链接仍可查验（不进入合计）'),
        h('ul', { class: 'todo-list' }, cancelled.map(row => h('li', { 'data-released': row.id },
          h('span', {}, '#' + row.id + ' ' + row.merchant + ' · ' + row.countyTitle + ' · ' + row.term + ' 期 · 首期 ' + row.first +
            ' · 凭据 ' + certShort(row.certificate)),
          h('span', { class: 'badge cancelled' }, statusLabel(row.status)),
          link('按旧链接查验 #' + row.id, { view: 'history', id: row.id })))));
    }
  }

  function statusLabel(status) {
    return { reserved: '已预留·待办', confirmed: '已确认', cancelled: '已释放' }[status] ?? status;
  }

  function confirmedItem(row) {
    const checked = state.selected.has(row.id);
    const item = h('div', { class: 'cred-item', 'data-credential': row.id, 'data-state': 'idle' },
      h('label', { class: 'cred-pick' },
        h('input', { type: 'checkbox', 'data-cred-check': row.id, checked: checked || null,
          'aria-label': '纳入凭据 #' + row.id + ' ' + row.merchant + '，' + row.term + ' 期' }),
        h('span', { class: 'cred-text' },
          h('span', { class: 'cred-title' }, h('strong', {}, '#' + row.id), ' ' + row.merchant,
            h('span', { class: 'badge confirmed' }, '已确认')),
          credentialLine(row))),
      h('div', { class: 'cred-side' },
        h('span', { class: 'cred-load', 'data-cred-load': row.id }, checked ? '等待读取逐期依据…' : '未纳入'),
        link('完整凭据 #' + row.id, { view: 'history', id: row.id })));
    return item;
  }

  function updateCredItem(id) {
    const item = credCard.querySelector('[data-credential="' + id + '"]');
    if (!item) return;
    const load = item.querySelector('[data-cred-load]');
    const evidenceItem = evidence.get(id);
    item.dataset.state = evidenceItem?.state ?? 'idle';
    if (evidenceItem?.state === 'loading') load.textContent = '正在读取逐期依据…';
    else if (evidenceItem?.state === 'ok') load.textContent = '已读到 ' + evidenceItem.data.months.length + ' 期依据';
    else if (evidenceItem?.state === 'error') {
      load.replaceChildren('读取失败：' + evidenceItem.error.message,
        h('button', { type: 'button', class: 'link-button', 'data-retry-id': id }, '重试'));
    } else load.textContent = '未纳入';
  }

  function loadCredential(id) {
    const current = evidence.get(id);
    if (current?.state === 'loading') return;
    evidence.set(id, { state: 'loading' });
    updateCredItem(id);
    paintSummary();
    paintDetail();
    paintList();
    read('overview', { id }).then(data => {
      if (!live()) return;
      evidence.set(id, { state: 'ok', data });
      updateCredItem(id);
      paintAll();
    }).catch(error => {
      if (!live()) return;
      evidence.set(id, { state: 'error', error });
      updateCredItem(id);
      paintAll();
    });
  }

  function paintAll() {
    const range = monthRange(state.from, state.to);
    board = buildBoard({ range, selected: state.selected, evidence, meta });
    paintGap();
    paintSummary();
    paintDetail();
    paintList();
  }

  function trustedIds() {
    return board.readyIds.filter(id => state.selected.has(id));
  }

  function paintGap() {
    gapRegion.replaceChildren();
    if (!state.selected.size) return;
    if (board.failedIds.length) {
      const names = board.failedIds.map(id => {
        const row = meta.get(id);
        return '#' + id + (row ? '（' + row.merchant + '）' : '');
      }).join('、');
      const trusted = trustedIds();
      gapRegion.append(h('div', { class: 'gap-banner', role: 'alert', 'data-gap-state': 'error' },
        h('strong', {}, '凭据缺口：' + names + ' 暂时读不到。'),
        h('p', {}, '缺失凭据不能按当月还款为零处理；下列最高月与合计只依据已读凭据，不是完整结论。'),
        h('p', { 'data-trusted': trusted.join(',') },
          trusted.length ? '仍可核对的已读依据：' + trusted.map(id => '#' + id).join('、') + '，其逐期数据可信。' :
            '当前没有已读成功的凭据依据。'),
        h('div', { class: 'line' }, board.failedIds.map(id =>
          h('button', { type: 'button', 'data-retry-id': id }, '重新读取 #' + id)))));
    } else if (board.loadingIds.length) {
      gapRegion.append(h('div', { class: 'gap-banner pending', 'data-gap-state': 'loading', role: 'status' },
        '正在读取凭据 ' + board.loadingIds.map(id => '#' + id).join('、') + ' 的逐期依据…'));
    }
  }

  function paintSummary() {
    summaryRegion.replaceChildren();
    if (!state.store) {
      summaryRegion.append(h('h2', {}, '还款概览'),
        h('p', { class: 'muted' }, '选定门店和区间后，这里给出净还款最高月、贴息首次未足额到账的期次和区间合计。'));
      return;
    }
    const coverage = h('p', { class: 'coverage', 'data-coverage': board.readyIds.join(',') },
      '已计入合计的已确认凭据：',
      state.selected.size ? [...state.selected].map(id => h('span', { class: 'cover-chip', 'data-cover-id': id },
        '#' + id + ' ' + (meta.get(id)?.merchant ?? ''))) : h('strong', { class: 'warning' }, '尚未勾选凭据'));

    const peakCard = h('div', { class: 'peak-card', 'data-peak-state': board.complete ? 'complete' :
      (board.peak ? 'incomplete' : 'loading'), 'data-peak-month': board.peak?.month ?? '' },
      h('span', { class: 'kicker' }, board.complete ? '净还款最高月（两笔承诺合计）' :
        (board.peak ? '已读凭据中的最高月 · 尚缺凭据' : '最高月待读取')),
      h('strong', { class: 'peak-month', 'data-peak-month-text': board.peak?.month ?? '—' }, board.peak?.month ?? '—'),
      h('span', { class: 'peak-value', 'data-peak-value': board.peak?.net ?? '' },
        board.peak ? money(board.peak.net) : '…'),
      board.peak ? h('span', { class: 'muted', 'data-peak-detail': '' },
        '当月原还款 ' + money(board.peak.gross) + ' · 贴息 ' + money(board.peak.offset) +
        ' · 其中 ' + board.peak.contributions.length + ' 张凭据有还款') : null);

    const riskCard = h('div', { class: 'risk-card', 'data-first-risk': board.firstRisk?.month ?? '' },
      h('span', { class: 'kicker' }, '贴息首次未足额到账'),
      board.firstRisk ? h('strong', { class: 'risk-month' }, board.firstRisk.month) :
        h('strong', { class: 'risk-month ok' }, board.complete ? '区间内无追查期' : '待读取'),
      board.firstRisk ? h('div', { class: 'risk-tags' }, board.firstRisk.risks.map(risk =>
        h('span', { class: 'risk-tag ' + (riskClass[risk.reason] ?? ''), 'data-reason': risk.reason,
          'data-risk-id': risk.id, title: riskHint[risk.reason] ?? '' },
          '#' + risk.id + ' ' + shortReason(risk) +
          (risk.want > risk.offset ? '（应抵 ' + money(risk.want) + '，实抵 ' + money(risk.offset) + '）' : '')))) :
        h('p', { class: 'muted' }, board.complete ? '所有已读期次均按规则足额计入。' : '凭据读取完成后给出首个追查期。'));

    const totalCard = h('div', { class: 'total-card', 'data-complete': String(board.complete),
      'data-total-net': board.totals.net },
      h('span', { class: 'kicker' }, board.complete ? '区间已确认净还款合计' : '区间已读净还款合计（不完整）'),
      h('strong', { class: 'total-net', 'data-total-net-text': '' }, money(board.totals.net)),
      h('span', { class: 'muted' }, '原还款 ' + money(board.totals.gross) + ' · 贴息合计 ' + money(board.totals.offset) +
        ' · 规则可抵 ' + money(board.totals.want)));

    summaryRegion.append(h('h2', {}, '概览结论'), coverage,
      h('div', { class: 'summary-grid' }, peakCard, riskCard, totalCard),
      h('p', { class: 'muted rule-note' }, '口径：仅勾选且状态为“已确认”的凭据计入；同一月多张凭据同时还款时逐笔相加。' +
        '预留安排与已释放凭据不进入本合计，已释放凭据仍可用台账旧链接查验。'));
  }

  function paintDetail() {
    detailRegion.replaceChildren();
    if (!state.month) {
      detailRegion.append(h('h2', {}, '单月查证'),
        h('p', { class: 'muted detail-placeholder' }, '在下方月份中点击“核对该月凭据”，这里会列出贡献该月的每张凭据、对应期次、原金额、抵扣原因和凭据号。'));
      detailRegion.dataset.month = '';
      return;
    }
    detailRegion.dataset.month = state.month;
    const { cards, gaps } = monthEvidence({ month: state.month, selected: state.selected, evidence, meta });
    detailRegion.append(h('h2', {}, '单月查证 · ' + state.month));
    if (!state.selected.size) {
      detailRegion.append(h('p', { class: 'warning' }, '尚未勾选任何凭据。'));
      return;
    }
    for (const card of cards) {
      const row = card.row;
      const data = card.data;
      if (!row) {
        detailRegion.append(h('div', { class: 'evidence-card out-of-span', 'data-evidence-id': card.id },
          h('h3', {}, '凭据 #' + card.id + ' · ' + data.merchant),
          h('p', { class: 'muted' }, state.month + ' 不在该凭据 ' + data.app.first + ' 起 ' + data.app.term + ' 期的还款范围内。'),
          evidenceLink(card.id, state.month)));
        continue;
      }
      detailRegion.append(h('article', { class: 'evidence-card', 'data-evidence-id': card.id,
        'data-evidence-month': state.month, 'data-reason': row.reason },
        h('header', { class: 'evidence-head' },
          h('h3', {}, '凭据 #' + card.id + ' · ' + data.merchant),
          h('span', { class: 'badge confirmed' }, '已确认 · 第 ' + row.period + ' / ' + data.app.term + ' 期')),
        h('p', { class: 'cert-line' }, '凭据号 ', h('code', { 'data-certificate': data.certificate }, data.certificate)),
        h('dl', { class: 'evidence-fields' },
          field('原金额（本期总还款）', money(row.gross), 'data-original'),
          field('其中本金', money(row.principal), 'data-principal'),
          field('其中利息', money(row.interest), 'data-interest'),
          field('其中服务费', money(row.servicing), 'data-servicing'),
          field('规则可抵贴息', money(row.want), 'data-want'),
          field('实抵贴息', money(row.offset), 'data-offset'),
          field('贴息后净还款', money(row.net), 'data-net')),
        h('p', { class: 'reason-line' },
          h('span', { class: 'risk-tag ' + (riskClass[row.reason] ?? ''), 'data-reason-badge': row.reason,
            title: riskHint[row.reason] ?? '' }, reasons[row.reason] ?? row.reason),
          row.reason === 'pool' && row.offset > 0
            ? h('span', { class: 'warning' }, ' 部分抵扣且年度额度不足，属于追查期。')
            : (row.reason !== 'applied' ? h('span', { class: 'warning' }, ' 零抵扣，需按原因追查。') :
              h('span', { class: 'muted' }, ' 本期贴息按规则足额到账。'))),
        evidenceLink(card.id, state.month)));
    }
    for (const gap of gaps) {
      detailRegion.append(h('div', { class: 'evidence-card evidence-gap', 'data-evidence-gap': gap.id, role: 'alert' },
        h('h3', {}, '凭据 #' + gap.id + ' 暂时读不到'),
        h('p', {}, gap.state === 'error' ? '读取失败：' + (gap.message || '网络或服务异常') : '仍在读取中。'),
        h('p', { class: 'muted' }, '不能把这笔当成 ' + state.month + ' 还款为零；该凭据的期次依据缺口见上方缺口提示。'),
        gap.state === 'error' ? h('button', { type: 'button', 'data-retry-id': gap.id }, '重新读取 #' + gap.id) : null));
    }
    detailRegion.append(h('p', { class: 'trust-line', 'data-trust-state': gaps.length ? 'partial' : 'complete' },
      gaps.length
        ? '已读到并可核对的依据：' + cards.filter(c => c.row).map(c => '#' + c.id).join('、') + '；缺失：' +
          gaps.map(g => '#' + g.id).join('、') + '。缺失部分不计为零。'
        : '本月贡献到该月的每张入选凭据及对应期次均已读到，金额、原因与凭据号可逐张核对。'));
  }

  function field(labelText, value, hook) {
    return h('div', { class: 'field' }, h('dt', {}, labelText), h('dd', { [hook]: '' }, value));
  }

  function evidenceLink(id, month) {
    const year = month ? month.slice(0, 4) : '';
    return h('nav', { class: 'evidence-nav' },
      link('打开凭据 #' + id + ' 完整台账（旧链接可查验）', { view: 'history', id, year, at: month || '' }));
  }

  function paintList() {
    listBody.replaceChildren();
    if (!state.store) {
      listBody.append(h('p', { class: 'muted' }, '选择门店后展示区间内逐月合计。'));
      return;
    }
    const range = monthRange(state.from, state.to);
    if (!range.length) {
      listBody.append(h('p', { class: 'warning' }, '月份区间无效。'));
      return;
    }
    const visible = board.rows.filter(row => !state.riskOnly || row.risks.length > 0 || row.missing.length > 0);
    if (!visible.length) {
      listBody.append(h('p', {}, state.riskOnly ? '所选区间没有追查月份。' : '所选区间没有还款月份。'));
      return;
    }
    for (const row of visible) {
      const isPeak = board.complete && board.peak?.month === row.month;
      const isSelected = state.month === row.month;
      const tags = row.risks.map(risk => h('span', {
        class: 'risk-tag ' + (riskClass[risk.reason] ?? ''), 'data-reason': risk.reason, 'data-risk-id': risk.id,
        title: riskHint[risk.reason] ?? '',
      }, '#' + risk.id + ' ' + shortReason(risk)));
      const chips = row.contributions.map(c => h('span', { class: 'contrib-chip', 'data-contrib-id': c.id,
        'data-contrib-net': c.row.net },
        '#' + c.id + ' 净 ' + money(c.row.net) + (c.row.reason !== 'applied' ? ' · ' + reasons[c.row.reason] : '')));
      const missingChips = row.missing.map(id => h('span', { class: 'contrib-chip missing', 'data-contrib-missing': id },
        '#' + id + ' 读取缺口'));
      const pendingChips = row.pending.map(id => h('span', { class: 'contrib-chip pending' }, '#' + id + ' 读取中'));
      const card = h('div', {
        class: 'month-row' + (isPeak ? ' is-peak' : '') + (isSelected ? ' selected' : '') +
          (row.complete ? '' : ' incomplete'),
        'data-month-row': row.month, 'data-month': row.month,
        'data-risk': row.risks.map(r => r.reason).join(','),
        'data-peak-row': isPeak ? 'true' : null,
        'data-row-complete': String(row.complete),
      },
        h('div', { class: 'month-top' },
          h('span', { class: 'month-name' }, row.month),
          isPeak ? h('span', { class: 'peak-flag' }, '最高净还款月') : null,
          h('span', { class: 'month-tags' }, ...tags)),
        h('div', { class: 'month-nums' },
          num('原还款', money(row.gross), 'data-row-gross'),
          num('贴息', money(row.offset), 'data-row-offset', row.offset === 0),
          num('净还款', money(row.net), 'data-row-net', false, 'net-strong')),
        h('div', { class: 'contrib-line' }, ...chips, ...missingChips, ...pendingChips),
        h('button', { type: 'button', class: 'month-open', 'data-month-open': row.month,
          'aria-label': '核对 ' + row.month + ' 贡献的每张凭据及期次' },
          '核对该月凭据' + (row.risks.length ? '（有追查项）' : '')));
      listBody.append(card);
    }
  }

  function num(labelText, value, hook, zero = false, extraClass = '') {
    return h('div', { class: 'num' + (zero ? ' zero' : '') },
      h('span', {}, labelText), h('strong', { [hook]: '' , class: extraClass || null }, value));
  }

  void bootstrap();
  return [head('多笔融资还款概览',
    '按具体门店与月份区间合并多张凭据；同名门店请按凭据号勾选。只有已确认凭据进入净还款合计。'),
    rangeForm, gapRegion, credCard, summaryRegion, detailRegion, listCard];
}
