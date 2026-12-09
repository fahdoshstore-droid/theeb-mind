// SYNTHETIC 1-minute bars, hand-built so each rule of the NY AM Sweep & Inversion strategy is exercised
// with known answers. They verify the rule implementation only — not profitability, not real market data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    ny, tradeDate, groupSessions, sessionLevels, lastFvg, sweepSession, orbSession, runStrategy,
    applyCosts, costPts, phase2Verdict, simulateFromEntry, DEFAULTS,
} from '../lib/sweep-strategy.mjs';

// Wednesday 15 Jan 2025 (EST, UTC−5). NY wall time → UTC ms.
const EST = 5;
const at = (date, hh, mm, off = EST) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d, hh + off, mm); };
const bar = (t, o, h, l, c, extra = {}) => ({ t, o, h, l, c, ...extra });

/** Previous session (trade date 2025-01-14): 100 bars 09:30–11:09 inside 21000–21020 → PDH 21020 / PDL 21000. */
function prevSession(extra) {
    const out = [];
    for (let i = 0; i < 100; i++) out.push(bar(at('2025-01-14', 9, 30) + i * 60000, 21010, 21020, 21000, 21010, extra));
    return out;
}
/** Overnight 18:00 (14th) → 09:29 (15th): range 21025–21060 → ONH 21060 / ONL `onl`. */
function overnight(onl = 21025, extra) {
    const out = [];
    const start = at('2025-01-14', 18, 0), end = at('2025-01-15', 9, 30);
    for (let t = start, i = 0; t < end; t += 60000, i++) {
        const h = i === 100 ? 21060 : 21055, l = i === 200 ? onl : 21045;
        out.push(bar(t, 21050, h, l, 21050, extra));
    }
    return out;
}
/** 1-minute path starting 09:30: rows [o,h,l,c]. */
function path(rows, startMin = 9 * 60 + 30, extra) {
    return rows.map(([o, h, l, c], i) => bar(at('2025-01-15', 0, startMin + i), o, h, l, c, extra));
}
const flat = (n, p = 21030) => Array.from({ length: n }, () => [p, p + 1, p - 1, p]);

// The reference short setup on ONH (21060):
const SHORT_SETUP = [
    [21050, 21052, 21048, 21051], // 09:30
    [21051, 21054, 21050, 21053], // 09:31  bar A (high 21054)
    [21053, 21059, 21053, 21058], // 09:32
    [21058, 21061, 21056, 21060], // 09:33  bar C (low 21056 > A.high) → bullish FVG 21054–21056
    [21060, 21064, 21059, 21061], // 09:34  sweep: high 21064 ≥ ONH + 2, close above → not yet reclaimed
    [21061, 21063, 21057, 21058], // 09:35  close 21058 < 21060 → raid confirmed (extreme 21064)
    [21058, 21058, 21052, 21053], // 09:36  close 21053 < FVG low 21054 → INVERSION
    [21053, 21055, 21045, 21046], // 09:37  entry bar: open 21053 · stop 21066 · risk 13 · target 21027
    [21046, 21048, 21038, 21040], // 09:38
    [21040, 21042, 21026, 21030], // 09:39  low 21026 ≤ 21027 → TARGET
];
function day(rows, opts = {}) {
    const extra = opts.contract ? { contract: opts.contract } : undefined;
    const bars = [...prevSession(opts.prevContract ? { contract: opts.prevContract } : extra), ...overnight(opts.onl, extra), ...path(rows, opts.startMin, extra)];
    return groupSessions(bars);
}
const evalDay = (rows, opts, fn = sweepSession) => { const s = day(rows, opts); return fn(s[1], s[0], opts.o || {}); };

// ── time ─────────────────────────────────────────────────────
test('New York time and Globex trade date (DST-aware)', () => {
    assert.equal(ny(at('2025-01-15', 9, 30)).min, 570);
    assert.equal(ny(Date.UTC(2025, 6, 15, 13, 30)).min, 570);               // July: EDT, 13:30 UTC = 09:30 NY
    assert.equal(tradeDate(at('2025-01-14', 17, 59)), '2025-01-14');
    assert.equal(tradeDate(at('2025-01-14', 18, 0)), '2025-01-15');
    assert.equal(tradeDate(at('2025-01-17', 18, 0)), '2025-01-18');          // Friday evening → next calendar date (no session normally)
});

test('levels: overnight and previous-day high/low', () => {
    const s = day(SHORT_SETUP);
    const L = Object.fromEntries(sessionLevels(s[1], s[0]).map((x) => [x.name, x.price]));
    assert.deepEqual(L, { ONH: 21060, ONL: 21025, PDH: 21020, PDL: 21000 });
});

