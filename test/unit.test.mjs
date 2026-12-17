// Offline unit tests for plumb-edgar — period parsing, form matching,
// columnar submissions parsing, dedup/sort, 1:1 view alignment, YAML schema,
// and server /health privacy contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parsePeriod,
  formMatches,
  canonicalForm,
  filingsFromRecent,
  rowsFromArchiveJson,
  fiscalYearWindow,
  selectFilings,
  buildFilingViews,
  lookupFilings,
} from "../src/edgar.mjs";

const NOW = new Date("2026-12-17T12:00:00Z");

test("parsePeriod handles rolling windows", () => {
  assert.deepEqual(parsePeriod("last 30 days", NOW), {
    startDate: "2026-11-17",
    endDate: "2026-12-17",
    forms: [],
  });
  const m6 = parsePeriod("past 6 months", NOW);
  assert.equal(m6.startDate, "2026-06-17");
  assert.equal(m6.endDate, "2026-12-17");
  const y2 = parsePeriod("last 2 years", NOW);
  assert.equal(y2.startDate, "2024-12-17");
  const ytd = parsePeriod("ytd", NOW);
  assert.equal(ytd.startDate, "2026-01-01");
  assert.equal(ytd.endDate, "2026-12-17");
  const ytd2 = parsePeriod("year to date", NOW);
  assert.equal(ytd2.startDate, "2026-01-01");
});

test("parsePeriod handles calendar years, quarters, months, ranges, single dates", () => {
  assert.deepEqual(parsePeriod("2025", NOW), { startDate: "2025-01-01", endDate: "2025-12-31", forms: [] });
  // "FY 2025" is a fiscal-year request — dates stay null until lookupFilings
  // resolves the issuer's own fiscalYearEnd; it is NOT calendar year 2025.
  assert.deepEqual(parsePeriod("FY 2025", NOW), {
    startDate: null,
    endDate: null,
    forms: [],
    fiscalYear: 2025,
  });
  assert.deepEqual(parsePeriod("calendar year 2026", NOW), { startDate: "2026-01-01", endDate: "2026-12-31", forms: [] });
  assert.deepEqual(parsePeriod("Q1 2026", NOW), { startDate: "2026-01-01", endDate: "2026-03-31", forms: [] });
  assert.deepEqual(parsePeriod("Q3 2025", NOW), { startDate: "2025-07-01", endDate: "2025-09-30", forms: [] });
  assert.deepEqual(parsePeriod("2025 Q4", NOW), { startDate: "2025-10-01", endDate: "2025-12-31", forms: [] });
  assert.deepEqual(parsePeriod("November 2026", NOW), { startDate: "2026-11-01", endDate: "2026-11-30", forms: [] });
  assert.deepEqual(parsePeriod("Oct 2025", NOW), { startDate: "2025-10-01", endDate: "2025-10-31", forms: [] });
  assert.deepEqual(parsePeriod("2026-11", NOW), { startDate: "2026-11-01", endDate: "2026-11-30", forms: [] });
  assert.deepEqual(parsePeriod("2025-01-01 to 2025-12-31", NOW), {
    startDate: "2025-01-01",
    endDate: "2025-12-31",
    forms: [],
  });
  assert.deepEqual(parsePeriod("2025-01-01..2025-06-30", NOW), {
    startDate: "2025-01-01",
    endDate: "2025-06-30",
    forms: [],
  });
  assert.deepEqual(parsePeriod("from 2025-01-01 to 2025-03-31", NOW), {
    startDate: "2025-01-01",
    endDate: "2025-03-31",
    forms: [],
  });
  const since = parsePeriod("since 2025-01-01", NOW);
  assert.equal(since.startDate, "2025-01-01");
  assert.equal(since.endDate, "2026-12-17");
  const after = parsePeriod("after 2025-06-01", NOW);
  assert.equal(after.startDate, "2025-06-02");
  assert.equal(after.endDate, "2026-12-17");
  assert.deepEqual(parsePeriod("2026-10-30", NOW), { startDate: "2026-10-30", endDate: "2026-10-30", forms: [] });
});

