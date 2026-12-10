import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { openJournal } from '../journal/store.js';
import { server } from '../server.js';
import { build } from './build.js';
import { seedOverview, STORE_NAME, FOCUS_RANGE } from './overview-seed.js';
import { shiftScore } from './timing.js';
import { seriesView, combineMonths, peakMonth, firstShortfall } from '../terms/overview.js';

const KIB = 1024;
const BUDGET_LIMIT = 20 * KIB;
const CHROMIUM = process.env.CHROMIUM_PATH ?? chromium.executablePath();

const initScript = () => {
  window.__net = [];
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const url = String(args[0]?.url ?? args[0]);
    const start = performance.now();
    try {
      const response = await originalFetch.apply(this, args);
      window.__net.push({ url, start, end: performance.now(), status: response.status });
      return response;
    } catch (error) {
      window.__net.push({ url, start, end: performance.now(), error: String(error) });
      throw error;
    }
  };
  window.shifts = [];
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      window.shifts.push({ time: entry.startTime, value: entry.value, recent: entry.hadRecentInput });
    }
  }).observe({ type: 'layout-shift', buffered: true });
};

function account(entries, lower, upper = Number.POSITIVE_INFINITY) {
  const totals = {
    script: { bytes: 0, transfer: 0, files: [] },
    business: { bytes: 0, transfer: 0, files: [] },
  };
  for (const entry of entries) {
    if (entry.responseEnd <= lower || entry.responseEnd > upper) continue;
    const url = new URL(entry.name);
    const kind = url.pathname.startsWith('/assets/') ? 'script'
      : url.pathname.startsWith('/api/') ? 'business' : null;
    if (!kind) continue;
    const bucket = totals[kind];
    bucket.bytes += entry.encodedBodySize;
    bucket.transfer += entry.transferSize;
    bucket.files.push({ path: url.pathname + url.search, body: entry.encodedBodySize,
      transfer: entry.transferSize, start: Math.round(entry.startTime), end: Math.round(entry.responseEnd) });
  }
  return totals;
}

async function startFixture() {
  const work = await mkdtemp(join(tmpdir(), 'county-overview-measure-'));
  const assets = resolve('dist/split');
  await build('split', assets);
  const store = openJournal(join(work, 'state.sqlite3'), () => new Date('2026-12-10T10:00:00.000Z'));
  const seed = seedOverview(store);
  const service = server(store, assets);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const origin = 'http://127.0.0.1:' + service.address().port;
  return {
    work, store, service, origin, seed,
    async close() {
      await new Promise(done => service.close(done));
      store.close();
      await rm(work, { recursive: true, force: true });
    },
  };
}

async function narrowPage(chrome) {
  const context = await chrome.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(initScript);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 52, downloadThroughput: 610000, uploadThroughput: 230000,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 3 });
  return { context, page, pageErrors };
}

function expectedModel(fixture) {
  const state = fixture.store.snapshot();
  const ids = [fixture.seed.ids.focusA, fixture.seed.ids.focusB];
  const entries = ids.map(id => seriesView(state.quotes[id - 1], FOCUS_RANGE.start, FOCUS_RANGE.end));
  const rows = combineMonths(entries);
  return { ids, entries, rows, peak: peakMonth(rows), risk: firstShortfall(rows) };
}

