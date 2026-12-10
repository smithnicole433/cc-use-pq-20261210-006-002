// 还款概览的生产页面测量与验收：
// 构建 split 产物 -> 种子台账 -> 真实 server.js -> Chromium 141 / 390x844 /
// 52ms 延迟 / 610kB/s 下行 / 230kB/s 上行 / CPU 三倍降速（复用 bench/profile）。
// 核对：两笔重叠 24 期凭据都计入且出处可查、单月查证请求与 CLS、
// 脚本+业务实传 <= 20 KiB、缺凭据缺口、切换选择的旧结果隔离。

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { openJournal } from '../journal/store.js';
import { server } from '../server.js';
import { build } from './build.js';
import { browser, profile } from './profile.js';
import { seedOverview, OVERVIEW_EXPECTED } from './overview-seed.js';
import { overviewJourney } from './overview-scenario.js';
import { overviewSeries } from '../journal/overview.js';
import { list } from '../settlement/decisions.js';
import { buildBoard, monthRange } from '../browser/overview-model.js';

const KIB = 1024;
const BUDGET_KIB = 20;

function expectedBoard(store, ids, from, to) {
  const evidence = new Map();
  const meta = new Map(list(store.snapshot(), 'brook', 'confirmed').map(row => [row.id, row]));
  for (const id of ids) {
    evidence.set(id, { state: 'ok', data: overviewSeries(store.snapshot().quotes[id - 1]) });
  }
  return buildBoard({ range: monthRange(from, to), selected: ids, evidence, meta });
}

function phaseBytes(report) {
  return report.phases.map(phase => ({
    name: phase.name,
    elapsed: phase.elapsed,
    scriptTransfer: phase.script.transfer,
    scriptBody: phase.script.bytes,
    businessTransfer: phase.business.transfer,
    businessBody: phase.business.bytes,
    files: [...phase.script.files, ...phase.business.files].map(file => ({
      path: file.path, transfer: file.transfer, body: file.body,
    })),
  }));
}

function boardFromSeries(a, b, listRows) {
  const evidence = new Map([[3, { state: 'ok', data: a }], [4, { state: 'ok', data: b }]]);
  const meta = new Map(listRows.map(row => [row.id, row]));
  return {
    def: buildBoard({ range: monthRange('2027-01', '2029-12'), selected: [3, 4], evidence, meta }),
    narrow: buildBoard({ range: monthRange('2027-06', '2028-12'), selected: [3, 4], evidence, meta }),
  };
}