test("parsePeriod extracts form filters and rejects garbage", () => {
  const p = parsePeriod("10-Q in 2025", NOW);
  assert.deepEqual(p.forms, ["10-Q"]);
  assert.equal(p.startDate, "2025-01-01");
  assert.equal(p.endDate, "2025-12-31");

  const multi = parsePeriod("10-K and 10-Q during Q3 2025", NOW);
  assert.deepEqual(multi.forms.sort(), ["10-K", "10-Q"]);
  assert.equal(multi.startDate, "2025-07-01");
  assert.equal(multi.endDate, "2025-09-30");

  const amend = parsePeriod("20-F/A filings in 2024", NOW);
  assert.deepEqual(amend.forms, ["20-F/A"]);

  const def14a = parsePeriod("DEF 14A in 2025", NOW);
  assert.deepEqual(def14a.forms, ["DEF 14A"]);

  // Explicit "Form 4" captures the SEC form token "4" (authoritative, never dropped).
  const form4 = parsePeriod("Form 4 during last 30 days", NOW);
  assert.deepEqual(form4.forms, ["4"]);

  for (const bad of ["", "   ", "sometime last year-ish", "between now and then", "2025-02-30", "Q5 2025", "13 moons ago"]) {
    assert.throws(() => parsePeriod(bad, NOW), (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      return true;
    }, `expected 400 for '${bad}'`);
  }
});

test("form matching is amendment-aware: base form matches /A, explicit /A is strict", () => {
  assert.ok(formMatches("10-K", "10-K"));
  assert.ok(formMatches("10-K/A", "10-K"));
  assert.ok(!formMatches("10-K", "10-K/A"));
  assert.ok(formMatches("10-K/A", "10-K/A"));
  assert.ok(formMatches("10-Q/A", "10-Q"));
  assert.ok(!formMatches("10-Q", "10-Q/A"));
  assert.ok(formMatches("20-F", "20-F"));
  assert.ok(formMatches("20-F/A", "20-F"));
  assert.ok(!formMatches("20-F", "20-F/A"));
  // Form 4 filter maps to SEC's "4" filing form (and its amendment).
  assert.ok(formMatches("4", "Form 4"));
  assert.ok(formMatches("4/A", "Form 4"));
  assert.ok(!formMatches("4", "10-K"));
  assert.equal(canonicalForm("form 4"), "Form 4");
  assert.equal(canonicalForm("10-k/a"), "10-K/A");
});

test("filingsFromRecent parses columnar arrays into filing objects", () => {
  const recent = {
    accessionNumber: ["0000320193-25-000001", "0000320193-25-000002"],
    filingDate: ["2025-11-01", "2025-08-01"],
    reportDate: ["2025-09-27", "2025-06-28"],
    acceptanceDateTime: ["2025-11-01T20:30:00.000Z", "2025-08-01T20:30:00.000Z"],
    form: ["10-Q", "10-Q"],
    primaryDocument: ["aapl-20250927.htm", "aapl-20250628.htm"],
    primaryDocDescription: ["10-Q", "10-Q"],
  };
  const rows = filingsFromRecent(recent);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].accessionNumber, "0000320193-25-000001");
  assert.equal(rows[0].primaryDocument, "aapl-20250927.htm");
  assert.equal(filingsFromRecent(null).length, 0);
  assert.equal(filingsFromRecent({}).length, 0);
});

test("selectFilings dedupes by accession, filters window+form, sorts newest-first", () => {
  const rows = [
    { accessionNumber: "A1", filingDate: "2025-03-01", acceptanceDateTime: "2025-03-01T10:00:00Z", form: "10-Q" },
    { accessionNumber: "A2", filingDate: "2025-11-01", acceptanceDateTime: "2025-11-01T10:00:00Z", form: "10-Q" },
    { accessionNumber: "A3", filingDate: "2024-11-01", acceptanceDateTime: "2024-11-01T10:00:00Z", form: "10-Q" }, // prior year
    { accessionNumber: "A4", filingDate: "2025-05-01", acceptanceDateTime: "2025-05-01T10:00:00Z", form: "8-K" }, // other form
    { accessionNumber: "A1", filingDate: "2025-03-01", acceptanceDateTime: "2025-03-02T10:00:00Z", form: "10-Q" }, // dup, later acceptance
  ];
  const sel = selectFilings(rows, { startDate: "2025-01-01", endDate: "2025-12-31", forms: ["10-Q"] });
  assert.deepEqual(sel.map((f) => f.accessionNumber), ["A2", "A1"]);
  // Dedupe kept the later acceptanceDateTime copy.
  assert.equal(sel[1].acceptanceDateTime, "2025-03-02T10:00:00Z");
  // Base-form filter admits amendments; explicit /A filter is strict.
  const withAmend = selectFilings(
    [
      { accessionNumber: "B1", filingDate: "2025-04-01", form: "10-K" },
      { accessionNumber: "B2", filingDate: "2025-04-02", form: "10-K/A" },
    ],
    { startDate: "2025-01-01", endDate: "2025-12-31", forms: ["10-K"] }
  );
  assert.deepEqual(withAmend.map((f) => f.accessionNumber), ["B2", "B1"]);
  const strictAmend = selectFilings(
    [
      { accessionNumber: "B1", filingDate: "2025-04-01", form: "10-K" },
      { accessionNumber: "B2", filingDate: "2025-04-02", form: "10-K/A" },
    ],
    { startDate: "2025-01-01", endDate: "2025-12-31", forms: ["10-K/A"] }
  );
  assert.deepEqual(strictAmend.map((f) => f.accessionNumber), ["B2"]);
});

