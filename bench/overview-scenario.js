import assert from 'node:assert/strict';
import { OVERVIEW_STORE, OVERVIEW_EXPECTED } from './overview-seed.js';

const STORE_LABEL = '具体门店（名称可能相同，按凭据号勾选）';
const EVIDENCE_MONTH = '2027-08';

// 记录点击单月查证前后的浏览器请求与布局位移。
function attachNetLog(page) {
  const log = { requests: [], responses: [] };
  page.on('request', request => log.requests.push({
    method: request.method(), url: request.url(), type: request.resourceType(),
  }));
  page.on('response', response => {
    const headers = response.headers();
    log.responses.push({ url: response.url(), status: response.status(),
      encoding: headers['content-encoding'] ?? '', length: Number(headers['content-length'] ?? 0) });
  });
  return log;
}

// 主访问：两笔重叠 24 期凭据都实际计入，并可逐张查到出处。
export async function overviewJourney(page, origin, phase, options = {}) {
  const net = attachNetLog(page);
  await page.goto(origin + '/');
  await phase('home', 'cold-home');

  await page.getByRole('link', { name: '预留台账', exact: true }).click();
  await page.locator('[data-work="records"]').waitFor();
  await phase('records', 'ledger-entry');
  await page.getByLabel('筛选县域').selectOption('brook');
  await page.getByRole('button', { name: '查看预留' }).click();
  await page.locator('[data-work="records"]').waitFor();
  await phase('records', 'ledger-brook');

  await page.getByRole('link', { name: '打开还款概览' }).click();
  await page.locator('[data-work="overview"]').waitFor();
  await phase('overview', 'overview-shell');

  if (options.delayId) {
    await page.route(new RegExp('/api/overview\\?id=' + options.delayId + '(?:&|$)'), async route => {
      await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 1200));
      await route.continue();
    });
  }
  if (options.failId) {
    await page.route(new RegExp('/api/overview\\?id=' + options.failId + '(?:&|$)'), route => route.abort('failed'));
  }

  await page.getByLabel(STORE_LABEL).selectOption(OVERVIEW_STORE);
  await page.locator('[data-cred-check="3"]').waitFor();
  await page.locator('[data-cred-check="4"]').waitFor();

  if (options.mode === 'race') return await raceChecks(page, phase, net);
  if (options.mode === 'gap') return await gapChecks(page, phase, net, options);

  // 默认勾选应正好是两张同名已确认核心凭据（#5 预留、#6 已释放没有勾选框）。
  assert.equal(await page.locator('[data-cred-check]:checked').count(), 2);
  await page.locator('[data-credential="3"][data-state="ok"]').waitFor({ timeout: 10000 });
  await page.locator('[data-credential="4"][data-state="ok"]').waitFor({ timeout: 10000 });
  await phase('overview', 'both-counted');

  const summary = await readSummary(page);
  assert.equal(summary.peakMonth, OVERVIEW_EXPECTED.peakMonth);
  assert.equal(Number(summary.peakValue), OVERVIEW_EXPECTED.peakNet);
  assert.equal(summary.peakState, 'complete');
  assert.equal(summary.firstRiskMonth, OVERVIEW_EXPECTED.firstRiskMonth);
  assert.ok(summary.firstRiskTags.some(tag => tag.includes('#4')), 'firstRiskTags=' + JSON.stringify(summary.firstRiskTags));
  assert.ok(summary.firstRiskTags.some(tag => tag.includes('年度池不足')));
  assert.equal(summary.complete, 'true');
  assert.deepEqual(summary.coverIds.sort(), ['3', '4']);
  if (options.expectedDefaultTotal) assert.equal(Number(summary.totalNet), options.expectedDefaultTotal);

  // 默认全区间下，两张核心凭据的逐月标签必须区分年度池不足、单笔年度上限和政策到期。
  const reasonTags = await page.locator('[data-month-list] .risk-tag').allInnerTexts();
  const reasonText = reasonTags.join(' | ');
  assert.match(reasonText, /年度池不足/, '应显示年度池不足标签');
  assert.match(reasonText, /达到单笔年度上限/, '应显示单笔年度上限标签');
  assert.match(reasonText, /已超政策期/, '应显示政策到期标签');

  // 月份区间切换：缩到重叠区间后半段，行随区间过滤且结论仍由两笔构成。
  await page.getByLabel('区间起始月').fill('2027-06');
  await page.getByLabel('区间截止月').fill('2028-12');
  await page.getByRole('button', { name: '更新月份区间' }).click();
  await page.locator('[data-month-row="2027-06"]').waitFor();
  assert.equal(await page.locator('[data-month-row="2027-01"]').count(), 0);
  const narrowed = await readSummary(page);
  assert.equal(narrowed.peakMonth, '2027-08');
  assert.equal(Number(narrowed.peakValue), OVERVIEW_EXPECTED.peakNet);
  if (options.expectedNarrowTotal) assert.equal(Number(narrowed.totalNet), options.expectedNarrowTotal);

  // 只看追查月份：剩下的行都带风险或缺口标记。
  await page.locator('[data-risk-filter]').check();
  await page.locator('[data-month-row]').first().waitFor();
  const riskRows = await page.locator('[data-month-row]').evaluateAll(rows =>
    rows.map(row => ({ month: row.dataset.month, risk: row.dataset.risk, complete: row.dataset.rowComplete })));
  assert.ok(riskRows.length >= 3, '追查月份应包含 2027-07/08/09 等');
  assert.ok(riskRows.every(row => row.risk || row.complete === 'false'));
  await page.locator('[data-risk-filter]').uncheck();

  // 点入单月查证：记录点击前后请求与位移。
  const clickMark = await page.evaluate(() => performance.now());
  const requestsBeforeClick = net.requests.length;
  const responsesBeforeClick = net.responses.length;
  await page.locator('[data-month-open="' + EVIDENCE_MONTH + '"]').click();
  await page.locator('[data-month-detail][data-month="' + EVIDENCE_MONTH + '"]').waitFor();
  await page.locator('[data-evidence-id="3"][data-evidence-month="' + EVIDENCE_MONTH + '"]').waitFor();
  await page.locator('[data-evidence-id="4"][data-evidence-month="' + EVIDENCE_MONTH + '"]').waitFor();
  await page.locator('[data-evidence-id="4"] [data-reason-badge="pool"]').waitFor();
  const clickEnd = await page.evaluate(() => performance.now());
  await phase('overview', 'month-evidence');

  const evidence = await readEvidence(page);
  assert.equal(evidence.cert3, options.certA);
  assert.equal(evidence.cert4, options.certB);
  assert.equal(evidence.orig4, '¥5,440.00');
  assert.equal(evidence.net4, '¥5,440.00');
  assert.match(evidence.reason4, /年度池不足/);
  assert.match(evidence.period4, /第 3 \/ 24 期/);
  assert.match(evidence.trust, /每张入选凭据及对应期次均已读到/);

  const clickShifts = await page.evaluate((start) => (window.shifts || [])
    .filter(shift => shift.time >= start - 50)
    .map(shift => ({ time: Math.round(shift.time), value: shift.value, recent: shift.hadRecentInput })), clickMark);
  const requestsAroundClick = net.requests.slice(requestsBeforeClick).map(request => ({
    method: request.method, url: request.url.split('?')[0] + (request.url.includes('?') ? '?' + request.url.split('?')[1] : ''),
    type: request.type,
  }));
  const responsesAroundClick = net.responses.slice(responsesBeforeClick);
  const clickRequestDelta = net.requests.length - requestsBeforeClick;
  const clickResponseDelta = net.responses.length - responsesBeforeClick;

  let purpose = null;
  if (options.purposeCheck) {
    // 另一家门店的用途不符凭据：切换门店后应整段标记“用途或期数不适用”的零抵扣。
    await page.getByLabel(STORE_LABEL).selectOption('溪桥花艺店');
    await page.locator('[data-credential="7"][data-state="ok"]').waitFor({ timeout: 10000 });
    const purposeSummary = await readSummary(page);
    assert.equal(purposeSummary.peakState, 'complete');
    assert.equal(purposeSummary.firstRiskMonth, '2027-06');
    const purposeTags = await page.locator('[data-month-list] .risk-tag').allInnerTexts();
    assert.ok(purposeTags.some(tag => tag.includes('用途或期数不适用')),
      '用途不符标签缺失: ' + purposeTags.join('|'));
    purpose = { store: '溪桥花艺店', id: 7, firstRisk: purposeSummary.firstRiskMonth,
      tags: [...new Set(purposeTags)] };
  }

  return {
    mode: 'happy',
    peak: { month: summary.peakMonth, net: Number(summary.peakValue) },
    firstRisk: summary.firstRiskMonth,
    range: { from: '2027-06', to: '2028-12' },
    reasonKinds: [...new Set(reasonTags.map(tag => tag.replace(/^#\d+\s*/, '').split('（')[0]))],
    riskRows,
    evidence,
    purpose,
    click: { start: Math.round(clickMark), end: Math.round(clickEnd),
      requestsBeforeClick, requestsAfterClick: clickRequestDelta,
      responsesAfterClick: clickResponseDelta,
      requestsAroundClick, responsesAroundClick, shifts: clickShifts },
    netTotals: summarizeNet(net),
  };
}

async function readSummary(page) {
  return page.evaluate(() => {
    const text = selector => document.querySelector(selector)?.textContent?.trim() ?? '';
    const attr = (selector, name) => document.querySelector(selector)?.getAttribute(name) ?? '';
    return {
      peakMonth: text('[data-peak-month-text]'),
      peakValue: attr('[data-peak-value]', 'data-peak-value'),
      peakState: document.querySelector('.peak-card')?.dataset.peakState ?? '',
      firstRiskMonth: document.querySelector('[data-first-risk]')?.dataset.firstRisk ?? '',
      firstRiskTags: [...document.querySelectorAll('[data-first-risk] .risk-tag')].map(node => node.textContent.trim()),
      complete: document.querySelector('.total-card')?.dataset.complete ?? '',
      totalNet: document.querySelector('.total-card')?.dataset.totalNet ?? '',
      coverIds: [...document.querySelectorAll('[data-cover-id]')].map(node => node.dataset.coverId),
      gapState: document.querySelector('[data-gap-state]')?.dataset.gapState ?? '',
      trusted: document.querySelector('[data-trusted]')?.dataset.trusted ?? '',
    };
  });
}

async function readEvidence(page) {
  return page.evaluate(() => {
    const card = id => document.querySelector('[data-evidence-id="' + id + '"]');
    const value = (id, hook) => card(id)?.querySelector('[' + hook + ']')?.textContent?.trim() ?? '';
    return {
      cert3: value(3, 'data-certificate'),
      cert4: value(4, 'data-certificate'),
      orig3: value(3, 'data-original'),
      orig4: value(4, 'data-original'),
      offset4: value(4, 'data-offset'),
      net3: value(3, 'data-net'),
      net4: value(4, 'data-net'),
      reason4: card(4)?.querySelector('[data-reason-badge]')?.textContent?.trim() ?? '',
      period4: card(4)?.querySelector('.evidence-head .badge')?.textContent?.trim() ?? '',
      trust: document.querySelector('[data-trust-state]')?.textContent?.trim() ?? '',
    };
  });
}

function summarizeNet(net) {
  const byEncoding = {};
  let bytes = 0;
  for (const response of net.responses) {
    if (/\/api\//.test(response.url) || /\/assets\//.test(response.url)) {
      bytes += response.length;
      byEncoding[response.encoding || 'identity'] = (byEncoding[response.encoding || 'identity'] ?? 0) + response.length;
    }
  }
  return { scriptBusinessHeaderBytes: bytes, byEncoding, requests: net.requests.length };
}

// 缺口模式：#4 凭据请求被中断，页面必须揭示缺口且保留 #3 为可信依据。
async function gapChecks(page, phase, net) {
  await page.locator('[data-credential="3"][data-state="ok"]').waitFor({ timeout: 10000 });
  await page.locator('[data-gap-state="error"]').waitFor({ timeout: 10000 });
  await phase('overview', 'gap-revealed');
  const summary = await readSummary(page);
  assert.equal(summary.gapState, 'error');
  assert.ok(summary.trusted.split(',').includes('3'), '已读凭据 #3 必须被标为可信');
  assert.equal(summary.peakState, 'incomplete');
  assert.equal(summary.complete, 'false');
  assert.deepEqual(summary.coverIds.sort(), ['3', '4'], '勾选集合不变，但合计标记不完整');

  await page.locator('[data-month-open="2027-08"]').click();
  await page.locator('[data-month-detail][data-month="2027-08"]').waitFor();
  await page.locator('[data-evidence-id="3"][data-evidence-month="2027-08"]').waitFor();
  await page.locator('[data-evidence-gap="4"]').waitFor();
  const trust = await page.locator('[data-trust-state]').getAttribute('data-trust-state');
  assert.equal(trust, 'partial');
  const detailText = await page.locator('[data-month-detail]').innerText();
  assert.match(detailText, /不能把这笔当成 2027-08 还款为零/);
  return { mode: 'gap', gapState: summary.gapState, peakState: summary.peakState,
    complete: summary.complete, trusted: summary.trusted, detailTrust: trust };
}

// 竞态模式：#3 的旧结果延迟晚到；取消勾选 #3 后，晚到结果只能回到 #3 自己，不得进入当前合计。
async function raceChecks(page, phase) {
  await page.locator('[data-credential="4"][data-state="ok"]').waitFor({ timeout: 10000 });
  // #3 响应被延迟 1.2s；在它晚到前把 #3 移出选择。
  await page.locator('[data-cred-check="3"]').uncheck();
  await page.locator('[data-credential="3"][data-state="ok"]').waitFor({ timeout: 10000 });
  await phase('overview', 'race-late-result');
  const summary = await readSummary(page);
  assert.deepEqual(summary.coverIds, ['4'], '晚到的 #3 不得进入当前选择的合计');
  assert.equal(summary.peakMonth, '2027-07', '#4 单凭据最高净还款月为 2027-07');
  assert.equal(Number(summary.peakValue), 544160);
  assert.equal(summary.peakState, 'complete');
  assert.equal(await page.locator('[data-month-row="2027-08"]').count(), 1);
  await page.locator('[data-month-open="2027-07"]').click();
  await page.locator('[data-evidence-id="4"][data-evidence-month="2027-07"]').waitFor();
  assert.equal(await page.locator('[data-evidence-id="3"]').count(), 0, '当前月份查证不得出现已取消选择的 #3');
  return { mode: 'race', coverIds: summary.coverIds, peakMonth: summary.peakMonth, peakValue: summary.peakValue };
}