async function mainJourney(chrome, fixture, model, report) {
  const { context, page, pageErrors } = await narrowPage(chrome);
  try {
    await page.goto(fixture.origin + '/?view=records');
    await page.locator('[data-work="records"]').waitFor();
    await page.locator('[data-overview-entry]').waitFor();
    assert.equal(await page.locator('a[data-overview-link]').count(), 1);

    const budgetStart = await page.evaluate(() => performance.now());
    await page.getByRole('link', { name: '还款概览', exact: true }).click();
    await page.locator('[data-work="overview"]').waitFor();
    await page.locator('[data-filter-card]').waitFor();

    await page.getByLabel('门店名称', { exact: true }).selectOption({ value: STORE_NAME });
    await page.getByLabel('起始月份', { exact: true }).fill(FOCUS_RANGE.start);
    await page.getByLabel('截止月份', { exact: true }).fill(FOCUS_RANGE.end);
    await page.getByRole('button', { name: '应用门店与区间', exact: true }).click();
    await page.locator('[data-cert-row]').first().waitFor();
    assert.equal(await page.locator('[data-cert-row]').count(), 5, '同名门店应有五张凭据（含待办/已释放）');

    const [a, b] = model.ids;
    await page.locator('[data-cert-check="' + a + '"]').check();
    await page.locator('[data-cert-check="' + b + '"]').check();
    await page.locator('[data-overview-state="complete"]').waitFor({ timeout: 20000 });

    const peakMonth = await page.locator('[data-peak-month]').getAttribute('data-peak-month');
    const peakTotal = await page.locator('[data-peak-total]').getAttribute('data-total-net');
    assert.equal(peakMonth, model.peak.month, '概览最高净还款月与合并模型一致');
    assert.equal(Number(peakTotal), model.peak.confirmedNet, '最高月合计包含两张已确认凭据');
    const riskFrom = await page.locator('[data-risk-from]').getAttribute('data-risk-from');
    assert.equal(riskFrom, model.risk.month, '贴息未足额起点一致');
    assert.equal(riskFrom, '2029-02', '场景风险起点应为 2029-02（第二笔第 3 期部分池不足）');

    const march = model.rows.find(row => row.month === '2029-03');
    const marchTotal = await page.locator('[data-month-row="2029-03"] [data-total-net]').getAttribute('data-total-net');
    assert.equal(Number(marchTotal), march.confirmedNet, '重叠月合计为两笔承诺之和');
    const marchB = march.contributions.find(item => item.id === b);
    assert.equal(marchB.reason, 'pool');
    assert.equal(marchB.offset, 0, '2029-03 第二笔应为年度池不足零抵扣');
    const marchA = march.contributions.find(item => item.id === a);
    assert.equal(marchA.reason, 'applied');

    // 状态边界：预留/已释放凭据在清单中可见且带旧链接，但未勾选、不进合计。
    assert.equal(await page.locator('[data-cert-row="' + fixture.seed.ids.reserved + '"][data-status="reserved"]').count(), 1);
    assert.equal(await page.locator('[data-cert-row="' + fixture.seed.ids.released + '"][data-status="cancelled"]').count(), 1);
    const oldHref = await page.locator('[data-cert-row="' + fixture.seed.ids.released + '"] [data-old-link]').getAttribute('href');
    assert.match(oldHref, new RegExp('view=history&id=' + fixture.seed.ids.released + '(?=&|$)'));

    const clickAtMarch = await page.evaluate(() => performance.now());
    await page.locator('[data-open-month="2029-03"]').click();
    await page.locator('[data-zone="evidence"][data-evidence-month="2029-03"]').waitFor();
    const marchCards = await page.locator('.evidence-card').evaluateAll(nodes => nodes.map(node => ({
      id: Number(node.dataset.evidenceCert), reason: node.dataset.evidenceReason,
      counted: node.dataset.counted, certificate: node.querySelector('[data-certificate]').textContent.replace('凭据号 ', ''),
      offset: node.querySelector('[data-evidence-offset]').getAttribute('data-evidence-offset'),
      gross: node.querySelector('[data-evidence-gross]').getAttribute('data-evidence-gross'),
      net: node.querySelector('[data-evidence-net]').getAttribute('data-evidence-net'),
      at: node.querySelector('[data-evidence-at]').textContent,
    })));
    assert.deepEqual(marchCards.map(card => card.id).sort((x, y) => x - y), [a, b]);
    const certRows = fixture.store.snapshot().quotes;
    for (const card of marchCards) {
      assert.equal(card.certificate, certRows[card.id - 1].certificate, '证据卡凭据号与冻结凭据一致');
    }
    const cardB = marchCards.find(card => card.id === b);
    assert.equal(cardB.reason, 'pool');
    assert.equal(cardB.offset, '0');
    assert.ok(Number(cardB.gross) > 0 && Number(cardB.net) === Number(cardB.gross), '零抵扣期净还款等于原应还');
    report.marchClickAt = clickAtMarch;

    await page.locator('[data-open-month="2029-02"]').click();
    await page.locator('[data-zone="evidence"][data-evidence-month="2029-02"]').waitFor();
    const febOffset = await page.locator('[data-evidence-cert="' + b + '"] [data-evidence-offset]').getAttribute('data-evidence-offset');
    assert.equal(Number(febOffset), 18440, '2029-02 第二笔为部分抵扣 18440 分');
    const febReasonText = await page.locator('[data-evidence-cert="' + b + '"] [data-evidence-reason-text]').textContent();
    assert.equal(febReasonText, '年度池不足');
    assert.match(await page.locator('[data-evidence-cert="' + b + '"] .reason-line').textContent(), /部分抵扣/);

    const inspected = await page.evaluate(() => ({
      entries: performance.getEntriesByType('resource').map(entry => entry.toJSON()),
      shifts: window.shifts, net: window.__net,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    }));
    const overviewBudget = account(inspected.entries, budgetStart);
    const wholeVisit = account(inspected.entries, 0);
    const cls = shiftScore(inspected.shifts);
    const clickCls = shiftScore(inspected.shifts.filter(item => item.time >= clickAtMarch - 1000));
    const monthRequests = inspected.net
      .filter(item => item.start >= clickAtMarch - 50)
      .map(item => ({ url: item.url.replace(fixture.origin, ''), relMs: Math.round(item.start - clickAtMarch),
        status: item.status ?? null, error: item.error ?? null }));

    report.journey = {
      url: page.url(), overflow: inspected.overflow, cls, clickCls, shifts: inspected.shifts,
      clickAtMarch,
      overviewWindow: {
        scriptTransfer: overviewBudget.script.transfer, businessTransfer: overviewBudget.business.transfer,
        totalTransfer: overviewBudget.script.transfer + overviewBudget.business.transfer,
        scriptBytes: overviewBudget.script.bytes, businessBytes: overviewBudget.business.bytes,
        files: [...overviewBudget.script.files, ...overviewBudget.business.files],
      },
      wholeVisit: {
        scriptTransfer: wholeVisit.script.transfer, businessTransfer: wholeVisit.business.transfer,
        totalTransfer: wholeVisit.script.transfer + wholeVisit.business.transfer,
      },
      requestsAroundMarchClick: monthRequests,
      allFetchRequests: inspected.net.map(item => ({ url: item.url.replace(fixture.origin, ''), status: item.status ?? null })),
      pageErrors,
    };
    assert.equal(inspected.overflow, false, '390px 宽无横向溢出');
    assert.deepEqual(pageErrors, [], '页面无未捕获错误');
    assert.ok(cls <= 0.05, '常规 CLS 不超过 0.05，实测 ' + cls);
    assert.ok(report.journey.overviewWindow.totalTransfer <= BUDGET_LIMIT,
      '概览访问窗口脚本+业务实传 ' + report.journey.overviewWindow.totalTransfer + ' B 超过 20 KiB');
    assert.ok(report.journey.wholeVisit.totalTransfer <= BUDGET_LIMIT,
      '台账冷加载到单月查证的整次访问脚本+业务实传 ' + report.journey.wholeVisit.totalTransfer + ' B 超过 20 KiB');
    return report.journey;
  } finally {
    await context.close();
  }
}