test("buildFilingViews keeps filings/urls/filing_details aligned 1:1", () => {
  const matched = [
    {
      accessionNumber: "0000320193-25-000079",
      filingDate: "2025-11-01",
      acceptanceDateTime: "2025-11-01T20:30:00.000Z",
      form: "10-Q",
      primaryDocument: "aapl-20250927.htm",
      primaryDocDescription: "Quarterly report",
      reportDate: "2025-09-27",
    },
    {
      accessionNumber: "0000320193-25-000010",
      filingDate: "2025-08-01",
      acceptanceDateTime: "2025-08-01T20:30:00.000Z",
      form: "10-Q/A",
      primaryDocument: "",
      primaryDocDescription: "",
      reportDate: "2025-06-28",
    },
  ];
  const { filings, urls, filingDetails } = buildFilingViews("0000320193", matched, 50);
  assert.equal(filings.length, 2);
  assert.equal(urls.length, 2);
  assert.equal(filingDetails.length, 2);
  assert.match(filings[0], /^10-Q — Quarterly report \(2025-11-01, accession 0000320193-25-000079\)$/);
  assert.equal(
    urls[0],
    "https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm"
  );
  // Empty primaryDocument falls back to the accession index page.
  assert.equal(
    urls[1],
    "https://www.sec.gov/Archives/edgar/data/320193/000032019325000010/000032019325000010-index.htm"
  );
  assert.equal(filingDetails[0].is_amendment, false);
  assert.equal(filingDetails[1].is_amendment, true);
  assert.equal(filingDetails[0].url, urls[0]);
  assert.equal(filingDetails[1].accession_number, "0000320193-25-000010");
  // Limit cap applies to all three arrays together.
  const capped = buildFilingViews("0000320193", matched, 1);
  assert.equal(capped.filings.length, 1);
  assert.equal(capped.urls.length, 1);
  assert.equal(capped.filingDetails.length, 1);
});

test("miners/plumbline-edgar.yaml is valid Telegraph v1 with code intent_mapping", () => {
  const y = readFileSync(new URL("../miners/plumbline-edgar.yaml", import.meta.url), "utf8");
  for (const needle of [
    "slug: plumbline-edgar",
    "base_url: https://hermes-node.tail007e79.ts.net/edgar",
    "REGULATORY_FILING_MONITOR_GENERAL",
    "endpoint: /v1/filings",
    "name: entity",
    "name: period",
    "type: string",
    "intent_mapping:",
    "from: entity",
    "from: period",
    "path: entity",
    "path: filing_count",
    "path: filings",
    "path: urls",
    "status_path: signal_status",
  ]) {
    assert.ok(y.includes(needle), `YAML missing expected entry: ${needle}`);
  }
  // No `how:` hints anywhere in the descriptor.
  assert.ok(!/^\s*how:/m.test(y), "YAML must not contain how: hints");
});

