// Ready-made offers, reading a promo's Details sheet, and the Dec 2026
// extraction fixes.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, beforeEach } = require('node:test');
const dir = require('./helpers').useTempData({ homeRegion: 'Denver', homeAliases: ['mile high'], homeState: 'Colorado' });
const state = require('../src/state');
const session = require('../src/session');
const settings = require('../src/settings');
const S = () => require('../src/store').main();
const { runApplyCodes } = require('../src/runner');
const { classify, readDetailsSheet, winVerdict } = require('../src/classify');
const { extractCodes } = require('../src/extractor');

beforeEach(() => {
  for (const f of fs.readdirSync(dir)) {
    if (f !== 'settings.json') fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  }
  state.ensureDirs();
  session.set('postmates', null);
  session.set('ubereats', null);
});

// ── Details sheet ────────────────────────────────────────────────────────────

const sheet = (loc) => `Enjoy $20 off\nExpiration\nDec 31, 2026 at 7:59:00 PM\n${loc ? `Location\n${loc}\n` : ''}Details\n• $40 minimum order\n• Alcohol or other regulated items may not be eligible for this promotion`;

test('Details sheet: amount and where it works', () => {
  assert.deepStrictEqual(winVerdict(readDetailsSheet(sheet('Dallas-Fort Worth, Houston, San Antonio'))),
    { result: 'region_skip', detail: '$20 off — Dallas-Fort Worth only' });
  // Home anywhere in a list of places counts.
  assert.deepStrictEqual(winVerdict(readDetailsSheet(sheet('Boulder, Denver, Fort Collins'))), { result: 'success', detail: '$20 off' });
  assert.deepStrictEqual(winVerdict(readDetailsSheet(sheet('United States'))), { result: 'success', detail: '$20 off' });
  assert.deepStrictEqual(winVerdict(readDetailsSheet(sheet(null))), { result: 'success', detail: '$20 off' });
});

test('fine print ("may not be eligible") is never read as a rejection', () => {
  const before = 'promotions\napply';
  const after = `promotions\napply\n${sheet(null).toLowerCase()}`;
  assert.deepStrictEqual(classify(after, before), { result: 'success', detail: '$20 off' });
  assert.deepStrictEqual(classify('promotions\napply\nsorry, you are not eligible for this promotion', before),
    { result: 'rejected', detail: 'Not eligible for your account', said: 'sorry, you are not eligible for this promotion' });
});

// ── Extraction ───────────────────────────────────────────────────────────────

test('short or lowercase codes next to a spelled-out discount are found (Nov 2026 misses)', () => {
  assert.deepStrictEqual([...extractCodes(['Postmates $10 off $25+: GOBBLE\n\ndelivery only'])], ['GOBBLE']);
  assert.deepStrictEqual([...extractCodes(['Postmates $25 - $10, delivery only, exp 12/03\n\ncyberfeast'])], ['CYBERFEAST']);
  assert.deepStrictEqual([...extractCodes(['use code: cyberfeast at checkout'])], ['CYBERFEAST']);
  // One-word replies under a deal are not codes.
  assert.deepStrictEqual([...extractCodes(['$10 off worked for me\n\nthanks'])], []);
  assert.deepStrictEqual([...extractCodes(['$10 off $25+\n\nmaxed'])], []);
});

test('the site\'s own words are kept with a rejection', async () => {
  S().addToQueue(['NOPE1']);
  const said = 'sorry, you are not eligible for this promotion';
  const h = harness({ script: {
    'NOPE1@postmates': { result: 'rejected', detail: 'Not eligible for your account', said },
    'NOPE1@ubereats': { result: 'rejected', detail: 'Code not valid', said: 'promotion code is not valid' },
  } });
  await runApplyCodes({ deps: { ...harnessDeps(h), claimOffers: null } });
  const row = S().getProcessedDetails().find(r => r.code === 'NOPE1');
  assert.deepStrictEqual(row.said, { postmates: said, ubereats: 'promotion code is not valid' });
  assert.ok(state.getLog(20).some(e => e.type === 'code_result' && e.said === said));
});

test('forum image attachments are not codes', () => {
  assert.deepStrictEqual([...extractCodes(['image1920×1006 241 KB\n\nwhere do I order'])], []);
  assert.deepStrictEqual([...extractCodes(['cash back $5\n\nIMG_4414.PNG1179×2556 307 KB'])], []);
  assert.deepStrictEqual([...extractCodes(['IMG_46881320×1672 349 KB\nTX only: TXFOOTBALL2026'])], ['TXFOOTBALL2026']);
});

