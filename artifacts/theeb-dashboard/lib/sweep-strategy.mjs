// ═══════════════════════════════════════════════════════════════
// NY AM Sweep & Inversion — mechanical NQ strategy (research / backtest only).
// No order execution. Rules approved by the user (all times America/New_York, DST-aware):
//
//   Time      entries 09:30–11:00 only; any open position is closed at 12:00
//   Levels    overnight high/low (18:00 → 09:30) and previous Globex day high/low (18:00 → 17:00)
//   Raid      price trades ≥ 2 pts beyond a level, then a 1m bar CLOSES back inside within 5 bars
//   Inversion the last FVG formed in the direction of the sweep (1m); a 1m bar CLOSES through
//             its far edge (bullish FVG low edge for a high sweep, bearish FVG high edge for a low sweep)
//   Entry     open of the next bar
//   Stop      sweep extreme ± 2 pts; if the stop is > 25 pts away → no trade
//   Target    2R; if an opposite level lies between entry and the 2R target → no trade
//   Limit     one trade per session (strategy definition, tested as such)
//   News      no entry from 30 min before to 15 min after a high-impact event (needs an event list)
//
// Baseline for comparison: 09:30–09:45 opening-range breakout with the same stop cap, 2R target
// and 12:00 time exit.
//
// Every bar is { t: ms UTC of bar START, o, h, l, c, contract? } on 1-minute spacing.
// Same-bar stop/target ambiguity is resolved STOP FIRST (conservative).
// ═══════════════════════════════════════════════════════════════

export const DEFAULTS = Object.freeze({
    sweepPts: 2,            // break beyond the level
    reclaimBars: 5,         // close back inside within this many bars (including the breaking bar)
    fvgLookback: 30,        // bars searched back from the sweep extreme for the last FVG
    stopBufferPts: 2,
    maxRiskPts: 25,
    rr: 2,
    entryStart: 9 * 60 + 30,
    entryEnd: 11 * 60,      // entry bar must START before 11:00
    flatAt: 12 * 60,        // positions closed at the close of the last bar before 12:00
    newsPreMin: 30,
    newsPostMin: 15,
    orbEnd: 9 * 60 + 45,
});

// ── New York time ─────────────────────────────────────────────
const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short',
});
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const nyCache = new Map();
export function ny(t) {
    const key = Math.floor(t / 60000);
    let v = nyCache.get(key);
    if (v) return v;
    const p = {};
    for (const x of fmt.formatToParts(new Date(t))) p[x.type] = x.value;
    v = { date: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute), wd: WD[p.weekday] };
    if (nyCache.size > 500000) nyCache.clear();
    nyCache.set(key, v);
    return v;
}