test('FVG detection (bullish and bearish)', () => {
    const b = path(SHORT_SETUP);
    assert.deepEqual(lastFvg(b, 4, 'bull', 30), { kind: 'bull', idx: 3, low: 21054, high: 21056 });
    const bear = path([[100, 101, 99, 100], [100, 100, 95, 96], [96, 98, 90, 91]]);
    assert.deepEqual(lastFvg(bear, 2, 'bear', 30), { kind: 'bear', idx: 2, low: 98, high: 99 });
    assert.equal(lastFvg(bear, 2, 'bull', 30), null);
});

// ── full rule chain ──────────────────────────────────────────
test('reference setup: raid on ONH → reclaim → inversion → SHORT at next open, stop extreme+2, 2R target hit', () => {
    const r = evalDay(SHORT_SETUP, {});
    assert.ok(r.trade, JSON.stringify(r.skipped));
    const t = r.trade;
    assert.deepEqual([t.dir, t.level, t.entry, t.stop, t.riskPts, t.target, t.exit, t.grossPts], ['SHORT', 'ONH', 21053, 21066, 13, 21027, 'TARGET', 26]);
    assert.equal(ny(t.entryT).min, 9 * 60 + 37);
});

test('mirror LONG setup on ONL', () => {
    const rows = SHORT_SETUP.map(([o, h, l, c]) => [42100 - o, 42100 - l, 42100 - h, 42100 - c]); // reflect around 21050
    const bars = [...prevSession().map((b) => ({ ...b, h: 21100, l: 21080 })), ...overnight(21040).map((b, i) => ({ ...b, h: i === 300 ? 21075 : 21055, l: i === 100 ? 21040 : 21045 })), ...path(rows)];
    const s = groupSessions(bars);
    const r = sweepSession(s[1], s[0], {});
    assert.ok(r.trade, JSON.stringify(r.skipped));
    assert.deepEqual([r.trade.dir, r.trade.level, r.trade.entry, r.trade.stop, r.trade.target, r.trade.exit], ['LONG', 'ONL', 21047, 21034, 21073, 'TARGET']);
});

test('stop is checked first when the same bar touches stop and target', () => {
    const rows = [...SHORT_SETUP.slice(0, 8), [21046, 21070, 21020, 21040]];
    assert.equal(evalDay(rows, {}).trade.exit, 'STOP');
});

test('no trade when the stop would be more than 25 points away', () => {
    const rows = SHORT_SETUP.map((r, i) => (i === 4 ? [21060, 21090, 21059, 21061] : r)); // extreme 21090 → risk 39
    const r = evalDay(rows, {});
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => /> 25/.test(x.reason)));
});

test('no trade when an opposite level sits between entry and the 2R target', () => {
    const r = evalDay(SHORT_SETUP, { onl: 21040 });
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => /opposite level ONL/.test(x.reason)));
});

test('no trade without an FVG in the move into the sweep', () => {
    // remove every 3-bar gap: 09:32 low 21052 (= 09:30 high) and 09:33 low 21053 (< 09:31 high)
    const rows = SHORT_SETUP.map((r, i) => (i === 2 ? [21053, 21059, 21052, 21058] : i === 3 ? [21058, 21061, 21053, 21060] : r));
    const r = evalDay(rows, {});
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => /no FVG/.test(x.reason)));
});

test('no trade when price does not close back inside within 5 bars', () => {
    const rows = [...SHORT_SETUP.slice(0, 5), ...Array(5).fill([21061, 21063, 21061, 21062]), [21062, 21062, 21040, 21045]];
    const r = evalDay(rows, {});
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => /no reclaim within 5 bars/.test(x.reason)));
});

test('setup invalidated when the sweep extreme is exceeded before the inversion', () => {
    const rows = [...SHORT_SETUP.slice(0, 6), [21058, 21065, 21055, 21056], [21056, 21057, 21050, 21051]];
    const r = evalDay(rows, {});
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => /extreme broken/.test(x.reason)));
});

test('no entries at or after 11:00; positions are closed at 12:00', () => {
    const late = evalDay(SHORT_SETUP, { startMin: 10 * 60 + 52 });                      // inversion at 10:58, entry 10:59 → allowed
    assert.ok(late.trade);
    const tooLate = evalDay(SHORT_SETUP, { startMin: 10 * 60 + 54 });                   // entry would be 11:01
    assert.equal(tooLate.trade, null);
    const drift = [...SHORT_SETUP.slice(0, 8), ...flat(200, 21044)];                     // never reaches stop/target
    const t = evalDay(drift, {}).trade;
    assert.equal(t.exit, 'TIME'); assert.equal(ny(t.exitT - 60000).min, 11 * 60 + 59); assert.equal(t.exitPrice, 21044);
});

test('news window blocks the entry (30 min before to 15 min after)', () => {
    const news = [at('2025-01-15', 10, 0)];
    const r = evalDay(SHORT_SETUP, { o: { news } });
    assert.equal(r.trade, null); assert.ok(r.skipped.some((x) => x.reason === 'news window'));
    assert.ok(evalDay(SHORT_SETUP, { o: { news: [at('2025-01-15', 10, 30)] } }).trade);
});