test("parsePeriod range grammar: 'between A and B' equals 'A to B', strict dates, FY, Form <X>", () => {
  // "between ... and ..." must equal the canonical "to" range.
  assert.deepEqual(
    parsePeriod("10-Q between 2025-01-01 and 2025-12-31", NOW),
    parsePeriod("10-Q in 2025-01-01 to 2025-12-31", NOW)
  );
  assert.deepEqual(parsePeriod("10-Q between 2025-01-01 and 2025-12-31", NOW), {
    startDate: "2025-01-01",
    endDate: "2025-12-31",
    forms: ["10-Q"],
  });
  // Other supported connectors.
  assert.equal(parsePeriod("2025-01-01 through 2025-06-30", NOW).endDate, "2025-06-30");
  assert.equal(parsePeriod("2025-01-01 - 2025-06-30", NOW).startDate, "2025-01-01");
  assert.equal(parsePeriod("from 2025-01-01 to 2025-03-31", NOW).endDate, "2025-03-31");
  // Impossible calendar dates are rejected, never rolled over.
  for (const bad of ["10-K in 2025-02-30", "10-K in 2025-13-01", "10-K in 2023-02-29"]) {
    assert.throws(() => parsePeriod(bad, NOW), (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      return true;
    }, `expected 400 for '${bad}'`);
  }
  // Reversed ranges rejected.
  assert.throws(() => parsePeriod("2025-12-31 to 2025-01-01", NOW), (e) => e.http === 400);
  // Fiscal year: fiscalYear set, dates NOT hardcoded to calendar year.
  const fy = parsePeriod("10-Q in FY 2025", NOW);
  assert.equal(fy.fiscalYear, 2025);
  assert.equal(fy.startDate, null);
  assert.equal(fy.endDate, null);
  assert.deepEqual(fy.forms, ["10-Q"]);
  // Explicit "Form <X>" always captures <X> — never dropped to broaden.
  const f144 = parsePeriod("Form 144 last 12 months", NOW);
  assert.deepEqual(f144.forms, ["144"]);
  assert.equal(f144.startDate, "2025-12-17"); // 12 months before NOW (2026-12-17)
  const fDef = parsePeriod("Form DEF 14A in 2025", NOW);
  assert.deepEqual(fDef.forms, ["DEF 14A"]);
});

test("fiscalYearWindow resolves issuer fiscalYearEnd MMDD to exact dates", () => {
  // Apple fiscalYearEnd "0927": FY2025 = 2024-09-28 .. 2025-09-27.
  assert.deepEqual(fiscalYearWindow(2025, "0927"), {
    startDate: "2024-09-28",
    endDate: "2025-09-27",
    fiscalYearEnd: "0927",
  });
  // Calendar-year filers ("1231") degenerate to Jan 1 .. Dec 31.
  assert.deepEqual(fiscalYearWindow(2025, "1231"), {
    startDate: "2025-01-01",
    endDate: "2025-12-31",
    fiscalYearEnd: "1231",
  });
  // Microsoft "0630": FY2025 = 2024-07-01 .. 2025-06-30.
  assert.deepEqual(fiscalYearWindow(2025, "0630"), {
    startDate: "2024-07-01",
    endDate: "2025-06-30",
    fiscalYearEnd: "0630",
  });
  // Missing/malformed fiscalYearEnd -> null (caller must fail honestly).
  assert.equal(fiscalYearWindow(2025, null), null);
  assert.equal(fiscalYearWindow(2025, ""), null);
  assert.equal(fiscalYearWindow(2025, "September"), null);
  assert.equal(fiscalYearWindow(2025, "1361"), null);
});

// --- Archive-file handling (regression: top-level columnar shape) -----------

const ARCHIVE_TOP_LEVEL = {
  // Real SEC CIK*-submissions-NNN.json shape: columnar arrays at TOP LEVEL,
  // NOT nested under filings.recent.
  accessionNumber: ["0001193125-15-259935", "0001193125-15-153166", "0001193125-15-023697"],
  filingDate: ["2015-10-28", "2015-07-22", "2015-04-23"],
  reportDate: ["2015-09-26", "2015-06-27", "2015-03-28"],
  acceptanceDateTime: [
    "2015-10-28T20:30:00.000Z",
    "2015-07-22T20:30:00.000Z",
    "2015-04-23T20:30:00.000Z",
  ],
  form: ["10-Q", "10-Q", "10-Q"],
  primaryDocument: ["aapl-201509.htm", "aapl-201506.htm", "aapl-201503.htm"],
  primaryDocDescription: ["10-Q", "10-Q", "10-Q"],
};

