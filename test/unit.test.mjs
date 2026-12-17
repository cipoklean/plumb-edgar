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
  validateSubmissions,
  resolveEntity,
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

function submissionsFixture({ cik = null, cikName = "Test Co", tickers = ["TST"], fiscalYearEnd = "1231", recent = [], files = [] } = {}) {
  return {
    ...(cik != null ? { cik } : {}),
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
    cik: 320193,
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
    cik: 789019,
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
    cik: 1045810,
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

test("lookupFilings refuses reporting fiscal years as unresolved (never a wrong window)", async (t) => {
  // B-03/H2: a FY answer requires historical issuer evidence this service does
  // not carry — "10-Q in FY 2025" must refuse, never silently substitute a
  // calendar year or a single current fiscalYearEnd guess.
  const sub = submissionsFixture({
    cik: 1555555,
    cikName: "FY Test Co",
    tickers: ["FYCO"],
    fiscalYearEnd: "0927",
    recent: RECENT_ONE_2024,
    files: [],
  });
  const restore = stubFetch({ "submissions/CIK0001555555.json": sub });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("CIK 0001555555", "10-Q in FY 2025"),
    (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      assert.match(e.message, /reporting fiscal years require historical issuer evidence/);
      return true;
    }
  );
  await assert.rejects(
    () => lookupFilings("CIK 0001555555", "FY2024"),
    (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      return true;
    }
  );
});

test("lookupFilings rejects quarter+FY mixes and open-ended 'before' windows", async () => {
  for (const bad of ["Q3 FY2025", "FY 2025 Q3", "before 2025-01-01", "before 2020"]) {
    await assert.rejects(
      () => lookupFilings("CIK 0001555555", bad),
      (e) => {
        assert.equal(e.http, 400);
        assert.equal(e.status, "unresolved");
        return true;
      },
      `expected unresolved refusal for '${bad}'`
    );
  }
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


// ---------------------------------------------------------------------------
// Round-3 audit regressions: B-02 validation, H-01 exact entity, B-03 live
// cases, archive conflict/count equality, H-02 deadline behavior, M-01
// transport contract.
// ---------------------------------------------------------------------------

test("validateSubmissions rejects incomplete payloads as 502 unavailable (B-02)", () => {
  const good = {
    cik: 320193,
    name: "Apple Inc.",
    filings: {
      recent: {
        accessionNumber: ["0000320193-25-000001"],
        filingDate: ["2025-10-31"],
        form: ["10-K"],
        reportDate: ["2025-09-27"],
        acceptanceDateTime: ["2025-10-31T20:00:00.000Z"],
        primaryDocument: ["aapl-20250927.htm"],
        primaryDocDescription: ["10-K"],
      },
      files: [
        { name: "CIK0000320193-submissions-001.json", filingCount: 100, filingFrom: "1994-01-04", filingTo: "2009-12-31" },
      ],
    },
  };
  assert.equal(validateSubmissions(good, "0000320193"), good);
  const bad = [];
  const mut = (fn) => { const c = JSON.parse(JSON.stringify(good)); fn(c); return c; };
  bad.push(["no cik", mut((c) => delete c.cik)]);
  bad.push(["wrong cik", mut((c) => (c.cik = 1111111))]);
  bad.push(["missing recent", mut((c) => delete c.filings.recent)]);
  bad.push(["unequal columns", mut((c) => (c.filings.recent.form = []))]);
  bad.push(["extra column wrong length", mut((c) => (c.filings.recent.reportDate = []))]);
  bad.push(["blank accession", mut((c) => (c.filings.recent.accessionNumber = ["  "]))]);
  bad.push(["invalid filingDate", mut((c) => (c.filings.recent.filingDate = ["2025-02-30"]))]);
  bad.push(["blank form", mut((c) => (c.filings.recent.form = [""]))]);
  bad.push(["missing files array", mut((c) => delete c.filings.files)]);
  bad.push(["file entry no name", mut((c) => (c.filings.files[0].name = ""))]);
  bad.push(["file entry bad dates", mut((c) => (c.filings.files[0].filingFrom = "not-a-date"))]);
  bad.push(["inverted range", mut((c) => { c.filings.files[0].filingFrom = "2009-12-31"; c.filings.files[0].filingTo = "1994-01-04"; })]);
  bad.push(["negative count", mut((c) => (c.filings.files[0].filingCount = -1))]);
  bad.push(["non-integer count", mut((c) => (c.filings.files[0].filingCount = 1.5))]);
  bad.push(["non-object", "junk"]);
  for (const [label, fixture] of bad) {
    assert.throws(
      () => validateSubmissions(fixture, "0000320193"),
      (e) => {
        assert.equal(e.http, 502, `${label}: expected 502, got ${e.http}`);
        assert.equal(e.status, "unavailable");
        return true;
      },
      `expected 502 unavailable for ${label}`
    );
  }
});

test("incomplete submissions never produce verified_zero: empty form arrays fail unavailable", async (t) => {
  // The exact B-02 report case: truncated/empty parallel columns degrade to a
  // confident zero count. Now they must throw 502 unavailable.
  const sub = submissionsFixture({
    cik: 1655555,
    cikName: "Truncated Co",
    recent: { accessionNumber: ["0000000001-24-000001"], filingDate: [], form: [] },
    files: [],
  });
  const restore = stubFetch({ "submissions/CIK0001655555.json": sub });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("CIK 0001655555", "2024"),
    (e) => {
      assert.equal(e.http, 502);
      assert.equal(e.status, "unavailable");
      return true;
    }
  );
});

test("valid complete submissions with no matches still returns verified_zero", async (t) => {
  const sub = submissionsFixture({
    cik: 1666666,
    cikName: "Quiet Co",
    recent: RECENT_ONE_2024,
    files: [],
  });
  const restore = stubFetch({ "submissions/CIK0001666666.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666666", "8-K in 2024");
  assert.equal(out.status, "verified_zero");
  assert.equal(out.filing_count, 0);
});

test("resolveEntity never resolves a fictitious issuer by prefix (H-01)", async (t) => {
  // One combined stub: stacking two stubs would restore in order and risk
  // leaving the inner stub active for later tests.
  const restore = stubFetch({
    "company_tickers.json": {
      0: { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
      1: { cik_str: 789019, ticker: "MSFT", title: "MICROSOFT CORP" },
    },
    "submissions/CIK0000320193.json": submissionsFixture({ cik: 320193, cikName: "Apple Inc.", recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  await assert.rejects(
    () => resolveEntity("Apple Optical Networking Division"),
    (e) => {
      assert.equal(e.http, 400);
      assert.equal(e.status, "unresolved");
      return true;
    }
  );
  // Exact legal name and exact ticker still resolve identically.
  const byTicker = await resolveEntity("AAPL");
  const byName = await resolveEntity("Apple Inc.");
  assert.equal(byTicker.cik10, "0000320193");
  assert.equal(byName.cik10, byTicker.cik10);
});

test("conflicting duplicate accessions across recent+archive fail unavailable", async (t) => {
  const archiveConflict = {
    accessionNumber: ["0000000001-24-000001"], // same accession as RECENT_ONE_2024...
    filingDate: ["2015-06-01"], // ...but a DIFFERENT filingDate
    form: ["8-K"],
  };
  const sub = submissionsFixture({
    cik: 1777777,
    cikName: "Conflict Co",
    recent: RECENT_ONE_2024,
    files: [{ name: "CIK0001777777-submissions-001.json", filingCount: 1, filingFrom: "2015-01-01", filingTo: "2015-12-31" }],
  });
  const restore = stubFetch({
    "submissions/CIK0001777777.json": sub,
    "CIK0001777777-submissions-001.json": archiveConflict,
  });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("CIK 0001777777", "2015-01-01 to 2024-12-31"),
    (e) => {
      assert.equal(e.http, 502);
      assert.equal(e.status, "unavailable");
      assert.match(e.message, /conflict/);
      return true;
    }
  );
});

test("archive declared-count mismatch fails unavailable", async (t) => {
  const sub = submissionsFixture({
    cik: 1888888,
    cikName: "Count Co",
    recent: RECENT_ONE_2024,
    files: [{ name: "CIK0001888888-submissions-001.json", filingCount: 99, filingFrom: "2015-01-01", filingTo: "2015-12-31" }],
  });
  const restore = stubFetch({
    "submissions/CIK0001888888.json": sub,
    "CIK0001888888-submissions-001.json": {
      accessionNumber: ["0000000099-15-000001"],
      filingDate: ["2015-06-01"],
      form: ["8-K"],
    },
  });
  t.after(restore);
  await assert.rejects(
    () => lookupFilings("CIK 0001888888", "2015"),
    (e) => {
      assert.equal(e.http, 502);
      assert.match(e.message, /filingCount=99/);
      return true;
    }
  );
});

test("punctuated form regression: '10-K in 2025.' counts exactly like '10-K in 2025' (B-03 live case)", async (t) => {
  const sub = submissionsFixture({
    cik: 1444444,
    cikName: "Dot Co",
    recent: RECENT_ONE_2024,
    files: [],
  });
  const restore = stubFetch({ "submissions/CIK0001444444.json": sub });
  t.after(restore);
  const plain = await lookupFilings("CIK 0001444444", "10-Q in 2024");
  const punct = await lookupFilings("CIK 0001444444", "10-Q in 2024.");
  assert.equal(plain.filing_count, punct.filing_count);
  assert.equal(punct.filing_count, 1);
});

test("concurrent waiters share one upstream fetch and each is deadline-bounded (H-02)", async (t) => {
  let fetches = 0;
  const slowPayload = submissionsFixture({ cik: 1333333, cikName: "Slow Co", recent: RECENT_ONE_2024 });
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetches++;
    await new Promise((r) => setTimeout(r, 60)); // slow body
    return new Response(JSON.stringify(slowPayload), { status: 200 });
  };
  t.after(() => { globalThis.fetch = orig; });
  const [a, b] = await Promise.all([
    lookupFilings("CIK 0001333333", "2024"),
    lookupFilings("CIK 0001333333", "2024"),
  ]);
  assert.equal(a.filing_count, b.filing_count);
  assert.equal(fetches, 1, `expected 1 coalesced upstream fetch, got ${fetches}`);
});

test("a slow upstream body blows the deadline instead of hanging past it (H-02)", async (t) => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => {
    await new Promise((r) => setTimeout(r, 5000));
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => { globalThis.fetch = orig; });
  const t0 = Date.now();
  await assert.rejects(
    () => lookupFilings("CIK 0001222222", "2024", { deadlineAt: Date.now() + 800 }),
    (e) => {
      assert.equal(e.http, 504);
      assert.equal(e.status, "unavailable");
      return true;
    }
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `expected exit well under 3s, took ${elapsed}ms`);
});

test("server transport: 405 on unsupported methods, strict POST shapes, limit rules, duplicate conflicts (M-01)", async (t) => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const port = 18815;
  const proc = spawn(process.execPath, ["src/server.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let spawnErr = "";
  proc.stderr.on("data", (d) => { spawnErr += d; });
  t.after(() => proc.kill());
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) { up = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, `plumb-edgar server did not start for transport tests: ${spawnErr.slice(0, 300)}`);

  // 405 for unsupported methods on filings routes.
  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const r = await fetch(`${base}/v1/filings?entity=Apple&period=2025`, { method });
    const body405 = await r.text();
    assert.equal(r.status, 405, `${method} expected 405, got ${r.status}: ${body405.slice(0, 120)}`);
  }

  // POST with array body / scalar body / empty body: rejected, never a success signal.
  for (const [label, body] of [
    ["array", "[]"],
    ["null", "null"],
    ["scalar", "42"],
    ["empty", ""],
  ]) {
    const r = await fetch(`${base}/v1/filings`, { method: "POST", headers: { "content-type": "application/json" }, body });
    const j = await r.json();
    assert.equal(j.signal_status, "error", `${label} body must not produce a success signal`);
  }

  // Conflicting duplicate query keys are refused.
  const dup = await fetch(`${base}/v1/filings?entity=Apple&entity=Microsoft&period=2025`);
  assert.equal((await dup.json()).signal_status, "error");

  // limit must be an integer in 1..200.
  for (const lim of ["0", "201", "1.5", "abc"]) {
    const r = await fetch(`${base}/v1/filings?entity=Apple&period=2025&limit=${lim}`);
    const j = await r.json();
    assert.equal(j.signal_status, "error", `limit=${lim} must error`);
    assert.match(j.error, /limit/);
  }

  // GET/POST equivalence WITHOUT any upstream dependency: an invalid period
  // fails parsing before any network is needed, identically on both routes.
  const g = await (await fetch(`${base}/v1/filings?entity=Apple&period=flibbertigibbet`)).json();
  const p = await (
    await fetch(`${base}/v1/filings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: "Apple", period: "flibbertigibbet" }),
    })
  ).json();
  assert.equal(g.signal_status, "error");
  assert.equal(p.signal_status, "error");
  assert.equal(g.status, p.status);

  // Invalid param SHAPES: booleans/arrays/nulls never coerce into valid input.
  for (const [label, body] of [
    ["limit true", { entity: "Apple", period: "2025", limit: true }],
    ["limit array", { entity: "Apple", period: "2025", limit: [1] }],
    ["entity null", { entity: null, period: "2025" }],
    ["entity number", { entity: 42, period: "2025" }],
    ["period null", { entity: "Apple", period: null }],
    ["period object", { entity: "Apple", period: { y: 2025 } }],
  ]) {
    const r = await fetch(`${base}/v1/filings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    assert.equal(j.signal_status, "error", `${label} must error, got: ${JSON.stringify(j).slice(0, 120)}`);
  }

  // Conflicting entity/period across body and query string is refused.
  const conflict = await (
    await fetch(`${base}/v1/filings?entity=Microsoft`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: "Apple", period: "2025" }),
    })
  ).json();
  assert.equal(conflict.signal_status, "error");
  assert.match(conflict.error, /conflicting/i);
});


test("parsePeriod rejects rolling+absolute combinations as conflicting windows", () => {
  for (const p of ["last 30 days since 2024-01-01", "past 2 weeks in 2024", "ytd 2024"]) {
    assert.throws(() => parsePeriod(p), (e) => {
      assert.equal(e.http, 400);
      assert.match(e.message, /conflicting|unsupported|unparseable|cannot/i);
      return true;
    }, `expected refusal for '${p}'`);
  }
  // pure rolling windows still parse
  const ok = parsePeriod("last 30 days");
  assert.ok(ok.startDate && ok.endDate);
});

test("malformed archive is never cached: upstream fix is picked up on the very next lookup", async (t) => {
  // Archive validation runs INSIDE fetchJson before caching — a malformed
  // body must fail the request AND leave the cache empty, so a corrected
  // upstream response succeeds immediately after.
  const sub = submissionsFixture({
    cik: 1770001,
    cikName: "Flaky Archive Co",
    recent: RECENT_ONE_2024,
    files: [{ name: "CIK0001770001-submissions-001.json", filingCount: 1, filingFrom: "2015-01-01", filingTo: "2015-12-31" }],
  });
  const goodArchive = {
    accessionNumber: ["0000000002-15-000001"],
    filingDate: ["2015-06-15"],
    form: ["10-Q"],
    reportDate: ["2015-03-31"],
    acceptanceDateTime: ["2015-06-15T20:00:00.000Z"],
    primaryDocument: ["f-2015.htm"],
    primaryDocDescription: ["10-Q"],
  };
  let archivePayload = { accessionNumber: ["0000000002-15-000001"], filingDate: [], form: [] }; // malformed: unequal columns
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("submissions/CIK0001770001.json")) return new Response(JSON.stringify(sub), { status: 200 });
    if (u.includes("CIK0001770001-submissions-001.json")) return new Response(JSON.stringify(archivePayload), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  t.after(() => { globalThis.fetch = orig; });

  await assert.rejects(() => lookupFilings("CIK 0001770001", "10-Q in 2015"), (e) => {
    assert.equal(e.http, 502);
    assert.equal(e.status, "unavailable");
    return true;
  });
  // Upstream fixes the archive; the very next lookup must succeed — proof the
  // malformed body was never cached.
  archivePayload = goodArchive;
  const out = await lookupFilings("CIK 0001770001", "10-Q in 2015");
  assert.equal(out.status, "verified");
  assert.equal(out.filing_count, 1);
});

test("declared-count mismatch is validated before caching as well", async (t) => {
  const sub = submissionsFixture({
    cik: 1880001,
    cikName: "Miscount Co",
    recent: RECENT_ONE_2024,
    files: [{ name: "CIK0001880001-submissions-001.json", filingCount: 5, filingFrom: "2015-01-01", filingTo: "2015-12-31" }],
  });
  const oneRowArchive = {
    accessionNumber: ["0000000003-15-000001"],
    filingDate: ["2015-06-15"],
    form: ["10-Q"],
  };
  const restore = stubFetch({
    "submissions/CIK0001880001.json": sub,
    "CIK0001880001-submissions-001.json": oneRowArchive,
  });
  t.after(restore);
  await assert.rejects(() => lookupFilings("CIK 0001880001", "10-Q in 2015"), (e) => {
    assert.equal(e.http, 502);
    assert.match(e.message, /filingCount|inconsistent/i);
    return true;
  });
});

test("conflicting entity/period form filters are refused, never unioned", async (t) => {
  const sub = submissionsFixture({
    cik: 1990001,
    cikName: "Form Mix Co",
    recent: RECENT_ONE_2024,
    files: [],
  });
  const restore = stubFetch({ "submissions/CIK0001990001.json": sub });
  t.after(restore);
  // entity carries a trailing 10-Q, period asks for 10-K: hard conflict.
  await assert.rejects(
    () => lookupFilings("CIK 0001990001 10-Q", "10-K in 2025"),
    (e) => {
      assert.equal(e.http, 400);
      assert.match(e.message, /conflicting entity and period form filters/);
      return true;
    }
  );
  // agreeing filters still work
  const out = await lookupFilings("CIK 0001990001 10-Q", "10-Q in 2024");
  assert.equal(out.status, "verified");
});
