#!/usr/bin/env node
// Phase-1/2 backtest for the NY AM Sweep & Inversion strategy vs the 09:30–09:45 ORB baseline.
// Real data only: a 1-minute NQ CSV (timestamp,open,high,low,close[,volume][,symbol|contract]).
//
//   node scripts/backtest-sweep.mjs --csv nq_1m.csv --tz America/Chicago \
//        [--fees 0,0.005,0.01,0.02] [--slip 0.25] [--news high_impact.csv] [--out report.json]
//
//   --fees  fee % of notional PER SIDE, comma-separated scenarios (Vest's real fee is unknown → several)
//   --slip  slippage in points per side (default 0.25 = 1 NQ tick)
//   --news  file with one high-impact event time per line (ISO with offset, or "YYYY-MM-DD HH:MM" New York)
// Exit codes: 0 report produced · 2 error (bad input / not 1-minute data)
import { readFileSync, writeFileSync } from 'node:fs';
import { loadCSVBars, parseTimestamp } from '../lib/nq-data.mjs';
import { computeStats } from '../lib/edge-stats.mjs';
import { runStrategy, sweepSession, orbSession, applyCosts, phase2Verdict, DEFAULTS } from '../lib/sweep-strategy.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };

async function main() {
    const csv = opt('csv');
    if (!csv) throw new Error('--csv <1-minute NQ file> is required');
    const tz = opt('tz', process.env.NQ_CSV_TZ || 'UTC');
    const fees = opt('fees', '0,0.005,0.01,0.02').split(',').map(Number).filter((x) => x >= 0);
    const slip = Number(opt('slip', '0.25'));
    const newsFile = opt('news');
    const news = newsFile ? readFileSync(newsFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        .map((s) => parseTimestamp(s, 'America/New_York')).filter(Number.isFinite) : null;

    const data = await loadCSVBars({ path: csv, tz });
    if (data.baseTf !== '1m') throw new Error(`data must be 1-minute bars (detected ${data.baseTf})`);
    const bars = data.bars;
    const o = { news };

    const runs = { SWEEP_INVERSION: runStrategy(bars, sweepSession, o), ORB_15: runStrategy(bars, orbSession, o) };
    const scenarios = [];
    for (const fee of fees) {
        const cost = { feePctPerSide: fee, slipPtsPerSide: slip };
        const row = { feePctPerSide: fee, slipPtsPerSide: slip, strategies: {} };
        for (const [name, r] of Object.entries(runs)) {
            const t = applyCosts(r.trades, cost);
            const st = computeStats(t);
            row.strategies[name] = { stats: st, verdict: phase2Verdict(st), avgCostPts: t.length ? Math.round((t.reduce((a, x) => a + x.costPts, 0) / t.length) * 100) / 100 : null };
        }
        const s = row.strategies.SWEEP_INVERSION.stats, b = row.strategies.ORB_15.stats;
        row.beatsBaseline = s.expectancy != null && b.expectancy != null ? s.expectancy > b.expectancy : null;
        scenarios.push(row);
    }

    const report = {
        generatedAt: new Date().toISOString(), source: data.provider, timezoneOfNaiveTimestamps: tz,
        coverage: { firstBar: new Date(bars[0].t).toISOString(), lastBar: new Date(bars.at(-1).t).toISOString(), bars: bars.length, droppedRows: data.dropped, duplicateRows: data.duplicates },
        rules: DEFAULTS, newsFilterApplied: Boolean(news), newsEvents: news ? news.length : 0,
        sessions: { SWEEP_INVERSION: runs.SWEEP_INVERSION.sessions, ORB_15: runs.ORB_15.sessions },
        skipped: { SWEEP_INVERSION: runs.SWEEP_INVERSION.skipped, ORB_15: runs.ORB_15.skipped },
        scenarios,
        trades: { SWEEP_INVERSION: runs.SWEEP_INVERSION.trades, ORB_15: runs.ORB_15.trades },
        notes: [
            'Same-bar stop/target is counted as STOP (conservative).',
            'Fills: market at the open of the bar after the signal; no queue/latency modelling beyond --slip.',
            news ? 'News filter applied from the supplied event list.' : 'News filter NOT applied (no --news file): results include news days.',
            'Results are on CME NQ data. Vest perpetual prices, spread, funding and fees differ; re-check in the forward test.',
        ],
    };
    const out = opt('out');
    if (out) writeFileSync(out, JSON.stringify(report, null, 2));

    console.log(`Data: ${report.coverage.firstBar} → ${report.coverage.lastBar} · ${bars.length} bars · ${report.sessions.SWEEP_INVERSION} weekday sessions · news filter ${news ? 'ON' : 'OFF'}`);
    for (const sc of scenarios) {
        console.log(`\nFees ${sc.feePctPerSide}% per side + slippage ${sc.slipPtsPerSide} pts per side`);
        for (const [name, x] of Object.entries(sc.strategies)) {
            const st = x.stats;
            console.log(`  ${name.padEnd(16)} n=${String(st.n).padStart(4)}  win=${st.winRate}  E=${st.expectancy}R  LB95=${st.expectancyLB95}  PF=${st.profitFactor}  avgCost=${x.avgCostPts}pts  → ${x.verdict.pass ? 'PASS' : 'FAIL: ' + x.verdict.why.join('; ')}`);
        }
        console.log(`  beats ORB baseline: ${sc.beatsBaseline}`);
    }
    if (out) console.log(`\nFull report: ${out}`);
}

main().catch((e) => { console.error('backtest-sweep:', e.message); process.exit(2); });