// ── Apply runs ───────────────────────────────────────────────────────────────

function harness({ offers = {}, script = {} } = {}) {
  const calls = [];
  const deps = {
    acquire: () => () => {},
    getPage: async () => ({}),
    closePage: async () => {},
    screenshot: async () => {},
    sleep: async () => {},
    claimOffers: async (page, platform) => {
      calls.push(`offers@${platform}`);
      return offers[platform] || { outcome: 'open', claimed: [], failed: [] };
    },
    applyCode: async (page, code, platform) => {
      calls.push(`${code}@${platform}`);
      const v = script[`${code}@${platform}`];
      if (!v) throw new Error(`unscripted ${code}@${platform}`);
      return v;
    },
  };
  const run = () => runApplyCodes({ deps });
  run.deps = deps;
  return { calls, run };
}
const harnessDeps = (h) => h.run.deps || {};

test('offers are claimed on both sites even with an empty queue, and recorded like codes', async () => {
  const h = harness({
    offers: {
      postmates: { outcome: 'open', claimed: [{ key: '$12 off\nuse by jan 1', title: '$12 off', result: 'success', detail: '$12 off' }], failed: [] },
      ubereats: { outcome: 'open', claimed: [{ key: '$5 off\nuse by jan 3', title: '$5 off', result: 'region_skip', detail: '$5 off — Houston only' }], failed: [] },
    },
  });
  const r = await h.run();
  assert.deepStrictEqual(h.calls, ['offers@postmates', 'offers@ubereats']);
  assert.strictEqual(r.applied, 0);
  assert.strictEqual(r.offersClaimed, 2);
  const rows = S().getProcessedDetails();
  assert.strictEqual(rows.length, 2);
  assert.match(rows[0].code, /^OFFER-PM-12OFF-[0-9A-F]{4}$/);
  assert.strictEqual(rows[0].result, 'success');
  assert.strictEqual(rows[0].sourceLabel, 'Offer');
  assert.match(rows[1].code, /^OFFER-UE-5OFF-[0-9A-F]{4}$/);
  assert.strictEqual(rows[1].platform, 'ubereats');
  assert.strictEqual(rows[1].result, 'region_skip');
  assert.strictEqual(S().getSavingsSummary().savedThisMonth, 12);
  assert.strictEqual(session.get('postmates'), true);
});

test('offers come before codes; a logged-out site is skipped; codes still run', async () => {
  session.set('ubereats', false);
  S().addToQueue(['AAA1']);
  const h = harness({ script: { 'AAA1@postmates': { result: 'success', detail: '$10 off' } } });
  const r = await h.run();
  assert.deepStrictEqual(h.calls, ['offers@postmates', 'AAA1@postmates']);
  assert.strictEqual(r.applied, 1);
  assert.strictEqual(r.offersClaimed, 0);
});

test('a rate limit while claiming stops the run with the codes still queued', async () => {
  S().addToQueue(['AAA1']);
  const h = harness({ offers: { postmates: { outcome: 'ratelimited', claimed: [], failed: [] } } });
  const r = await h.run();
  assert.deepStrictEqual(h.calls, ['offers@postmates']);
  assert.strictEqual(r.rateLimited, true);
  assert.deepStrictEqual(S().getQueue(), ['AAA1']);
});

test('with offers off and nothing queued, the browser is never opened', async () => {
  let opened = false;
  const r = await runApplyCodes({ deps: { acquire: () => () => {}, getPage: async () => { opened = true; return {}; }, closePage: async () => {}, claimOffers: null } });
  assert.strictEqual(opened, false);
  assert.strictEqual(r.applied, 0);
});

test('settings: claimOffers and macAlerts default on and must be booleans', () => {
  assert.strictEqual(settings.load().claimOffers, true);
  assert.strictEqual(settings.load().macAlerts, true);
  assert.ok(settings.validate({ claimOffers: 'yes' }).error);
  assert.deepStrictEqual(settings.validate({ macAlerts: false }).updates, { macAlerts: false });
});

test('the optional Reddit sign-in is remembered, and never raises a Mac alert', () => {
  session.set('reddit', true);
  session.forget('main');
  assert.strictEqual(session.get('reddit'), true);
  assert.strictEqual(require('../src/notify').loginNeeded('reddit'), false);
  session.set('reddit', null);
});
