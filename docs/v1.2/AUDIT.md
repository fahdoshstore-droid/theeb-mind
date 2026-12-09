# THEEB INTELLIGENCE v1.2 — Phase 1 Audit (read-only)

Date: 2026-12-09 · Scope: `fahdoshstore-droid/theeb-mind` (all 8 branches), `fahdoshstore-droid/AutoClaim-AI`, this cloud container.
No source code was modified during this audit.

## 0. Headline finding — the v1.1 codebase described in the brief was not found

The brief describes "THEEB INTELLIGENCE v1.1": a **Python** local memory prototype with a **CLI**, SQLite memory,
decision logging, an **approval workflow**, audit logging, and **conflict detection**.

Searched: every branch of `theeb-mind`, all 62 commits, the two tarballs + zip in `attached_assets/`, and `AutoClaim-AI`.

| Expected v1.1 component | Found? | Evidence |
|---|---|---|
| Python runtime | **No** | Only `.py` files anywhere: `deliverables/ada2ai-backend-patch/{base/graph.py,test_graph_patch.py}` on branch `claude/ada2ai-visual-redesign-s03zb6` (an Ada2AI metric patch, unrelated). |
| CLI | **No** | No argv/commander/argparse entry point. `scripts/src/hello.ts` is a stub. |
| General knowledge/fact memory | **No** | `memory_fingerprints` stores *trade-setup* fingerprints only (instrument/timeframe/killzone/grade). |
| Conflict detection | **No** | Only SQL `ON CONFLICT … DO UPDATE` upserts — these *overwrite* silently, the opposite of what v1.2 requires. |
| Approval workflow | **No** | Zero matches for approv* in server source. |
| Audit logging | **Defined, never called** | `appendAuditLog()` in `modules/audit/audit.service.ts` has no call sites; `audit_events` table is never written. |
| Decision logging | **Yes (trading only)** | `decisions` table + `decision.service.ts` log *trade* decisions (long/short/no_trade), not general decisions. |
| Project namespaces (Ada2AI, DamageAI, …) | **No** | Single-domain schema keyed by `user_id`. |
| Source / confidence / previous value / history on memory rows | **No** | `decisions.version` column exists but no history table. |

What `theeb-mind` actually is: **Theeb Mind (ذيب مايند)**, a TypeScript pnpm monorepo — an Arabic RTL trading-decision
audit web app (Express + better-sqlite3 API, React/Vite frontend, pitch deck). `AutoClaim-AI` is a Node/Vercel
demo for car-accident claims (mock data). Neither is a Python personal-intelligence runtime.

## 1. Hermes

- **Not present in this environment.** No `hermes` binary, no `~/.hermes`, nothing named hermes on disk.
- No folder on the user's Mac is shared with this session (Remote Control lists none), so the real Hermes
  install **could not be inspected**.
- Only trace in the repos: `attached_assets/Pasted-Theebhermes-Jul-16-2026…txt` — a pasted chat transcript from an
  agent named "Theebhermes" producing an architecture doc for Theeb Mind. It shows Hermes *can read a codebase and
  write reports*; it reveals **no API, CLI, plugin, MCP, or memory interface**.
- Conclusion: **every Hermes integration capability is UNVERIFIED.** Per the brief, nothing may be invented.

## 2. What works (verified by running)

- `pnpm install --frozen-lockfile` — OK (Node 22.23, pnpm 10.28).
- `pnpm --filter @workspace/api-server test` — **85 tests, 26 suites, 85 pass, 0 fail** (node:test, ~1.1 s).
  Covers COT parsers, journal, market routes, memory engine, performance, verify.
- SQLite with WAL + foreign keys; schema auto-applied at startup via `CREATE TABLE IF NOT EXISTS`.
- Env config validated with zod (`ANTHROPIC_API_KEY` optional, `PORT`, `NODE_ENV`, `DB_PATH`); no hardcoded secrets
  found in server config. Note: README publishes a demo API key `user-1_devkey`.

Not run in this audit: frontend tests (`artifacts/theeb-mind/test/*`), typecheck, the app on macOS/arm64.

## 3. Incomplete / needs modification (if Theeb Mind is the base)

1. Audit log is dead code — never written.
2. Upserts overwrite history (`failure_patterns`, `trade_intelligence_cache`, `weekly_bias`, `macro_narratives`).
3. No migration system on `main` (a `migrations.ts` exists only on branch `claude/theeb-mind-trading-dashboard-nl5zv7`).
4. Default prod DB path is `/tmp` (per replit.md) — not durable across reboots.
5. No backup/restore procedure.
6. Auth is a static `X-Api-Key` scheme intended for demo.

## 4. Reusable

- SQLite access layer pattern (`db/db.ts`, prepared-statement registry), zod env loader, the `audit_events` table
  shape, the test harness style (node:test + tsx, offline fetch stubs), memory-engine lessons recorded in
  `.agents/memory/memory-engine.md`.

## 5. Integration risks

| Risk | Severity |
|---|---|
| Building a "Hermes adapter" without seeing Hermes → fake integration | **High** |
| Brief mandates Python; existing reusable code is TypeScript → language split or rewrite | High |
| Mixing a personal multi-project knowledge store into a trading web app breaks project isolation | High |
| Target is macOS arm64 (Mac Mini M4); only Linux x86 can be tested here — `better-sqlite3` native build untested on target | Medium |
| No Mac attached → acceptance criterion #1 ("runtime starts on target") cannot be verified from this session | Medium |

## 6. Decisions needed before Phase 2

1. **Where is v1.1?** If it exists elsewhere (local Mac folder, another repo), it must be provided — otherwise v1.2
   is effectively a new build, not an upgrade.
2. **Hermes access:** share the Hermes folder via Remote Control, or paste `hermes --help` / its config / docs, so
   the adapter can target a verified interface. Otherwise the adapter ships as an interface + documented as PENDING.
3. **Language & location:** new standalone Python package (as the brief specifies) in a new directory/repo, vs.
   extending the TypeScript Theeb Mind server.