async function resilienceJourney(chrome, fixture, report) {
  const { context, page, pageErrors } = await narrowPage(chrome);
  try {
    await page.route(/\/api\/overview-series\?id=2&/, route => route.abort());
    const url = fixture.origin + '/?view=overview&county=brook&store=' + encodeURIComponent(STORE_NAME) +
      '&start=' + FOCUS_RANGE.start + '&end=' + FOCUS_RANGE.end + '&ids=1,2';
    await page.goto(url);
    await page.locator('[data-overview-state="incomplete"]').waitFor({ timeout: 20000 });
    await page.locator('[data-gap]').waitFor();
    const gapText = await page.locator('[data-gap]').textContent();
    assert.match(gapText, /#2/);
    assert.match(gapText, new RegExp(STORE_NAME));
    const okText = await page.locator('[data-read-ok]').textContent();
    assert.match(okText, /#1/);
    assert.equal(await page.locator('[data-peak-month]').count(), 0, '缺口存在时不得给出完整最高月标记');
    assert.equal(await page.locator('[data-peak-state="incomplete"]').count(), 1);
    const partialTotal = await page.locator('[data-month-row="2028-12"] [data-total-net]').getAttribute('data-total-net');
    const decA = seriesView(fixture.store.snapshot().quotes[0], FOCUS_RANGE.start, FOCUS_RANGE.end)
      .periods.find(period => period.month === '2028-12');
    assert.equal(Number(partialTotal), decA.net, '缺失 #2 时合计只含已读的 #1，且明确标注不完整');
    assert.equal(await page.locator('[data-table-gap]').count(), 1);
    await page.waitForTimeout(400);
    assert.deepEqual(pageErrors, [], '缺口被页面捕获，无未捕获错误');
    report.resilience = { gapText: gapText.replace(/\s+/g, ' ').trim(), okText: okText.trim(), partialDecTotal: Number(partialTotal) };
  } finally {
    await context.close();
  }
}

async function staleRaceJourney(chrome, fixture, report) {
  const { context, page, pageErrors } = await narrowPage(chrome);
  try {
    await page.route(/\/api\/overview-series\?id=1&/, async route => {
      await new Promise(resolve => setTimeout(resolve, 700));
      await route.continue();
    });
    const url = fixture.origin + '/?view=overview&store=' + encodeURIComponent(STORE_NAME) +
      '&start=' + FOCUS_RANGE.start + '&end=' + FOCUS_RANGE.end + '&ids=1,2';
    await page.goto(url);
    await page.locator('[data-cert-check="2"]').waitFor({ state: 'visible' });
    // #1 的响应被延迟；在它晚到之前切换选择：取消 #1，改选用途不符的 #3。
    await page.locator('[data-cert-check="1"]').uncheck();
    await page.locator('[data-cert-check="3"]').check();
    await page.locator('[data-overview-state="complete"]').waitFor({ timeout: 20000 });
    await page.waitForTimeout(1200); // 等被延迟的 #1 旧响应晚到
    await page.locator('[data-open-month="2029-03"]').click();
    await page.locator('[data-zone="evidence"][data-evidence-month="2029-03"]').waitFor();
    const certIds = await page.locator('.evidence-card').evaluateAll(nodes => nodes.map(node => Number(node.dataset.evidenceCert)));
    assert.deepEqual(certIds.sort((x, y) => x - y), [2, 3], '旧选择 #1 的晚到结果不得进入新选择（#2、#3）');
    assert.deepEqual(pageErrors, [], '竞态切换无页面错误');
    report.staleRace = { evidenceCertIds: certIds };
  } finally {
    await context.close();
  }
}

export async function measureOverview() {
  const fixture = await startFixture();
  const chrome = await chromium.launch({ headless: true, executablePath: CHROMIUM,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'] });
  const report = {
    measuredAt: new Date().toISOString(), chromium: await chrome.version(),
    emulation: { viewport: '390x844', latencyMs: 52, downKbps: 610, upKbps: 230, cpuRate: 3, cacheDisabled: true },
    budgetLimitBytes: BUDGET_LIMIT, seed: fixture.seed,
  };
  try {
    const model = expectedModel(fixture);
    assert.equal(model.risk.month, '2029-02');
    await mainJourney(chrome, fixture, model, report);
    await resilienceJourney(chrome, fixture, report);
    await staleRaceJourney(chrome, fixture, report);
    report.ok = true;
    return report;
  } catch (error) {
    report.ok = false;
    report.failure = error.message + '\n' + (error.stack ?? '');
    return report;
  } finally {
    await chrome.close();
    await fixture.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const report = await measureOverview();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