test('sessions that span a contract roll are skipped', () => {
    const r = evalDay(SHORT_SETUP, { contract: 'NQH5', prevContract: 'NQZ4' });
    assert.equal(r.trade, null); assert.equal(r.skipped[0].reason, 'contract roll');
    assert.ok(evalDay(SHORT_SETUP, { contract: 'NQH5', prevContract: 'NQH5' }).trade);
});

test('one trade per session: a second valid setup the same day is not taken', () => {
    const rows = [...SHORT_SETUP, ...flat(20, 21030), ...SHORT_SETUP];
    const bars = [...prevSession(), ...overnight(), ...path(rows)];
    const res = runStrategy(bars, sweepSession);
    assert.equal(res.trades.length, 1); assert.equal(res.sessions, 2);
});

// ── baseline ─────────────────────────────────────────────────
test('ORB baseline: 09:30–09:45 range, breakout close, stop at the other side, 2R', () => {
    const rows = [...Array(15).fill([21050, 21055, 21045, 21050]), [21050, 21058, 21049, 21057], [21057, 21060, 21056, 21059], ...flat(5, 21070), [21070, 21100, 21069, 21099]];
    const r = evalDay(rows, {}, orbSession);
    assert.deepEqual([r.trade.dir, r.trade.entry, r.trade.stop, r.trade.riskPts, r.trade.target, r.trade.exit], ['LONG', 21057, 21045, 12, 21081, 'TARGET']);
});

// ── costs and verdict ────────────────────────────────────────
test('costs: % of notional per side plus slippage, converted to R', () => {
    assert.equal(Math.round(costPts(21053, { feePctPerSide: 0.01, slipPtsPerSide: 0.25 }) * 100) / 100, 4.71);
    const t = applyCosts([evalDay(SHORT_SETUP, {}).trade], { feePctPerSide: 0.01, slipPtsPerSide: 0.25 })[0];
    assert.equal(t.netPts, 21.29); assert.equal(t.r, Math.round((21.29 / 13) * 1000) / 1000);
    const heavy = applyCosts([evalDay(SHORT_SETUP, {}).trade], { feePctPerSide: 0.1, slipPtsPerSide: 0 })[0];
    assert.ok(heavy.r < 0, 'a winning 2R trade can lose money after fees');
});

test('phase-2 verdict refuses small samples and weak edges', () => {
    const v = phase2Verdict({ n: 40, expectancyLB95: 0.2, profitFactor: 2, stability: 1 });
    assert.equal(v.pass, false); assert.match(v.why[0], /n = 40/);
    assert.equal(phase2Verdict({ n: 150, expectancyLB95: 0.05, profitFactor: 1.3, stability: 0.75 }).pass, true);
    assert.equal(phase2Verdict({ n: 150, expectancyLB95: -0.01, profitFactor: 1.3, stability: 0.75 }).pass, false);
});

test('rule parameters match the approved specification', () => {
    assert.deepEqual([DEFAULTS.sweepPts, DEFAULTS.reclaimBars, DEFAULTS.stopBufferPts, DEFAULTS.maxRiskPts, DEFAULTS.rr, DEFAULTS.entryStart, DEFAULTS.entryEnd, DEFAULTS.flatAt, DEFAULTS.newsPreMin, DEFAULTS.newsPostMin],
        [2, 5, 2, 25, 2, 570, 660, 720, 30, 15]);
    assert.equal(simulateFromEntry([], 0, 'LONG', 1, 0, 2, DEFAULTS), null);
});

// ── command line ─────────────────────────────────────────────
test('CLI: runs on a 1-minute CSV and refuses other spacings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
    const s = day(SHORT_SETUP);
    const rows = ['timestamp,open,high,low,close', ...[...s[0].bars, ...s[1].bars].map((b) => `${new Date(b.t).toISOString()},${b.o},${b.h},${b.l},${b.c}`)];
    writeFileSync(join(dir, 'm1.csv'), rows.join('\n'));
    const script = fileURLToPath(new URL('../scripts/backtest-sweep.mjs', import.meta.url));
    const out = execFileSync(process.execPath, [script, '--csv', join(dir, 'm1.csv'), '--fees', '0,0.01', '--out', join(dir, 'r.json')], { encoding: 'utf8' });
    assert.match(out, /SWEEP_INVERSION\s+n=\s+1/); assert.match(out, /FAIL: n = 1 \(< 100\)/); assert.match(out, /news filter OFF/);
    const five = ['timestamp,open,high,low,close', ...Array.from({ length: 50 }, (_, i) => `${new Date(at('2025-01-15', 9, 30) + i * 300000).toISOString()},1,2,0,1`)];
    writeFileSync(join(dir, 'm5.csv'), five.join('\n'));
    assert.throws(() => execFileSync(process.execPath, [script, '--csv', join(dir, 'm5.csv')], { stdio: 'pipe' }), (e) => e.status === 2 && /1-minute/.test(String(e.stderr)));
});
