# SignalProof Architecture

## 1. System Overview

**SignalProof** is a zero-dependency JavaScript/Node.js workbench and CLI for inspecting low-voltage electronics signal captures (`time_s,value` CSVs) with strict architectural separation between **deterministic DSP measurement** and **evidence-gated LLM explanation**. Every numerical metric (`E1`–`E6`), spectral power calculation, and heuristic flag (`clipping`, `timing`, `hum`, `flat`, `spectrum-unavailable`, `no-flags`) is computed locally in deterministic JavaScript (`engine.mjs`, `comparison.mjs`) without network access; optional bilingual explanations from Meta Muse Spark Open (`api/analyze.mjs`) receive only derived summary objects—never raw voltage samples—and must pass strict schema, prototype-pollution, and ID-subset validation before display.

---

## 2. System Context & Data Flow

```mermaid
graph TD
  CSV["CSV Capture / Synthetic Presets (64..32768 rows)"] -->|"Browser ES Module"| UI["app.mjs + index.html (Interactive Browser Workbench)"]
  CSV -->|"Terminal CLI"| CLI["cli.mjs (Bench Inspector CLI)"]
  CSV -->|"HTTP POST /api/analyze (<= 2 MB)"| SRV["server.mjs (Loopback Node HTTP Server)"]

  UI --> ENG["engine.mjs (Deterministic DSP, Hann Radix-2 FFT, E1-E6)"]
  UI --> CMP["comparison.mjs (Pinned Reference Delta Engine)"]
  CLI --> ENG
  CLI --> CMP

  UI -->|"Recorded Mode (0-3.3 V Built-ins)"| REC["docs/verified_live_responses.json (Archived Responses)"]
  UI -->|"Live Mode (Origin + Optional Bearer Token)"| SRV

  SRV -->|"Origin + Body Limit + Local Socket Check"| API["api/analyze.mjs (handle / explain / validateExplanation)"]
  CLI -->|"--explain"| API
  API -->|"Server-Side Recomputation"| ENG

  API -->|"Derived E1-E6 + Fixed Findings + Limits ONLY"| PROV["Fireworks AI or Baseten (Meta Muse Spark Open)"]
  PROV -->|"JSON Explanation"| VAL["validateExplanation() (ID-Subset + Anti-Pollution Gate)"]
  VAL -->|"Validated Live Explanation or Unavailable Fallback"| UI

  AUD["tests/benchmark-audit.mjs"] -->|"Verify & Deduplicate"| ARCH["docs/stress_benchmark.json + local_live_matrix.json"]
```

---

## 3. Evidence-Gated Analysis & Explanation Pipeline

```mermaid
sequenceDiagram
  participant U as "User (Browser UI or CLI)"
  participant E as "engine.mjs (analyze)"
  participant S as "server.mjs (HTTP Boundary)"
  participant A as "api/analyze.mjs (handle / explain)"
  participant M as "Muse Spark Open (Fireworks / Baseten)"

  U->>E: parseCSV(text) + analyze(rows, {railMin, railMax})
  E->>E: Validate monotonicity, ADC range, median step (fs), gaps & RMS jitter
  alt gaps == 0 AND jitter <= 2% AND duration >= 1s AND fs >= 120Hz AND df <= 1Hz
    E->>E: Hann-windowed radix-2 FFT on first 2^k block -> compute E4 (48-52 Hz share)
  else Capture fails spectral preconditions
    E->>E: Withhold spectrum (E4 = null, finding = "spectrum-unavailable")
  end
  E-->>U: Deterministic Report (E1-E6, findings, spectrum, spectralWindow, limits)

  opt Live Explanation Requested
    U->>S: POST /api/analyze {rows, options, explain: true, language}
    S->>S: Enforce Origin == Host and stream size <= 2,000,000 bytes
    S->>A: handle(body, headers, fetch, isLoopbackSocket, requestBudget)
    A->>A: Enforce timingSafeEqual(SIGNALPROOF_ACCESS_TOKEN) when non-local or token configured
    alt Unauthorized
      A-->>S: 403 error
      S-->>U: no-store 403 response
    end
    A->>A: Exempt loopback; otherwise enforce 120/min measurements and 6/min owner explanations
    alt Budget exceeded
      A-->>S: 429 + Retry-After
      S-->>U: no-store 429 response
    end
    A->>E: Recompute analyze(body.rows, body.options) on server
    A->>M: POST /v1/chat/completions {findings, evidence, limits} (25s timeout)
    M-->>A: JSON {summary, evidenceIds, findingIds, uncertainty}
    A->>A: validateExplanation() -> reject unknown/duplicate IDs or prototype keys
    A-->>U: {report, explanation: {status: "live" | "unavailable" | "unconfigured"}}
  end
```

---

## 4. Module Breakdown