async function main() {
  const external = process.env.OVERVIEW_ORIGIN ? process.env.OVERVIEW_ORIGIN.replace(/\/$/, '') : null;
  const reportPath = process.env.REPORT_PATH || '/tmp/overview-check-report.json';
  const work = external ? null : await mkdtemp(join(tmpdir(), 'county-overview-check-'));
  let chrome;
  const report = { generatedAt: new Date().toISOString(), mode: external ? 'production-origin' : 'temp-build',
    origin: external ?? null, budgetKiB: BUDGET_KIB, runs: {} };
  const store = external ? null : openJournal(':memory:', () => new Date('2026-12-10T10:00:00.000Z'));
  let service;
  try {
    let origin, certA, certB, defaultBoard, narrowBoard, manifest = null;
    if (external) {
      origin = external;
      const [a, b, listed] = await Promise.all([
        fetch(origin + '/api/overview?id=3').then(response => response.json()),
        fetch(origin + '/api/overview?id=4').then(response => response.json()),
        fetch(origin + '/api/list?county=brook').then(response => response.json()),
      ]);
      certA = a.certificate;
      certB = b.certificate;
      const boards = boardFromSeries(a, b, listed.rows);
      defaultBoard = boards.def;
      narrowBoard = boards.narrow;
    } else {
      const assets = join(work, 'split');
      manifest = await build('split', assets);
      const seed = seedOverview(store);
      service = server(store, assets);
      service.listen(0, '127.0.0.1');
      await once(service, 'listening');
      origin = 'http://127.0.0.1:' + service.address().port;
      certA = seed.coreA.certificate;
      certB = seed.coreB.certificate;
      defaultBoard = expectedBoard(store, OVERVIEW_EXPECTED.coreIds, '2027-01', '2029-12');
      narrowBoard = expectedBoard(store, OVERVIEW_EXPECTED.coreIds, '2027-06', '2028-12');
    }
    assert.equal(defaultBoard.peak.month, OVERVIEW_EXPECTED.peakMonth);
    assert.equal(defaultBoard.peak.net, OVERVIEW_EXPECTED.peakNet);
    chrome = await browser();

    const happy = await profile(chrome, origin,
      (page, o, phase) => overviewJourney(page, o, phase, {
        certA, certB, purposeCheck: true,
        expectedDefaultTotal: defaultBoard.totals.net,
        expectedNarrowTotal: narrowBoard.totals.net,
      }), true);

    assert.deepEqual(happy.errors, []);
    assert.equal(happy.overflow, false);
    assert.ok(happy.cls <= 0.05, 'CLS ' + happy.cls + ' 超过 0.05');

    const phases = phaseBytes(happy);
    const budgetTransfer = phases.reduce((sum, p) => sum + p.scriptTransfer + p.businessTransfer, 0);
    const budgetBody = phases.reduce((sum, p) => sum + p.scriptBody + p.businessBody, 0);
    report.runs.happy = {
      chromium: happy.chromium,
      viewport: '390x844 mobile + 52ms / 610KB/s / 230KB/s / CPUx3',
      journey: happy.actual,
      cls: happy.cls,
      overflow: happy.overflow,
      errors: happy.errors,
      budget: {
        transferBytes: budgetTransfer, transferKiB: Math.round(budgetTransfer / KIB * 1000) / 1000,
        bodyBytes: budgetBody, bodyKiB: Math.round(budgetBody / KIB * 1000) / 1000,
        limitBytes: BUDGET_KIB * KIB, passed: budgetTransfer <= BUDGET_KIB * KIB,
      },
      phases,
      coverage: happy.coverage.filter(row => /overview|main|widgets|api/.test(row.path)),
      runtime: happy.runtime,
    };
    assert.ok(budgetTransfer <= BUDGET_KIB * KIB,
      '脚本+业务实传 ' + budgetTransfer + ' 字节超过 20 KiB');

    const gap = await profile(chrome, origin,
      (page, o, phase) => overviewJourney(page, o, phase, { mode: 'gap', failId: 4 }), true);
    assert.deepEqual(gap.errors, []);
    assert.equal(gap.overflow, false);
    assert.ok(gap.cls <= 0.05, 'gap CLS ' + gap.cls);
    report.runs.gap = { actual: gap.actual, cls: gap.cls, overflow: gap.overflow, errors: gap.errors };

    const race = await profile(chrome, origin,
      (page, o, phase) => overviewJourney(page, o, phase, { mode: 'race', delayId: 3, delayMs: 1200 }), true);
    assert.deepEqual(race.errors, []);
    assert.equal(race.overflow, false);
    assert.ok(race.cls <= 0.05, 'race CLS ' + race.cls);
    report.runs.race = { actual: race.actual, cls: race.cls, overflow: race.overflow, errors: race.errors };

    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      ok: true, mode: report.mode, origin,
      chromium: happy.chromium,
      peak: happy.actual.peak,
      firstRisk: happy.actual.firstRisk,
      cls: happy.cls,
      budgetTransferKiB: report.runs.happy.budget.transferKiB,
      budgetBodyKiB: report.runs.happy.budget.bodyKiB,
      budgetPassed: report.runs.happy.budget.passed,
      clickRequestsAfter: happy.actual.click.requestsAfterClick,
      clickShifts: happy.actual.click.shifts,
      gap: report.runs.gap.actual,
      race: report.runs.race.actual,
      chunkManifest: manifest?.chunks.map(c => ({ file: c.file, size: c.size, brotli: c.brotli })) ?? null,
      reportPath,
    }, null, 2));
  } catch (error) {
    report.ok = false;
    report.error = error.message;
    report.cause = error.cause?.stack || error.cause?.message || null;
    await writeFile(reportPath, JSON.stringify(report, null, 2)).catch(() => {});
    console.error('OVERVIEW CHECK FAILED:\n' + (error.stack || error.message));
    if (error.cause) console.error('CAUSE:\n' + (error.cause.stack || error.cause.message));
    process.exitCode = 1;
  } finally {
    await chrome?.close();
    await new Promise(resolve => service?.close(resolve));
    store?.close();
    if (work) await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  main();
}

export { main as runOverviewCheck };
