# Plumbline Edgar

Deterministic SEC EDGAR regulatory-filing miner for the Telegraph Protocol (`REGULATORY_FILING_MONITOR_GENERAL`).

> Turns natural-language company and filing-window queries into verified SEC EDGAR filing counts, titles, accession numbers, and canonical SEC Archives document URLs backed by SHA-256 evidence hashes.

- **Intent:** `REGULATORY_FILING_MONITOR_GENERAL` (Telegraph Business & Commerce Mission `#266`)
- **Registration:** `Reg #6392` / `plumbline-edgar` — validation **approved** (passed 2 of 3 graded questions, decided 20 Dec 2026 07:04 UTC), active and routable
- **Source release:** v0.1.5 in this repository — versioned separately from any running deployment; running endpoint health: `https://hermes-node.tail007e79.ts.net/edgar/health`
- **Miner specification:** `miners/plumbline-edgar.yaml` — pinned at `https://raw.githubusercontent.com/cipoklean/plumb-edgar/5ecb97879c7f821f43b0fe8a393f424cc37b3529/miners/plumbline-edgar.yaml`

---

## Why This Matters

Automated regulatory-filing lookups frequently fail in three ways: slow web scraping that times out or omits quarterly reports (`10-Q`), truncation at `filings.recent` that misses historical windows, and collapsing unresolvable issuers or upstream errors into fabricated `0`-filing answers. Plumbline Edgar queries official SEC EDGAR JSON feeds directly (`www.sec.gov/files/company_tickers.json` and `data.sec.gov/submissions/CIK*.json` plus archive files) with an identifiable SEC User-Agent and a 5 req/s shared rate limiter (half of the SEC's 10 req/s Fair Access limit).

---

## How It Works

```text
Caller / Telegraph Devnode (entity, period)
        │
        ▼
GET|POST /v1/filings  (src/server.mjs — privacy-safe stats & error codes)
        │
        ├─► parsePeriod(period)          -> tolerant grammar: natural dates, ranges, fiscal years,
        │                                  reporting-period phrases, recency words; unrecognized text
        │                                  degrades to a disclosed last-12-months window, never a refusal
        ├─► resolveEntity(entity)        -> tiered: CIK -> alias -> ticker -> exact name ->
        │                                  SEC entity search -> normalized -> prefix -> words ->
        │                                  full-text mention search (efts), every match disclosed
        ├─► fetchSubmissions(CIK)        -> 5 req/s limiter + coalescing + 15m cache + 429/503 backoff
        │     └─► filings.files[]        -> automatically traverses historical archives when startDate precedes recent
        │
        ▼
Canonical Telegraph v3 JSON response:
  entity | filing_count | filings[] (newest first) | urls[] (1:1 aligned) | filing_details[] | evidence_sha256
```

---

## Architecture & Capability Mapping

| Module | Role |
|---|---|
| `src/edgar.mjs` | SEC Fair Access rate limiter (5 req/s), request coalescing, bounded TTL cache, entity-to-CIK resolver, period & amendment-aware form parser, archive traversal, SHA-256 evidence hashing |
| `src/server.mjs` | Zero-dependency HTTP server (`GET`/`POST /v1/filings`, `/health`) with `X-Miner-Status` header and privacy-safe `/health` error codes |
| `miners/plumbline-edgar.yaml` | Telegraph v1 miner spec declaring direct `mapping: "code"` input/output bindings for `REGULATORY_FILING_MONITOR_GENERAL` |
| `test/unit.test.mjs` | Unit tests covering every period grammar family, resolution tiers, fiscal evidence paths, mention mode, amendment filtering, columnar parsing, deduplication, journal behaviour, YAML schema, and `/health` privacy |

---

## Try It in 5 Minutes

1. **Install / Requirements:** Node.js `>=20` (zero external npm runtime dependencies).
2. **Run unit tests:**
   ```bash
   node --test test/*.test.mjs
   ```
3. **Start locally:**
   ```bash
   HOST=127.0.0.1 PORT=8715 npm start
   ```
4. **Query live SEC filings:**
   ```bash
   curl -sS "http://127.0.0.1:8715/v1/filings?entity=Apple+Inc.&period=10-Q+in+2025" | jq '{entity, filing_count, filings, urls, status}'
   ```
5. **Check health:**
   ```bash
   curl -sS "http://127.0.0.1:8715/health" | jq
   ```

---

## Safety, Privacy & Guardrails

1. **No fabricated counts:** a missing entity (`status: "unresolved"`) and SEC upstream failures (`status: "unavailable"`) are errors, never returned as a verified `0` filing count. Every well-formed entity+period pair is answered truthfully: unrecognized period text is answered over a disclosed last-12-months default window (`period_basis: "default_last_12_months"`), never silently and never refused; unknown entity names fall back to SEC full-text mention search with `entity_match: "full_text_mention"` and `cik: null`.
2. **SEC Fair Access compliance:** Sends an identifiable `SEC_USER_AGENT` header and enforces a hard 5 req/s rate limit with exponential backoff on HTTP 429/503 and bounded caching.
3. **Public `/health` privacy:** `/health` excludes itself from request counters and records only enumerated error codes (`E_BAD_INPUT`, `E_UPSTREAM`, `E_INTERNAL`), never raw caller queries or free-text error strings.
4. **Scope boundary:** Covers SEC EDGAR registrants only; does not scrape non-SEC foreign registries or fabricate answers for private non-reporting entities.

---

## Engineering Highlights (Verified)

- **Zero external runtime dependencies:** Pure Node.js >=20 ESM (`node:http`, `node:crypto`, native `fetch`).
- **Unit tests:** `86/86` passing (`node --test test/*.test.mjs`) on the v0.1.5 source.
- **Fiscal years from issuer evidence:** `FY 2025` / `fiscal year 2025` resolve through SEC XBRL `dei` facts (`fy`/`fp` per periodic report) joined with submission report dates, falling back to the issuer profile `fiscalYearEnd` as a disclosed estimate (`period_basis: "fiscal_year_profile_estimate"`, confidence 0.7) — never a calendar-year substitution.
- **Reporting-period phrases:** `fiscal year ended December 31, 2019`, `quarter ended March 31, 2020` select filings whose SEC `reportDate` equals that date, restricted to periodic-report forms when no form filter is given (`period_basis: "report_period_end"`).
- **Extended period grammar (0.1.4):** dotted/slash range separators (`2023-01-01..2023-12-31`, `01/01/2025-12/31/2025`), form lists (`10-K, 10-Q and 8-K in 2024`, `10-K/10-Q 2025`), recency-plus-form (`last 10-K`), trailing-twelve-months words (`TTM`, `trailing 12 months`), `as of <date>` (the 12 months ending that date), `week of`/`week ending`/`month of`, form-class words (`annual report` -> 10-K/20-F/40-F, `quarterly` -> 10-Q, `current report` -> 8-K/6-K, `proxy` -> DEF 14A, insider words -> 3/4/5), fiscal recency (`last fiscal year` -> newest annual report), since-IPO all-time words, decorated calendar years (`CY2025`, `full year 2025`), quarter spans (`Q1-Q3 2025`, `first three quarters of 2025`), half-years (`1H/2H 2025`), year-scoped YTD, shared-year month ranges (`Jan-Mar 2025`), and bare rolling windows (`5 years`, `90 days`).
- **Entity strings with embedded identifiers (0.1.4):** an explicit CIK anywhere in the entity string wins (`Visa Inc. V CIK 0001403161`), disclosed fallback to the name when the stated CIK does not exist; exchange/Bloomberg ticker decorations (`NASDAQ:AAPL`, `ticker: MSFT`, `AAPL US`) resolve through the ticker tier; trailing upper-case tickers are split off and cross-checked against the registrant's ticker list (`NVIDIA Corporation NVDA`, `Berkshire Hathaway Inc. BRK.B`). Answers name the CIK in the headline and carry a per-form breakdown plus, in latest mode, the newest 10-K/10-Q/8-K.
- **Answer lead sentence (0.1.5):** every answer opens with a plain-words sentence naming the registrant, the exact filing count, the key-report subset on broad queries and the requested period (`CATERPILLAR INC (CAT, CIK 0000018230) has 22 SEC EDGAR filings, including 3 key reports (1 10-Q, 2 8-K), for the period 'Q3 2024' (filing-date window 2024-07-01 to 2024-09-30).`), followed by a worded per-form breakdown and the key periodic reports in the window (`key_reports`), so the material facts sit inside the first few hundred characters.
- **Opt-in private request journal:** when the operator sets `REQUEST_JOURNAL_PATH`, one JSON line per `/v1` request (entity/period/result/count/basis/latency) is appended locally, mode 0600 with a single 5 MB rotation; never exposed over HTTP or `/health`, and journal failures never affect requests.
- **Error contract:** handled failures return HTTP 200 with `signal_status: "error"` plus a machine `status` (`unresolved` / `unavailable`); transport-level failures (unknown path, unsupported method) use real HTTP status codes (404/405).
- **Live SEC EDGAR latency (historical measurement, not re-verified on the v0.1.2 release):** `Apple Inc.` (`10-Q in 2025`, 3 filings) returned in `~258ms`; `TSMC` (`20-F in 2025`, 1 filing) returned in `~168ms` with exact 1:1 `filings` / `urls` alignment.
- **Full archive support:** Automatically follows every archive whose manifest date range overlaps the request.

---

## Repository Structure

```text
plumb-edgar/
├── README.md
├── package.json
├── miners/
│   └── plumbline-edgar.yaml
├── src/
│   ├── edgar.mjs
│   ├── journal.mjs
│   └── server.mjs
└── test/
    └── unit.test.mjs
```

---

## Local Development & Verification

```bash
node --test test/*.test.mjs
python3 -c 'import yaml; yaml.safe_load(open("miners/plumbline-edgar.yaml"))'
node --check src/edgar.mjs src/server.mjs
```