| Module / Path | Primary Responsibility |
| :--- | :--- |
| `engine.mjs` | Zero-dependency DSP core shared between browser and Node.js: BOM-tolerant strict `parseCSV()` (64–32,768 rows, $\le 2\text{ MB}$), synthetic waveform generator `demo()`, radix-2 Cooley–Tukey `spectrum()` with Hann windowing and DC subtraction, and `analyze()` producing `E1`–`E6` evidence items plus heuristic findings. |
| `comparison.mjs` | `compareReports(reference, current)` enforcing identical ADC rails, matching sample rate ($\le 10^{-6}$ relative tolerance), and equal sample count while preserving `null` (`Unavailable`) deltas whenever either capture withholds `E4`. |
| `api/analyze.mjs` | Server/serverless inference boundary: `resolveProvider()` (Fireworks precedence over Baseten), `validateExplanation()` (prototype-pollution guard, summary/uncertainty length caps, non-empty deduplicated subset checks against `report.evidence` and `report.findings`), `explain()` (25 s `AbortSignal.timeout`, `finish_reason === 'stop'` check, Markdown fence stripper), `handle()`, per-instance rolling-minute `createRequestBudget()` counters, and default serverless `handler()`. |
| `server.mjs` | Zero-dependency `node:http` server (`127.0.0.1:8789` default) enforcing same-origin `POST /api/analyze`, streaming 2 MB request cap, socket-level loopback detection (`req.socket.remoteAddress`, immune to `Host` header spoofing), explicit static-file `Set` allowlist, `X-Content-Type-Options: nosniff`, and strict `Content-Security-Policy`. |
| `app.mjs` / `index.html` / `style.css` | Static browser workbench rendering dual HTML5 2D canvases (0.7 s voltage trace with gap breaks + 0–120 Hz power spectrum), expandable `<details>` evidence ledger, pinned reference comparison table, `recorded` vs `live` explanation selector with monotonic `revision` race cancellation, and token-free JSON report export. |
| `cli.mjs` | Terminal inspector (`--demo`, `--file`, `--compare`, `--compare-demo`, `--explain`, `--lang`, `--json`) rendering ASCII tables, Unicode sparklines, 10 Hz band bars, and deterministic `WITHHELD` comparison fallbacks. |
| `modal_app.py` | Optional Modal container recipe wrapping `node /app/server.mjs` behind a `signalproof-owner` secret (never auto-deployed). |
| `tests/benchmark-audit.mjs` | Offline archive verifier (`collectCalls`, `auditBenchmark`) auditing 520 archived inference calls across `docs/stress_benchmark.json` and `docs/local_live_matrix.json`, rejecting mislabeled provider/model rows and recovering legacy Fireworks baselines. |

---

## 5. State Management, Concurrency, Security & Failure Isolation

- **Per-Instance Request Budgets, Client-Owned Session State:** `server.mjs` keeps a rolling-minute counter for its HTTP server instance, while `api/analyze.mjs` keeps a separate serverless counter. They do not share state across processes or instances. Public measurements allow 120 requests/minute and owner-authorized explanations allow 6 requests/minute; loopback HTTP servers bypass budgets regardless of whether `SIGNALPROOF_ACCESS_TOKEN` is configured. In the browser (`app.mjs`), active capture `rows`, `report`, `reference`, and `explanation` live in module scope, guarded by a monotonically incrementing `revision` counter (`clearAI()`) so stale in-flight async `fetch()` completions are discarded if the user switches captures or edits ADC rails.
- **Measurement Invariance Under AI Failure:** In `api/analyze.mjs` (`handle()`), any provider HTTP failure, 25 s timeout, truncated completion (`finish_reason !== 'stop'`), malformed JSON, or hallucinated `evidenceIds`/`findingIds` (e.g., claiming `hum` when `E4` was withheld due to timing gaps or jitter $>2\%$) is caught and downgraded to `explanation: {status: 'unavailable', message: ...}` while returning HTTP `200` with the intact deterministic `report`.
- **Defense-in-Depth Security Controls:**
  - **Socket-Verified Token Gate:** Non-loopback deployments require `Authorization: Bearer <SIGNALPROOF_ACCESS_TOKEN>` verified via constant-time `crypto.timingSafeEqual`; forging `Host: localhost` cannot bypass `req.socket.remoteAddress`.
  - **Static Allowlist & Strict CSP:** `server.mjs` serves *only* the 6 allowlisted client files (`index.html`, `style.css`, `app.mjs`, `engine.mjs`, `comparison.mjs`, `docs/verified_live_responses.json`), returning `404` for `.env`, `api/analyze.mjs`, and `tests/*`.
  - **CSV & Prototype-Pollution Hardening:** `parseCSV()` rejects Excel/DDE formula strings (`=SUM(...)`, `@...`, `|...`) via strict finite `Number` conversion, and `validateExplanation()` rejects `__proto__`, `constructor`, and `prototype` own properties or array references.

---

## 6. Local Verification & Test Commands

Requires Node.js `>= 22.9` (zero `npm install` runtime dependencies required):

```powershell
Set-Location .

# Run the complete unit, DSP, security, CLI, and loopback HTTP test suite
npm.cmd test

# Run coverage instrumentation
node --import ./tests/no-external-requests.mjs --test --experimental-test-coverage tests/*.test.mjs

# Run deterministic 15-scenario synthetic DSP matrix (writes docs/evaluation.json)
npm run evaluate

# Run offline provider telemetry archive audit (writes docs/benchmark_audit.json)
npm run audit:benchmarks

# Run Python lint and JavaScript syntax checks
ruff check modal_app.py
foreach ($f in @('engine.mjs','comparison.mjs','server.mjs','cli.mjs','app.mjs','api/analyze.mjs')) { node --check $f }

# Run ESLint and TypeScript checks when their tools are available locally
npx --no-install eslint engine.mjs comparison.mjs server.mjs cli.mjs app.mjs api/analyze.mjs
npx --no-install -p typescript tsc --noEmit
```

## Source crosscheck, 2026-11-08

The serverless entry point checks declared length and the actual string, buffer or serialized object representation. A client-supplied Content-Length does not replace the body-size guard. Source review did not run real provider inference or hardware capture.