/** CME Globex trading date: the session that opens 18:00 ET belongs to the next calendar day. */
export function tradeDate(t) {
    const n = ny(t);
    if (n.min < 18 * 60) return n.date;
    const d = new Date(n.date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
}

// ── Sessions ──────────────────────────────────────────────────
/** Groups bars (sorted by t) into Globex trading days: [{ date, bars }]. */
export function groupSessions(bars) {
    const out = [];
    let cur = null;
    for (const b of bars) {
        const d = tradeDate(b.t);
        if (!cur || cur.date !== d) { cur = { date: d, bars: [] }; out.push(cur); }
        cur.bars.push(b);
    }
    return out;
}

const hi = (bs) => bs.reduce((m, b) => Math.max(m, b.h), -Infinity);
const lo = (bs) => bs.reduce((m, b) => Math.min(m, b.l), Infinity);

/** Levels for one session: overnight high/low and previous Globex day high/low. */
export function sessionLevels(session, prevSession) {
    const overnight = session.bars.filter((b) => { const m = ny(b.t).min; return m >= 18 * 60 || m < 9 * 60 + 30; });
    const levels = [];
    if (overnight.length >= 30) {
        levels.push({ name: 'ONH', side: 'high', price: hi(overnight) });
        levels.push({ name: 'ONL', side: 'low', price: lo(overnight) });
    }
    if (prevSession && prevSession.bars.length >= 60) {
        levels.push({ name: 'PDH', side: 'high', price: hi(prevSession.bars) });
        levels.push({ name: 'PDL', side: 'low', price: lo(prevSession.bars) });
    }
    return levels;
}

// ── FVG ───────────────────────────────────────────────────────
/** Last FVG of the requested kind whose third bar is at or before `endIdx` (searching back `lookback` bars). */
export function lastFvg(bars, endIdx, kind, lookback) {
    for (let i = endIdx; i >= 2 && i >= endIdx - lookback; i--) {
        const a = bars[i - 2], c = bars[i];
        if (kind === 'bull' && c.l > a.h) return { kind, idx: i, low: a.h, high: c.l };
        if (kind === 'bear' && c.h < a.l) return { kind, idx: i, low: c.h, high: a.l };
    }
    return null;
}

// ── Trade simulation ─────────────────────────────────────────
/** Simulates from the entry bar (market fill at its open) until stop, target or the 12:00 flat time. */
export function simulateFromEntry(bars, k, dir, entry, stop, target, o) {
    let last = null;
    for (let i = k; i < bars.length; i++) {
        const b = bars[i];
        if (ny(b.t).min >= o.flatAt || tradeDate(b.t) !== tradeDate(bars[k].t)) break;
        last = b;
        const hitStop = dir === 'LONG' ? b.l <= stop : b.h >= stop;
        const hitTgt = dir === 'LONG' ? b.h >= target : b.l <= target;
        if (hitStop) return { exit: 'STOP', exitPrice: stop, exitT: b.t + 60000 };
        if (hitTgt) return { exit: 'TARGET', exitPrice: target, exitT: b.t + 60000 };
    }
    if (!last) return null;
    return { exit: 'TIME', exitPrice: last.c, exitT: last.t + 60000 };
}

/** Round-trip cost in points: percentage fee on notional per side + slippage per side. */
export function costPts(price, cost) {
    return price * ((cost.feePctPerSide || 0) / 100) * 2 + (cost.slipPtsPerSide || 0) * 2;
}

function newsBlocked(t, news, o) {
    if (!news) return false;
    return news.some((e) => t >= e - o.newsPreMin * 60000 && t <= e + o.newsPostMin * 60000);
}

function finishTrade(strategy, day, bars, k, dir, entry, stop, target, meta, o) {
    const sim = simulateFromEntry(bars, k, dir, entry, stop, target, o);
    if (!sim) return null;
    const risk = Math.abs(entry - stop);
    const pts = (sim.exitPrice - entry) * (dir === 'LONG' ? 1 : -1);
    return { strategy, date: day, dir, entryT: bars[k].t, entry, stop, target, riskPts: risk, ...sim, grossPts: Math.round(pts * 100) / 100, ...meta };
}

const sameContract = (bs) => { const c = bs.find((b) => b.contract)?.contract; return !c || bs.every((b) => !b.contract || b.contract === c); };

// ── Strategy: NY AM Sweep & Inversion ────────────────────────
/** Evaluates one session. Returns { trade | null, skipped: [{reason, ...}] }. */
export function sweepSession(session, prevSession, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const skipped = [];
    const bars = session.bars;
    if (prevSession && !sameContract([...prevSession.bars, ...bars])) return { trade: null, skipped: [{ reason: 'contract roll' }] };
    const levels = sessionLevels(session, prevSession);
    if (!levels.length) return { trade: null, skipped: [{ reason: 'insufficient data for levels' }] };
    const st = levels.map((L) => ({ L, state: 'idle', firstIdx: -1, extreme: null, extremeIdx: -1, fvg: null }));

    for (let j = 0; j < bars.length; j++) {
        const b = bars[j], m = ny(b.t).min;
        if (m < o.entryStart || m >= o.entryEnd) continue;
        for (const s of st) {
            if (s.state === 'done') continue;
            const high = s.L.side === 'high';
            if (s.state === 'idle') {
                if (high ? b.h >= s.L.price + o.sweepPts : b.l <= s.L.price - o.sweepPts) {
                    s.state = 'swept'; s.firstIdx = j; s.extreme = high ? b.h : b.l; s.extremeIdx = j;
                } else continue;
            }
            if (s.state === 'swept') {
                if (high ? b.h > s.extreme : b.l < s.extreme) { s.extreme = high ? b.h : b.l; s.extremeIdx = j; }
                if (high ? b.c < s.L.price : b.c > s.L.price) {
                    s.state = 'confirmed';
                    s.fvg = lastFvg(bars, s.extremeIdx, high ? 'bull' : 'bear', o.fvgLookback);
                    if (!s.fvg) { s.state = 'done'; skipped.push({ reason: 'no FVG before sweep', level: s.L.name }); continue; }
                } else {
                    if (j - s.firstIdx + 1 >= o.reclaimBars) { s.state = 'done'; skipped.push({ reason: 'no reclaim within 5 bars', level: s.L.name }); }
                    continue;
                }
            }
            if (s.state === 'confirmed') {
                if (j > s.firstIdx && (high ? b.h > s.extreme : b.l < s.extreme)) { s.state = 'done'; skipped.push({ reason: 'sweep extreme broken before inversion', level: s.L.name }); continue; }
                const inverted = high ? b.c < s.fvg.low : b.c > s.fvg.high;
                if (!inverted) continue;
                s.state = 'done';
                const k = j + 1, nb = bars[k];
                if (!nb || nb.t - b.t > 2 * 60000 || ny(nb.t).min >= o.entryEnd) { skipped.push({ reason: 'no entry bar before 11:00', level: s.L.name }); continue; }
                if (newsBlocked(nb.t, o.news, o)) { skipped.push({ reason: 'news window', level: s.L.name }); continue; }
                const dir = high ? 'SHORT' : 'LONG';
                const entry = nb.o;
                const stop = high ? s.extreme + o.stopBufferPts : s.extreme - o.stopBufferPts;
                const risk = high ? stop - entry : entry - stop;
                if (!(risk > 0)) { skipped.push({ reason: 'entry beyond stop', level: s.L.name }); continue; }
                if (risk > o.maxRiskPts) { skipped.push({ reason: `stop ${Math.round(risk * 100) / 100} pts > ${o.maxRiskPts}`, level: s.L.name }); continue; }
                const target = high ? entry - o.rr * risk : entry + o.rr * risk;
                const blocker = levels.find((x) => x !== s.L && (high ? x.side === 'low' && x.price < entry && x.price > target : x.side === 'high' && x.price > entry && x.price < target));
                if (blocker) { skipped.push({ reason: `opposite level ${blocker.name} before 2R target`, level: s.L.name }); continue; }
                const trade = finishTrade('SWEEP_INVERSION', session.date, bars, k, dir, entry, stop, target,
                    { level: s.L.name, levelPrice: s.L.price, sweepExtreme: s.extreme, fvg: { low: s.fvg.low, high: s.fvg.high } }, o);
                if (trade) return { trade, skipped };
            }
        }
    }
    return { trade: null, skipped };
}

// ── Baseline: 09:30–09:45 opening-range breakout ─────────────
export function orbSession(session, prevSession, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const bars = session.bars;
    if (prevSession && !sameContract([...prevSession.bars, ...bars])) return { trade: null, skipped: [{ reason: 'contract roll' }] };
    const range = bars.filter((b) => { const m = ny(b.t).min; return m >= o.entryStart && m < o.orbEnd; });
    if (range.length < 10) return { trade: null, skipped: [{ reason: 'insufficient opening-range bars' }] };
    const rh = hi(range), rl = lo(range);
    for (let j = 0; j < bars.length; j++) {
        const b = bars[j], m = ny(b.t).min;
        if (m < o.orbEnd || m >= o.entryEnd) continue;
        const dir = b.c > rh ? 'LONG' : b.c < rl ? 'SHORT' : null;
        if (!dir) continue;
        const k = j + 1, nb = bars[k];
        if (!nb || nb.t - b.t > 2 * 60000 || ny(nb.t).min >= o.entryEnd) return { trade: null, skipped: [{ reason: 'no entry bar before 11:00' }] };
        if (newsBlocked(nb.t, o.news, o)) return { trade: null, skipped: [{ reason: 'news window' }] };
        const entry = nb.o, stop = dir === 'LONG' ? rl : rh;
        const risk = dir === 'LONG' ? entry - stop : stop - entry;
        if (!(risk > 0)) return { trade: null, skipped: [{ reason: 'entry beyond stop' }] };
        if (risk > o.maxRiskPts) return { trade: null, skipped: [{ reason: `stop ${Math.round(risk * 100) / 100} pts > ${o.maxRiskPts}` }] };
        const target = dir === 'LONG' ? entry + o.rr * risk : entry - o.rr * risk;
        return { trade: finishTrade('ORB_15', session.date, bars, k, dir, entry, stop, target, { rangeHigh: rh, rangeLow: rl }, o), skipped: [] };
    }
    return { trade: null, skipped: [] };
}

// ── Runner ───────────────────────────────────────────────────
/** Runs a strategy over every weekday session. Returns { trades, sessions, skipped: {reason: count} }. */
export function runStrategy(bars, sessionFn, opts = {}) {
    const sessions = groupSessions(bars);
    const trades = [], skipped = {};
    let evaluated = 0;
    for (let i = 0; i < sessions.length; i++) {
        const s = sessions[i];
        const wd = new Date(s.date + 'T12:00:00Z').getUTCDay();
        if (wd === 0 || wd === 6) continue;
        evaluated++;
        const prev = i > 0 ? sessions[i - 1] : null;
        const r = sessionFn(s, prev, opts);
        if (r.trade) trades.push(r.trade);
        for (const x of r.skipped) { const key = x.reason.replace(/[\d.]+ pts/, 'N pts'); skipped[key] = (skipped[key] || 0) + 1; }
    }
    return { trades, sessions: evaluated, skipped };
}

/** Adds net results for a cost model: R = (gross pts − round-trip cost pts) / risk pts. */
export function applyCosts(trades, cost) {
    return trades.map((t) => {
        const c = costPts(t.entry, cost);
        const net = t.grossPts - c;
        return { ...t, costPts: Math.round(c * 100) / 100, netPts: Math.round(net * 100) / 100, r: Math.round((net / t.riskPts) * 1000) / 1000, t: t.entryT };
    });
}

/** Phase-2 pass criteria (agreed): n ≥ 100, expectancy LB95 > 0, PF ≥ 1.2, positive in ≥ 3/4 periods. */
export function phase2Verdict(st) {
    const why = [];
    if (st.n < 100) why.push(`n = ${st.n} (< 100)`);
    if (!(st.expectancyLB95 > 0)) why.push(`expectancy 95% lower bound ${st.expectancyLB95} ≤ 0`);
    if (!(st.profitFactor >= 1.2)) why.push(`profit factor ${st.profitFactor} < 1.2`);
    if (!(st.stability >= 0.75)) why.push(`positive in ${Math.round((st.stability || 0) * 4)}/4 periods`);
    return { pass: why.length === 0, why };
}