test("rowsFromArchiveJson parses top-level columnar archives and rejects malformed ones", () => {
  const rows = rowsFromArchiveJson(ARCHIVE_TOP_LEVEL, "CIK0000320193-submissions-001.json");
  assert.equal(rows.length, 3);
  assert.equal(rows[0].accessionNumber, "0001193125-15-259935");
  // Nested filings.recent shape still accepted.
  const nested = rowsFromArchiveJson({ filings: { recent: ARCHIVE_TOP_LEVEL } });
  assert.equal(nested.length, 3);
  // Malformed/empty archives throw http 502 status unavailable — never a
  // silent empty result that could degrade to verified_zero.
  for (const bad of [{}, { filings: {} }, { accessionNumber: [], filingDate: [], form: [] }, null, "junk"]) {
    assert.throws(
      () => rowsFromArchiveJson(bad, "bad.json"),
      (e) => {
        assert.equal(e.http, 502);
        assert.equal(e.status, "unavailable");
        return true;
      },
      `expected 502 unavailable for ${JSON.stringify(bad)}`
    );
  }
});

// lookupFilings with a stubbed global fetch — exercises the full archive
// traversal path offline. Distinct CIKs per test avoid the 15m submissions
// cache leaking fixtures between tests.
function stubFetch(routes) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    for (const [needle, payload] of Object.entries(routes)) {
      if (u.includes(needle)) {
        if (payload instanceof Error) throw payload;
        if (payload && payload.__status) {
          return new Response(payload.body ?? "err", { status: payload.__status });
        }
        return new Response(JSON.stringify(payload), { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  };
  return () => {
    globalThis.fetch = orig;
  };
}

function submissionsFixture({ cikName = "Test Co", tickers = ["TST"], fiscalYearEnd = "1231", recent = [], files = [] } = {}) {
  return {
    name: cikName,
    tickers,
    fiscalYearEnd,
    filings: { recent, files },
  };
}

const RECENT_ONE_2024 = {
  accessionNumber: ["0000000001-24-000001"],
  filingDate: ["2024-11-15"],
  reportDate: ["2024-09-30"],
  acceptanceDateTime: ["2024-11-15T20:00:00.000Z"],
  form: ["10-Q"],
  primaryDocument: ["t-2024.htm"],
  primaryDocDescription: ["10-Q"],
};

test("lookupFilings traverses top-level archive JSON and counts old filings", async (t) => {
  const sub = submissionsFixture({
    cikName: "Apple Inc.",
    tickers: ["AAPL"],
    fiscalYearEnd: "0927",
    recent: RECENT_ONE_2024,
    files: [
      { name: "CIK0000320193-submissions-001.json", filingCount: 3, filingFrom: "2015-01-01", filingTo: "2015-12-31" },
      { name: "CIK0000320193-submissions-002.json", filingCount: 9, filingFrom: "2016-01-01", filingTo: "2023-12-31" }, // non-overlapping
    ],
  });
  const restore = stubFetch({
    "submissions/CIK0000320193.json": sub,
    "CIK0000320193-submissions-001.json": ARCHIVE_TOP_LEVEL,
    "CIK0000320193-submissions-002.json": { accessionNumber: ["x"], filingDate: ["2016-01-01"], form: ["10-Q"] },
  });
  t.after(restore);
  const out = await lookupFilings("AAPL", "10-Q in 2015");
  assert.equal(out.status, "verified");
  assert.equal(out.filing_count, 3);
  assert.deepEqual(
    out.filing_details.map((d) => d.accession_number),
    ["0001193125-15-259935", "0001193125-15-153166", "0001193125-15-023697"]
  );
  assert.equal(out.history_files_fetched, 1); // only the overlapping archive
  assert.equal(out.period_basis, "calendar_filing_date");
});

test("lookupFilings fails unavailable (never verified_zero) on malformed archive", async (t) => {
  const sub = submissionsFixture({
    cikName: "Microsoft Corp.",
    tickers: ["MSFT"],
    recent: RECENT_ONE_2024,
    files: [
      { name: "CIK0000789019-submissions-001.json", filingCount: 5, filingFrom: "2015-01-01", filingTo: "2015-12-31" },
    ],
  });
  const restore = stubFetch({
    "submissions/CIK0000789019.json": sub,
    "CIK0000789019-submissions-001.json": { unexpected: "shape" },
  });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("MSFT", "10-Q in 2015"),
    (e) => {
      assert.equal(e.http, 502);
      assert.equal(e.status, "unavailable");
      return true;
    }
  );
});

test("lookupFilings fails unavailable when an overlapping archive cannot be fetched", async (t) => {
  const sub = submissionsFixture({
    cikName: "NVIDIA Corp.",
    tickers: ["NVDA"],
    recent: RECENT_ONE_2024,
    files: [
      { name: "CIK0001045810-submissions-001.json", filingCount: 4, filingFrom: "2015-01-01", filingTo: "2015-12-31" },
    ],
  });
  const restore = stubFetch({
    "submissions/CIK0001045810.json": sub,
    "CIK0001045810-submissions-001.json": { __status: 500, body: "boom" },
  });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("NVDA", "10-Q in 2015"),
    (e) => {
      assert.equal(e.status, "unavailable");
      assert.ok(e.http === 502 || e.http === 504, `expected 502/504, got ${e.http}`);
      return true;
    }
  );
});

