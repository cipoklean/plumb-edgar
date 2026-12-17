# Plumbline Edgar

Deterministic SEC EDGAR regulatory-filing miner for the Telegraph Protocol (`REGULATORY_FILING_MONITOR_GENERAL`).

> Turns natural-language company and filing-window queries into verified SEC EDGAR filing counts, titles, accession numbers, and canonical SEC Archives document URLs backed by SHA-256 evidence hashes.

- **Intent:** `REGULATORY_FILING_MONITOR_GENERAL` (Telegraph Business & Commerce Mission `#266`)
- **Registration:** `Reg #6392` / `plumbline-edgar` — validation **pending (queued)**, not yet routable
- **Source release:** v0.1.2 in this repository (17 Dec 2026 UTC) — versioned separately from any running deployment; running endpoint health: `https://hermes-node.tail007e79.ts.net/edgar/health`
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
        ├─► parsePeriod(period)          -> inclusive UTC [startDate, endDate] + optional form filter
        ├─► resolveEntity(entity)        -> official SEC company_tickers.json + aliases -> 10-digit CIK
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
| `test/unit.test.mjs` | Unit tests covering period shapes, amendment filtering, columnar parsing, deduplication, YAML schema, and `/health` privacy |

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

1. **No fabricated zeros:** Unresolved companies, unparseable periods (`status: "unresolved"`, HTTP 400 logic), and SEC upstream failures (`status: "unavailable"`, HTTP 502 logic) are never returned as a verified `0` filing count.
2. **SEC Fair Access compliance:** Sends an identifiable `SEC_USER_AGENT` header and enforces a hard 5 req/s rate limit with exponential backoff on HTTP 429/503 and bounded caching.
3. **Public `/health` privacy:** `/health` excludes itself from request counters and records only enumerated error codes (`E_BAD_INPUT`, `E_UPSTREAM`, `E_INTERNAL`), never raw caller queries or free-text error strings.
4. **Scope boundary:** Covers SEC EDGAR registrants only; does not scrape non-SEC foreign registries or fabricate answers for private non-reporting entities.

---

## Engineering Highlights (Verified)

- **Zero external runtime dependencies:** Pure Node.js >=20 ESM (`node:http`, `node:crypto`, native `fetch`).
- **Unit tests:** `32/32` passing (`node --test test/*.test.mjs`) on the v0.1.2 source release.
- **Unsupported period grammar:** reporting fiscal years (`FY2024`) and open-ended `before` windows are explicit refusals, never guesses — fiscal windows require historical issuer evidence this service does not carry.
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
