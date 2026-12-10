import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openJournal } from '../journal/store.js';
import { server } from '../server.js';
import { build } from './build.js';
import { browser, profile } from './profile.js';
import { initial } from './timing.js';
import { race } from './competition.js';
import { narrow, office } from './flows.js';
import { seedOverview, OVERVIEW_EXPECTED } from './overview-seed.js';
import { overviewJourney } from './overview-scenario.js';
import { overviewSeries } from '../journal/overview.js';
import { list } from '../settlement/decisions.js';
import { buildBoard, monthRange } from '../browser/overview-model.js';

async function run(chrome, assets, operation, small) {
  const store = openJournal(':memory:', () => new Date('2026-12-10T10:00:00.000Z'));
  const service = server(store, assets);
  try {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    return await profile(chrome, 'http://127.0.0.1:' + service.address().port, operation, small);
  } finally {
    await new Promise(resolve => service.close(resolve));
    store.close();
  }
}

export async function acceptance() {
  const work = await mkdtemp(join(tmpdir(), 'county-render-'));
  let chrome;
  try {
    const splitFolder = join(work, 'split'), fullFolder = join(work, 'single');
    const manifest = { split: await build('split', splitFolder), single: await build('single', fullFolder) };
    chrome = await browser();
    const split = await run(chrome, splitFolder, office, false);
    const single = await run(chrome, fullFolder, office, false);
    const mobile = await run(chrome, splitFolder, narrow, true);
    const competition = await run(chrome, splitFolder, race, true);
    assert.equal(competition.phases[0].script.files.length, 2);

    // 还款概览：两份重叠 24 期同名凭据都计入、风险月可查证，窄屏弱网下脚本+业务实传 <= 20 KiB、CLS <= 0.05。
    const overviewStore = openJournal(':memory:', () => new Date('2026-12-10T10:00:00.000Z'));
    const overviewSeed = seedOverview(overviewStore);
    const overviewService = server(overviewStore, splitFolder);
    let overview;
    try {
      overviewService.listen(0, '127.0.0.1');
      await once(overviewService, 'listening');
      const overviewOrigin = 'http://127.0.0.1:' + overviewService.address().port;
      const overviewEvidence = new Map(OVERVIEW_EXPECTED.coreIds.map(id =>
        [id, { state: 'ok', data: overviewSeries(overviewStore.snapshot().quotes[id - 1]) }]));
      const overviewMeta = new Map(list(overviewStore.snapshot(), 'brook', 'confirmed').map(row => [row.id, row]));
      const overviewDefault = buildBoard({ range: monthRange('2027-01', '2029-12'),
        selected: OVERVIEW_EXPECTED.coreIds, evidence: overviewEvidence, meta: overviewMeta });
      const overviewNarrow = buildBoard({ range: monthRange('2027-06', '2028-12'),
        selected: OVERVIEW_EXPECTED.coreIds, evidence: overviewEvidence, meta: overviewMeta });
      overview = await profile(chrome, overviewOrigin, (page, origin, phase) => overviewJourney(page, origin, phase, {
        certA: overviewSeed.coreA.certificate, certB: overviewSeed.coreB.certificate,
        expectedDefaultTotal: overviewDefault.totals.net, expectedNarrowTotal: overviewNarrow.totals.net,
      }), true);
      assert.deepEqual(overview.errors, []);
      assert.equal(overview.overflow, false);
      assert.ok(overview.cls <= 0.05, '概览 CLS ' + overview.cls);
      overview.budgetTransfer = overview.phases.reduce((sum, phase) =>
        sum + phase.script.transfer + phase.business.transfer, 0);
      assert.ok(overview.budgetTransfer <= 20 * 1024,
        '概览脚本+业务实传 ' + overview.budgetTransfer + ' 字节超过 20 KiB');
      assert.equal(overview.actual.peak.net, OVERVIEW_EXPECTED.peakNet);
      assert.equal(overview.actual.peak.month, OVERVIEW_EXPECTED.peakMonth);
    } finally {
      await new Promise(resolve => overviewService.close(resolve));
      overviewStore.close();
    }

    const comparison = initial(split, single);
    assert.deepEqual(split.actual, single.actual);
    assert.ok(comparison.saved > 0);
    assert.equal(split.phases[0].script.files.length, 1);
    assert.equal(single.coverage.length, 1);
    assert.ok(split.coverage.length >= 6);
    for (const row of [split, single, mobile, competition, overview]) {
      assert.equal(row.overflow, false);
      assert.deepEqual(row.errors, []);
    }
    return { comparison, split, single, mobile, competition, overview, manifest };
  } finally {
    await chrome?.close();
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(await acceptance(), null, 2));
}