test("lookupFilings resolves FY windows from submissions.fiscalYearEnd", async (t) => {
  const sub = submissionsFixture({
    cikName: "FY Test Co",
    tickers: ["FYCO"],
    fiscalYearEnd: "0927",
    recent: RECENT_ONE_2024,
    files: [],
  });
  // Direct CIK keeps this fixture off the AAPL submissions-cache entry used above.
  const restore = stubFetch({ "submissions/CIK0001555555.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555555", "10-Q in FY 2025");
  assert.equal(out.period_basis, "fiscal_year");
  assert.equal(out.fiscal_year_end, "0927");
  assert.equal(out.period_start, "2024-09-28");
  assert.equal(out.period_end, "2025-09-27");
  assert.equal(out.filing_count, 1); // the 2024-11-15 10-Q sits inside FY2025
  assert.match(out.answer, /fiscal year FY2025/);
});

test("lookupFilings rejects FY requests when fiscalYearEnd is missing", async (t) => {
  const sub = submissionsFixture({
    cikName: "No FY End Co",
    tickers: ["NFY"],
    fiscalYearEnd: "",
    recent: RECENT_ONE_2024,
    files: [],
  });
  // Entity resolves via company_tickers path? Use direct CIK to skip ticker file.
  const restore = stubFetch({
    "submissions/CIK0001999999.json": sub,
  });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("CIK 0001999999", "10-Q in FY 2025"),
    (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      return true;
    }
  );
});

test("server POST: invalid JSON never falls back to URL params; query/body conflicts rejected", async (t) => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const port = 18799;
  const proc = spawn(process.execPath, ["src/server.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  t.after(() => proc.kill("SIGTERM"));
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) {
        up = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, "plumb-edgar server did not start for POST tests");

  // Non-empty invalid JSON body -> 400 unresolved, even with valid URL params.
  const bad = await fetch(`${base}/v1/filings?entity=AAPL&period=2025`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{this is not json",
  });
  const badJson = await bad.json();
  assert.equal(badJson.signal_status, "error");
  assert.equal(badJson.status, "unresolved");
  assert.match(badJson.error, /invalid JSON request body/);

  // Conflicting entity between URL query and JSON body -> 400 unresolved.
  const conf = await fetch(`${base}/v1/filings?entity=MSFT&period=2025`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entity: "AAPL", period: "2025" }),
  });
  const confJson = await conf.json();
  assert.equal(confJson.signal_status, "error");
  assert.equal(confJson.status, "unresolved");
  assert.match(confJson.error, /conflicting entity/);
});

test("server.mjs keeps the /health privacy contract", () => {
  const src = readFileSync(new URL("../src/server.mjs", import.meta.url), "utf8");
  const m = src.match(/recent_errors\.push\(\{[^}]*\}\)/);
  assert.ok(m, "recent_errors.push not found");
  assert.ok(!m[0].includes("query"), `recent_errors records caller query: ${m[0]}`);
  assert.ok(m[0].includes("error_code"), `recent_errors must store error_code: ${m[0]}`);
  assert.ok(!/error:/.test(m[0]), `recent_errors must not store free-text error: ${m[0]}`);
  const rs = src.match(/function recordStat\([^)]*\) \{[\s\S]*?\n\}/);
  assert.ok(rs, "recordStat not found");
  assert.ok(rs[0].includes('"/health"'), "recordStat must exclude /health");
  assert.ok(rs[0].includes('"/edgar/health"'), "recordStat must exclude /edgar/health");
  assert.ok(src.includes('"x-miner-status"'));
});
