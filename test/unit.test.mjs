// Offline unit tests for plumb-edgar — tolerant period parsing, tiered entity
// resolution, fiscal evidence, archive validation, full-text mention mode,
// server transport/privacy, and the opt-in request journal.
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
import { journalWrite, journalEnabled } from "../src/journal.mjs";

const NOW = new Date("2026-12-17T12:00:00Z");

// ---------------------------------------------------------------------------
// A. parsePeriod — every grammar family, clamp, default. parsePeriod NEVER
// throws for any input: unrecognized text degrades to the disclosed default.
// ---------------------------------------------------------------------------

test("parsePeriod rolling windows and ytd", () => {
  const r = parsePeriod("last 30 days", NOW);
  assert.equal(r.startDate, "2026-11-17");
  assert.equal(r.endDate, "2026-12-17");
  assert.equal(r.basis, "calendar_filing_date");
  assert.equal(parsePeriod("past 6 months", NOW).startDate, "2026-06-17");
  assert.equal(parsePeriod("last 2 years", NOW).startDate, "2024-12-17");
  assert.equal(parsePeriod("ytd", NOW).startDate, "2026-01-01");
  assert.equal(parsePeriod("year to date", NOW).startDate, "2026-01-01");
  // last N quarters = 3N months rolling.
  assert.equal(parsePeriod("last 4 quarters", NOW).startDate, "2025-12-17");
  assert.equal(parsePeriod("last 2 quarters", NOW).startDate, "2026-06-17");
});

test("parsePeriod calendar years, quarters, months, single dates", () => {
  assert.deepEqual(
    pick(parsePeriod("2025", NOW)),
    { startDate: "2025-01-01", endDate: "2025-12-31" }
  );
  assert.deepEqual(pick(parsePeriod("calendar year 2026", NOW)), { startDate: "2026-01-01", endDate: "2026-12-31" });
  assert.deepEqual(pick(parsePeriod("Q1 2026", NOW)), { startDate: "2026-01-01", endDate: "2026-03-31" });
  assert.deepEqual(pick(parsePeriod("2025 Q4", NOW)), { startDate: "2025-10-01", endDate: "2025-12-31" });
  assert.deepEqual(pick(parsePeriod("November 2026", NOW)), { startDate: "2026-11-01", endDate: "2026-11-30" });
  assert.deepEqual(pick(parsePeriod("Oct 2025", NOW)), { startDate: "2025-10-01", endDate: "2025-10-31" });
  assert.deepEqual(pick(parsePeriod("2026-11", NOW)), { startDate: "2026-11-01", endDate: "2026-11-30" });
  const d = parsePeriod("2026-10-30", NOW);
  assert.deepEqual(pick(d), { startDate: "2026-10-30", endDate: "2026-10-30" });
  assert.equal(d.singleDay, true);
});

test("parsePeriod natural dates in all accepted shapes", () => {
  for (const [input, iso] of [
    ["22 Nov 2023", "2023-11-22"],
    ["Nov 22, 2023", "2023-11-22"],
    ["November 22nd 2023", "2023-11-22"],
    ["2023/11/22", "2023-11-22"],
    ["11/22/2023", "2023-11-22"], // US order
    ["22/11/2023", "2023-11-22"], // first number >12 -> day/month
    ["3rd March 2025", "2025-03-03"],
    ["March 4, 2025", "2025-03-04"], // bare digit day must not be eaten as a form token
    ["December 5, 2019", "2019-12-05"],
    ["March 3rd, 2025", "2025-03-03"],
  ]) {
    const p = parsePeriod(input, NOW);
    assert.equal(p.startDate, iso, input);
    assert.equal(p.endDate, iso, input);
  }
});

test("parsePeriod invalid calendar dates clamp to month end with a note", () => {
  const p = parsePeriod("2025-02-30", NOW);
  assert.equal(p.startDate, "2025-02-28");
  assert.equal(p.endDate, "2025-02-28");
  assert.ok(p.notes.some((n) => /clamp/i.test(n)), JSON.stringify(p.notes));
  const p2 = parsePeriod("2023-02-29", NOW);
  assert.equal(p2.endDate, "2023-02-28");
});

test("parsePeriod ranges in every connector form", () => {
  const cases = [
    ["2025-01-01 to 2025-12-31", "2025-01-01", "2025-12-31"],
    ["2025-01-01 through 2025-06-30", "2025-01-01", "2025-06-30"],
    ["2025-01-01 - 2025-06-30", "2025-01-01", "2025-06-30"],
    ["from 2025-01-01 to 2025-03-31", "2025-01-01", "2025-03-31"],
    ["January 2025 to March 2025", "2025-01-01", "2025-03-31"],
    ["2023-2024", "2023-01-01", "2024-12-31"],
    ["Q1 2025 to Q2 2025", "2025-01-01", "2025-06-30"],
    ["Jan 1, 2025 to Mar 31, 2025", "2025-01-01", "2025-03-31"],
    ["10-Q between 2025-01-01 and 2025-12-31", "2025-01-01", "2025-12-31"],
  ];
  for (const [input, s, e] of cases) {
    const p = parsePeriod(input, NOW);
    assert.equal(p.startDate, s, input);
    assert.equal(p.endDate, e, input);
  }
});

test("parsePeriod since/after/from/before/until open-ended windows", () => {
  assert.equal(parsePeriod("since January 2025", NOW).startDate, "2025-01-01");
  assert.equal(parsePeriod("since 2025-01-01", NOW).endDate, "2026-12-17");
  assert.equal(parsePeriod("after 2025-06-01", NOW).startDate, "2025-06-02");
  assert.equal(parsePeriod("from 2025-01-01", NOW).startDate, "2025-01-01");
  const before = parsePeriod("before 2015-07-01", NOW);
  assert.equal(before.endDate, "2015-06-30");
  assert.equal(before.startDate, "1993-01-01");
  assert.equal(parsePeriod("until March 2025", NOW).endDate, "2025-03-31");
  assert.equal(parsePeriod("through 2025-03-15", NOW).endDate, "2025-03-15");
  assert.equal(parsePeriod("up to 2025", NOW).endDate, "2025-12-31");
});

test("parsePeriod this/last/past calendar units", () => {
  assert.equal(parsePeriod("today", NOW).startDate, "2026-12-17");
  assert.equal(parsePeriod("yesterday", NOW).startDate, "2026-12-16");
  assert.equal(parsePeriod("this month", NOW).startDate, "2026-12-01");
  assert.equal(parsePeriod("this quarter", NOW).startDate, "2026-10-01");
  assert.equal(parsePeriod("this year", NOW).startDate, "2026-01-01");
  // last week = 7-day rolling; last month/quarter/year = previous full unit.
  const lw = parsePeriod("last week", NOW);
  assert.equal(lw.endDate, "2026-12-17");
  assert.equal(lw.startDate, "2026-12-10");
  assert.deepEqual(pick(parsePeriod("last month", NOW)), { startDate: "2026-11-01", endDate: "2026-11-30" });
  assert.deepEqual(pick(parsePeriod("last quarter", NOW)), { startDate: "2026-07-01", endDate: "2026-09-30" });
  assert.deepEqual(pick(parsePeriod("previous year", NOW)), { startDate: "2025-01-01", endDate: "2025-12-31" });
  // past month/year rolling
  assert.equal(parsePeriod("past month", NOW).startDate, "2026-11-17");
  assert.equal(parsePeriod("past year", NOW).startDate, "2025-12-17");
});

test("parsePeriod halves and ordinal quarters", () => {
  assert.deepEqual(pick(parsePeriod("H1 2025", NOW)), { startDate: "2025-01-01", endDate: "2025-06-30" });
  assert.deepEqual(pick(parsePeriod("H2 2025", NOW)), { startDate: "2025-07-01", endDate: "2025-12-31" });
  assert.deepEqual(pick(parsePeriod("first half of 2025", NOW)), { startDate: "2025-01-01", endDate: "2025-06-30" });
  assert.deepEqual(pick(parsePeriod("second half of 2025", NOW)), { startDate: "2025-07-01", endDate: "2025-12-31" });
  assert.deepEqual(pick(parsePeriod("first quarter of 2025", NOW)), { startDate: "2025-01-01", endDate: "2025-03-31" });
  assert.deepEqual(pick(parsePeriod("third quarter 2025", NOW)), { startDate: "2025-07-01", endDate: "2025-09-30" });
  assert.deepEqual(pick(parsePeriod("fourth quarter of 2025", NOW)), { startDate: "2025-10-01", endDate: "2025-12-31" });
});

test("parsePeriod all-time words", () => {
  for (const w of ["all", "all time", "ever", "to date", "historical"]) {
    const p = parsePeriod(w, NOW);
    assert.equal(p.startDate, "1993-01-01", w);
    assert.equal(p.endDate, "2026-12-17", w);
  }
});

test("parsePeriod recency words select the latest basis", () => {
  for (const w of ["latest", "newest", "most recent", "last filing", "current", "most recent filing"]) {
    const p = parsePeriod(w, NOW);
    assert.equal(p.basis, "latest", w);
    assert.equal(p.latest, true, w);
  }
  const withForm = parsePeriod("10-K latest", NOW);
  assert.equal(withForm.basis, "latest");
  assert.deepEqual(withForm.forms, ["10-K"]);
});

test("parsePeriod reporting-period phrases carry basis report_period_end", () => {
  const fy = parsePeriod("fiscal year ended December 31, 2019", NOW);
  assert.equal(fy.basis, "report_period_end");
  assert.equal(fy.reportPeriodEnd, "2019-12-31");
  assert.equal(fy.reportKind, "annual");
  assert.equal(fy.startDate, "2019-12-31");
  const y2 = parsePeriod("year ended 2019-12-31", NOW);
  assert.equal(y2.reportKind, "annual");
  const fye = parsePeriod("FYE 2019-12-31", NOW);
  assert.equal(fye.reportPeriodEnd, "2019-12-31");
  assert.equal(fye.reportKind, "annual");
  const q = parsePeriod("quarter ended March 31, 2020", NOW);
  assert.equal(q.reportKind, "quarter");
  assert.equal(q.reportPeriodEnd, "2020-03-31");
  const pe = parsePeriod("period ended 2020-06-30", NOW);
  assert.equal(pe.reportKind, "period");
  // Month/year granularity uses the end of the expression.
  const m = parsePeriod("fiscal year ended September 2025", NOW);
  assert.equal(m.reportPeriodEnd, "2025-09-30");
});

test("parsePeriod fiscal years keep issuer-evidence basis with optional quarter", () => {
  for (const w of ["FY2025", "FY 2025", "fiscal 2025", "fiscal year 2025"]) {
    const p = parsePeriod(w, NOW);
    assert.equal(p.basis, "fiscal_year_report_date", w);
    assert.equal(p.fiscalYear, 2025, w);
    assert.equal(p.fiscalQuarter, null, w);
  }
  assert.equal(parsePeriod("FY 2025 Q2", NOW).fiscalQuarter, 2);
  assert.equal(parsePeriod("Q3 FY2025", NOW).fiscalQuarter, 3);
  const withForm = parsePeriod("10-K in FY 2025", NOW);
  assert.equal(withForm.fiscalYear, 2025);
  assert.deepEqual(withForm.forms, ["10-K"]);
});

test("parsePeriod forms: explicit Form <X> is any exact SEC filter, bare tokens, punctuation", () => {
  assert.deepEqual(parsePeriod("10-Q in 2025", NOW).forms, ["10-Q"]);
  assert.deepEqual(parsePeriod("10-K and 10-Q during Q3 2025", NOW).forms.sort(), ["10-K", "10-Q"]);
  assert.deepEqual(parsePeriod("20-F/A filings in 2024", NOW).forms, ["20-F/A"]);
  assert.deepEqual(parsePeriod("DEF 14A in 2025", NOW).forms, ["DEF 14A"]);
  assert.deepEqual(parsePeriod("Form 4 during last 30 days", NOW).forms, ["4"]);
  assert.deepEqual(parsePeriod("Form 144 in 2025", NOW).forms, ["144"]);
  assert.deepEqual(parsePeriod("Form DEF 14A in 2025", NOW).forms, ["DEF 14A"]);
  // An explicit form outside the legacy table is an exact filter, never a refusal.
  assert.deepEqual(parsePeriod("Form N-PORT in 2025", NOW).forms, ["N-PORT"]);
  // Terminal punctuation never changes the parse.
  assert.equal(
    parsePeriod("10-K in 2025.", NOW).startDate,
    parsePeriod("10-K in 2025", NOW).startDate
  );
});

test("parsePeriod never throws: unrecognized, conflicting, empty all degrade to disclosed default", () => {
  for (const input of ["flibbertigibbet", "sometime last year-ish", "13 moons ago", "", "   ", null, undefined]) {
    const p = parsePeriod(input, NOW);
    assert.equal(p.basis, "default_last_12_months", JSON.stringify(input));
    assert.equal(p.endDate, "2026-12-17");
    assert.equal(p.startDate, "2025-12-17");
    if (input && String(input).trim()) {
      assert.ok(p.notes.some((n) => n.startsWith(`Period '${input}'`)), JSON.stringify(p.notes));
    }
  }
  // rolling + absolute is an internal conflict -> default, never a silent pick.
  for (const input of ["last 30 days since 2024-01-01", "past 2 weeks in 2024"]) {
    const p = parsePeriod(input, NOW);
    assert.equal(p.basis, "default_last_12_months", input);
  }
  // The default note text matches the disclosed answer contract.
  const p = parsePeriod("flibbertigibbet", NOW);
  assert.match(p.notes[p.notes.length - 1], /^Period 'flibbertigibbet' was not recognized as a date range; showing the last 12 months \(2025-12-17 to 2026-12-17\)$/);
});

function pick(p) {
  return { startDate: p.startDate, endDate: p.endDate };
}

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
  assert.match(filings[0], /^10-Q — Quarterly report filed 2025-11-01 \(period 2025-09-27, accession 0000320193-25-000079\)$/);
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
// cache leaking fixtures between tests. company_tickers.json is cached 6h, so
// ALL tests share the one fixture below — design entity cases around it.
function stubFetch(routes) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    for (const [needle, payload] of Object.entries(routes)) {
      if (u.includes(needle)) {
        if (payload instanceof Error) throw payload;
        if (typeof payload === "function") return payload(url);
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

// One shared company_tickers fixture for every test in the process.
const TICKER_FIXTURE = {
  0: { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
  1: { cik_str: 789019, ticker: "MSFT", title: "MICROSOFT CORP" },
  2: { cik_str: 1999001, ticker: "XOM", title: "ExxonMobil Holdings Corp" },
  3: { cik_str: 1005170, ticker: "UAL", title: "United Airlines Holdings, Inc." },
  4: { cik_str: 731766, ticker: "UNH", title: "UnitedHealth Group Inc" },
  5: { cik_str: 1000184, ticker: "SAP", title: "SAP SE" },
  6: { cik_str: 1403161, ticker: "V", title: "Visa Inc." },
  7: { cik_str: 1045810, ticker: "NVDA", title: "NVIDIA CORP" },
  8: { cik_str: 1067983, ticker: "BRK-B", title: "Berkshire Hathaway Inc" },
};

function entitySearchPayload(pairs) {
  return {
    took: 1,
    hits: {
      total: { value: pairs.length, relation: "eq" },
      hits: pairs.map(([cik, name]) => ({ _id: String(cik), _source: { entity: name }, _score: 1 })),
    },
  };
}

function ftsPayload(total, relation, rows) {
  return {
    took: 1,
    hits: {
      total: { value: total, relation },
      hits: rows.map((r) => ({
        _id: `${r.adsh}:${r.doc || "doc.htm"}`,
        _source: {
          adsh: r.adsh,
          form: r.form || "10-K",
          file_date: r.file_date || "2026-01-15",
          period_ending: r.period || "2025-12-31",
          display_names: [r.name || "Some Filer Inc."],
          ciks: [r.cik || "1234567"],
        },
      })),
    },
  };
}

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



// ---------------------------------------------------------------------------
// B. resolveEntity — tiered, disclosed resolution.
// ---------------------------------------------------------------------------

function tickersRoute() {
  return { "company_tickers.json": TICKER_FIXTURE };
}

test("resolveEntity T1 direct CIK, T2 alias, T3 exact ticker, T4 exact name", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "submissions/CIK0000320193.json": submissionsFixture({ cik: 320193, cikName: "Apple Inc.", recent: RECENT_ONE_2024 }),
    "submissions/CIK0001005170.json": submissionsFixture({ cik: 1005170, cikName: "United Airlines Holdings, Inc.", tickers: ["UAL"], recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const byCik = await resolveEntity("CIK 0000320193");
  assert.equal(byCik.cik10, "0000320193");
  assert.equal(byCik.entityMatch, "cik");
  const byAlias = await resolveEntity("apple");
  assert.equal(byAlias.cik10, "0000320193");
  assert.equal(byAlias.entityMatch, "alias");
  // A ticker that is NOT in the alias table resolves at the ticker tier.
  const byTicker = await resolveEntity("UAL");
  assert.equal(byTicker.entityMatch, "ticker");
  assert.equal(byTicker.cik10, "0001005170");
  const byName = await resolveEntity("Apple Inc.");
  assert.equal(byName.cik10, "0000320193");
  assert.equal(byName.entityMatch, "exact_name");
  assert.equal(byName.requestedEntity, "Apple Inc.");
});

test("resolveEntity pulls a parenthetical ticker or CIK and uses it first", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "submissions/CIK0001000184.json": submissionsFixture({ cik: 1000184, cikName: "SAP SE", tickers: ["SAP"], recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const sap = await resolveEntity("SAP SE (SAP)");
  assert.equal(sap.cik10, "0001000184");
  assert.equal(sap.entityMatch, "ticker");
  const cikParen = await resolveEntity("SAP SE (CIK 1000184)");
  assert.equal(cikParen.cik10, "0001000184");
  assert.equal(cikParen.entityMatch, "cik");
  const exch = await resolveEntity("SAP SE (NASDAQ: SAP)");
  assert.equal(exch.cik10, "0001000184");
});

test("resolveEntity T4b SEC entity search beats T5 squashed for the Exxon shape", async (t) => {
  // "Exxon Mobil" squashed-matches the ticker-list row "ExxonMobil Holdings
  // Corp" (XOM) at T5 — but the SEC entity-search exact hit EXXON MOBIL CORP
  // (CIK 34088) is a T4b match and MUST win, with the ticker-list registrant
  // disclosed as an alternative.
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=Exxon%20Mobil": entitySearchPayload([[34088, "EXXON MOBIL CORP"]]),
    "submissions/CIK0000034088.json": submissionsFixture({ cik: 34088, cikName: "EXXON MOBIL CORP", tickers: [], recent: RECENT_ONE_2024 }),
    "submissions/CIK0001999001.json": submissionsFixture({ cik: 1999001, cikName: "ExxonMobil Holdings Corp", recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const out = await resolveEntity("Exxon Mobil");
  assert.equal(out.cik10, "0000034088");
  assert.equal(out.entityMatch, "sec_entity_search");
  assert.ok(
    out.alternatives.some((a) => /ExxonMobil Holdings/.test(a)),
    JSON.stringify(out.alternatives)
  );
});

test("resolveEntity T5 squashed equality when entity search has no exact hit", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=exxon%20mobil": entitySearchPayload([]),
    "submissions/CIK0001999001.json": submissionsFixture({ cik: 1999001, cikName: "ExxonMobil Holdings Corp", tickers: ["XOM"], recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const out = await resolveEntity("exxon mobil");
  assert.equal(out.cik10, "0001999001");
  assert.equal(out.entityMatch, "normalized_name");
});

test("resolveEntity T6 prefix match discloses alternatives, earliest SEC row wins", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=United": entitySearchPayload([]),
    "submissions/CIK0001005170.json": submissionsFixture({ cik: 1005170, cikName: "United Airlines Holdings, Inc.", tickers: ["UAL"], recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const out = await resolveEntity("United");
  assert.equal(out.cik10, "0001005170"); // earliest row in the SEC size-ordered list
  assert.equal(out.entityMatch, "prefix");
  assert.ok(out.alternatives.length > 0, "prefix match must disclose alternatives");
  assert.ok(out.alternatives.some((a) => /UnitedHealth/.test(a)), JSON.stringify(out.alternatives));
});

test("resolveEntity never resolves a registrant that is merely a prefix of the query", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=Apple%20Inc.%20Fictional%20Division": entitySearchPayload([]),
  });
  t.after(restore);
  // "Apple Inc." is a prefix of the query — the wrong direction. No tier may
  // resolve this; resolution falls through to full-text mention mode (null).
  const out = await resolveEntity("Apple Inc. Fictional Division");
  assert.equal(out, null);
});

test("resolveEntity strips noise words, possessives, quotes, and trailing forms", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "submissions/CIK0000320193.json": submissionsFixture({ cik: 320193, cikName: "Apple Inc.", recent: RECENT_ONE_2024 }),
  });
  t.after(restore);
  const a = await resolveEntity("The Apple Inc. filings");
  assert.equal(a.cik10, "0000320193");
  const b = await resolveEntity("\"Apple Inc.\"");
  assert.equal(b.cik10, "0000320193");
  const c = await resolveEntity("Apple Inc. 10-Q");
  assert.equal(c.cik10, "0000320193");
  assert.deepEqual(c.forms, ["10-Q"]);
});

// ---------------------------------------------------------------------------
// lookupFilings — basis-specific behaviour with mocked upstreams.
// ---------------------------------------------------------------------------

function col(rows) {
  const out = { accessionNumber: [], filingDate: [], reportDate: [], acceptanceDateTime: [], form: [], primaryDocument: [], primaryDocDescription: [] };
  for (const r of rows) {
    out.accessionNumber.push(r.acc);
    out.filingDate.push(r.fd);
    out.reportDate.push(r.rd ?? "");
    out.acceptanceDateTime.push(`${r.fd}T20:00:00.000Z`);
    out.form.push(r.form);
    out.primaryDocument.push(r.doc || "doc.htm");
    out.primaryDocDescription.push(r.form);
  }
  return out;
}

test("lookupFilings latest basis: single newest filing, trailing-12m count disclosed", async (t) => {
  const recent = col([
    { acc: "0001403161-26-000172", fd: "2026-12-10", form: "8-K" },
    { acc: "0001403161-26-000100", fd: "2026-06-01", form: "8-K" },
    { acc: "0001403161-26-000090", fd: "2026-01-05", form: "8-K" },
  ]);
  const sub = submissionsFixture({ cik: 1403161, cikName: "Visa Inc.", tickers: ["V"], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001403161.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001403161", "newest");
  assert.equal(out.period_basis, "latest");
  assert.equal(out.filing_count, 1);
  assert.equal(out.filing_details[0].accession_number, "0001403161-26-000172");
  assert.equal(out.period_start, "2026-12-10");
  assert.equal(out.period_end, "2026-12-10");
  assert.match(out.answer, /3 matching filing\(s\) in the trailing 12 months/);
});

test("lookupFilings report_period_end restricts to periodic forms and matches reportDate", async (t) => {
  const recent = col([
    { acc: "0001527166-20-000006", fd: "2020-02-20", rd: "2019-12-31", form: "10-K" },
    { acc: "0001527166-20-000012", fd: "2020-02-25", rd: "2019-12-31", form: "10-K/A" },
    { acc: "0001527166-20-000030", fd: "2020-03-01", rd: "2019-12-31", form: "8-K" }, // same reportDate but NOT periodic
    { acc: "0001527166-20-000031", fd: "2020-03-02", rd: "", form: "10-K" }, // no reportDate — never equals
    { acc: "0001527166-20-000040", fd: "2020-05-10", rd: "2020-03-31", form: "10-Q" },
  ]);
  const sub = submissionsFixture({ cik: 1527166, cikName: "Carlyle Group", recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001527166.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001527166", "fiscal year ended December 31, 2019");
  assert.equal(out.period_basis, "report_period_end");
  assert.deepEqual(out.filing_details.map((d) => d.accession_number).sort(), [
    "0001527166-20-000006",
    "0001527166-20-000012",
  ]);
  assert.ok(out.filing_details.every((d) => d.report_date === "2019-12-31"));
  // quarter phrases restrict to 10-Q/10-QT.
  const q = await lookupFilings("CIK 0001527166", "quarter ended March 31, 2020");
  assert.deepEqual(q.filing_details.map((d) => d.accession_number), ["0001527166-20-000040"]);
  // An explicit form filter replaces the periodic restriction.
  const explicit = await lookupFilings("CIK 0001527166", "8-K fiscal year ended December 31, 2019");
  assert.deepEqual(explicit.filing_details.map((d) => d.accession_number), ["0001527166-20-000030"]);
});

test("lookupFilings fiscal year from XBRL evidence: window, quarter, and form filter", async (t) => {
  // Apple-shaped: FY ends late September. 10-K FY2025 accession K25 with
  // reportDate 2025-09-27; three 10-Qs inside the year; one 10-Q outside.
  const recent = col([
    { acc: "0001666001-25-000079", fd: "2025-10-31", rd: "2025-09-27", form: "10-K" },
    { acc: "0001666001-25-000073", fd: "2025-08-01", rd: "2025-06-28", form: "10-Q" },
    { acc: "0001666001-25-000057", fd: "2025-05-01", rd: "2025-03-29", form: "10-Q" },
    { acc: "0001666001-25-000008", fd: "2025-01-31", rd: "2024-12-28", form: "10-Q" },
    { acc: "0001666001-24-000090", fd: "2024-11-01", rd: "2024-09-28", form: "10-K" }, // FY2024 annual — outside FY2025
    { acc: "0001666001-25-000500", fd: "2025-02-10", rd: "", form: "8-K" }, // no reportDate -> filingDate inside window
  ]);
  const sub = submissionsFixture({ cik: 1666001, cikName: "FY Evidence Co", fiscalYearEnd: "0927", recent, files: [] });
  const xbrl = {
    cik: 1666001,
    units: {
      shares: [
        { accn: "0001666001-25-000079", fy: 2025, fp: "FY", form: "10-K", end: "2025-10-20" },
        { accn: "0001666001-25-000073", fy: 2025, fp: "Q3", form: "10-Q", end: "2025-07-10" },
        { accn: "0001666001-25-000057", fy: 2025, fp: "Q2", form: "10-Q", end: "2025-04-10" },
        { accn: "0001666001-25-000008", fy: 2025, fp: "Q1", form: "10-Q", end: "2025-01-10" },
        { accn: "0001666001-24-000090", fy: 2024, fp: "FY", form: "10-K", end: "2024-10-20" },
      ],
    },
  };
  const restore = stubFetch({
    "submissions/CIK0001666001.json": sub,
    "companyconcept/CIK0001666001": xbrl,
  });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666001", "fiscal year 2025");
  assert.equal(out.period_basis, "fiscal_year_report_date");
  assert.equal(out.period_end, "2025-09-27");
  assert.equal(out.period_start, "2024-09-29"); // day after FY2024 end
  const accs = out.filing_details.map((d) => d.accession_number).sort();
  // The FY2024 10-K (reportDate 2024-09-28) is outside the window; everything else is inside.
  assert.ok(!accs.includes("0001666001-24-000090"), accs.join(","));
  assert.ok(accs.includes("0001666001-25-000079"));
  // Form-filtered: only the 10-K.
  const k = await lookupFilings("CIK 0001666001", "10-K in FY 2025");
  assert.deepEqual(k.filing_details.map((d) => d.accession_number), ["0001666001-25-000079"]);
  // Quarter selection uses the XBRL (fy, fp) pairs.
  const q1 = await lookupFilings("CIK 0001666001", "FY 2025 Q1");
  assert.deepEqual(q1.filing_details.map((d) => d.accession_number), ["0001666001-25-000008"]);
  const q4 = await lookupFilings("CIK 0001666001", "FY2025 Q4");
  assert.deepEqual(q4.filing_details.map((d) => d.accession_number), ["0001666001-25-000079"]);
});

test("lookupFilings fiscal profile fallback: estimate window, confidence 0.7, disclosed", async (t) => {
  const recent = col([
    { acc: "0001666002-25-000001", fd: "2025-11-01", rd: "2025-09-27", form: "10-K" },
  ]);
  const sub = submissionsFixture({ cik: 1666002, cikName: "No XBRL Co", fiscalYearEnd: "0927", recent, files: [] });
  const restore = stubFetch({
    "submissions/CIK0001666002.json": sub,
    "companyconcept/CIK0001666002": { cik: 1666002, units: {} }, // no evidence
  });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666002", "fiscal year 2025");
  assert.equal(out.period_basis, "fiscal_year_profile_estimate");
  assert.equal(out.confidence, 0.7);
  assert.ok(out.period_notes.some((n) => /estimate/i.test(n)));
  // window = (FYE(2024)+7d, FYE(2025)+7d] = 2024-10-05 .. 2025-10-04
  assert.equal(out.period_start, "2024-10-05");
  assert.equal(out.period_end, "2025-10-04");
  assert.equal(out.filing_count, 1);
});

test("lookupFilings fiscal with no evidence at all falls to disclosed 12-month default", async (t) => {
  const sub = submissionsFixture({ cik: 1666003, cikName: "No Evidence Co", fiscalYearEnd: "", recent: RECENT_ONE_2024, files: [] });
  delete sub.fiscalYearEnd;
  const restore = stubFetch({
    "submissions/CIK0001666003.json": sub,
    "companyconcept/CIK0001666003": { cik: 1666003, units: {} },
  });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666003", "FY 2024");
  assert.equal(out.period_basis, "default_last_12_months");
  assert.equal(out.confidence, 0.5);
});

test("lookupFilings single date with zero filing matches retries as reportDate", async (t) => {
  const recent = col([
    { acc: "0001666004-25-000001", fd: "2025-11-05", rd: "2025-09-30", form: "10-Q" },
  ]);
  const sub = submissionsFixture({ cik: 1666004, cikName: "ReportDate Co", recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001666004.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666004", "2025-09-30");
  assert.equal(out.period_basis, "report_date");
  assert.equal(out.filing_count, 1);
  assert.match(out.answer, /report period end/);
});

test("lookupFilings report-date bases fetch archives overlapping [start, end+400d]", async (t) => {
  const archive = {
    accessionNumber: ["0001666005-20-000006"],
    filingDate: ["2020-02-20"],
    reportDate: ["2019-12-31"],
    acceptanceDateTime: ["2020-02-20T20:00:00.000Z"],
    form: ["10-K"],
    primaryDocument: ["c-2019.htm"],
    primaryDocDescription: ["10-K"],
  };
  const sub = submissionsFixture({
    cik: 1666005,
    cikName: "Archive Overlap Co",
    recent: RECENT_ONE_2024,
    files: [
      // filingFrom..To overlaps [2019-12-31, 2021-02-03] -> must be fetched.
      { name: "CIK0001666005-submissions-001.json", filingCount: 1, filingFrom: "2020-01-01", filingTo: "2020-12-31" },
    ],
  });
  const restore = stubFetch({
    "submissions/CIK0001666005.json": sub,
    "CIK0001666005-submissions-001.json": archive,
  });
  t.after(restore);
  const out = await lookupFilings("CIK 0001666005", "fiscal year ended December 31, 2019");
  assert.equal(out.filing_count, 1);
  assert.equal(out.history_files_fetched, 1);
  assert.equal(out.filing_details[0].accession_number, "0001666005-20-000006");
});

test("lookupFilings differing entity/period form filters are a disclosed union", async (t) => {
  const recent = col([
    { acc: "0001990002-25-000001", fd: "2025-05-01", rd: "2025-03-31", form: "10-Q" },
    { acc: "0001990002-25-000002", fd: "2025-11-01", rd: "2025-09-30", form: "10-K" },
    { acc: "0001990002-25-000003", fd: "2025-03-01", rd: "", form: "8-K" },
  ]);
  const sub = submissionsFixture({ cik: 1990002, cikName: "Union Co", recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001990002.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001990002 10-Q", "10-K in 2025");
  assert.deepEqual(out.form_filter.sort(), ["10-K", "10-Q"]);
  assert.equal(out.filing_count, 2); // the 8-K is excluded by the union filter
  assert.match(out.answer, /union/i);
  assert.ok(out.period_notes.some((n) => /union/i.test(n)));
});

test("lookupFilings unrecognized period answers with the disclosed default, confidence 0.5", async (t) => {
  const sub = submissionsFixture({ cik: 1990003, cikName: "Default Co", recent: RECENT_ONE_2024, files: [] });
  const restore = stubFetch({ "submissions/CIK0001990003.json": sub });
  t.after(restore);
  const out = await lookupFilings("CIK 0001990003", "flibbertigibbet");
  assert.equal(out.period_basis, "default_last_12_months");
  assert.equal(out.confidence, 0.5);
  assert.match(out.answer, /^Period 'flibbertigibbet' was not recognized as a date range; showing the last 12 months/);
});

// ---------------------------------------------------------------------------
// Full-text mention mode.
// ---------------------------------------------------------------------------

test("full-text mention mode answers count, gte wording, urls and entity fields", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=Federal%20Register": entitySearchPayload([]),
    "search-index?q=%22Federal%20Register%22": ftsPayload(1200, "gte", [
      { adsh: "0001104659-26-098771", form: "10-K", file_date: "2026-11-01", name: "Mentioned Co", cik: "555666", doc: "m-10k.htm" },
    ]),
  });
  t.after(restore);
  const out = await lookupFilings("Federal Register", "last 12 months");
  assert.equal(out.entity_match, "full_text_mention");
  assert.equal(out.cik, null);
  assert.equal(out.filing_count, 1200);
  assert.match(out.answer, /^'Federal Register' is not an SEC registrant name on file/);
  assert.match(out.answer, /at least 1200 filing/);
  assert.equal(out.urls[0], "https://www.sec.gov/Archives/edgar/data/555666/000110465926098771/m-10k.htm");
  assert.equal(out.filing_details[0].form, "10-K");
});

test("full-text mention mode clamps pre-2001 windows and degrades fiscal bases with a note", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=Nonexistent%20MMM%20Co": entitySearchPayload([]),
    "search-index?q=%22Nonexistent%20MMM%20Co%22": ftsPayload(2, "eq", [
      { adsh: "0001104659-26-000001", file_date: "2026-06-01" },
    ]),
  });
  t.after(restore);
  const out = await lookupFilings("Nonexistent MMM Co", "all time");
  assert.ok(out.period_notes.some((n) => /2001 onward/.test(n)), JSON.stringify(out.period_notes));
  assert.equal(out.period_start, "2001-01-01");
  const fy = await lookupFilings("Nonexistent MMM Co", "FY 2025");
  assert.equal(fy.period_basis, "default_last_12_months");
  assert.ok(fy.period_notes.some((n) => /cannot apply/.test(n)));
});

test("full-text mention upstream failure is an unavailable error", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=ZZZ%20Failing%20Co": entitySearchPayload([]),
    "search-index?q=%22ZZZ%20Failing%20Co%22": { __status: 500, body: "boom" },
  });
  t.after(restore);
  await assert.rejects(() => lookupFilings("ZZZ Failing Co", "2025"), (e) => {
    assert.equal(e.status, "unavailable");
    return true;
  });
});

test("entity search retries one transient 500 and then resolves", async (t) => {
  let calls = 0;
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=Retry%20Co": () => {
      calls++;
      if (calls === 1) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify(entitySearchPayload([[12345, "RETRY CO"]])), { status: 200 });
    },
    "submissions/CIK0000012345.json": submissionsFixture({
      cik: 12345,
      cikName: "RETRY CO",
      recent: col([{ acc: "0000012345-25-000001", fd: "2025-06-01", form: "10-K" }]),
      files: [],
    }),
  });
  t.after(restore);
  const out = await lookupFilings("Retry Co", "2025");
  assert.equal(out.filing_count, 1);
  assert.equal(out.cik, "0000012345");
  assert.ok(calls >= 2, `calls ${calls}`);
});

test("full-text malformed payloads fail unavailable, never a silent zero", async (t) => {
  const restore = stubFetch({
    ...tickersRoute(),
    "keysTyped=ZZZ%20Malformed%20Co": entitySearchPayload([]),
    "search-index?q=%22ZZZ%20Malformed%20Co%22": { unexpected: true },
  });
  t.after(restore);
  await assert.rejects(() => lookupFilings("ZZZ Malformed Co", "2025"), (e) => {
    assert.equal(e.http, 502);
    assert.equal(e.status, "unavailable");
    return true;
  });
});

test("missing entity is still an unresolved error end to end", async (t) => {
  await assert.rejects(() => lookupFilings("", "2025"), (e) => {
    assert.equal(e.http, 400);
    assert.equal(e.status, "unresolved");
    return true;
  });
});

// ---------------------------------------------------------------------------
// D. Private request journal.
// ---------------------------------------------------------------------------

test("journal: opt-in env, one JSON line, 0600, rotation, failure isolation", async (t) => {
  const { mkdtempSync, readFileSync: rf, statSync, writeFileSync, readdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "edgar-journal-"));
  const jp = join(dir, "journal.jsonl");

  const origEnv = process.env.REQUEST_JOURNAL_PATH;
  t.after(() => {
    if (origEnv == null) delete process.env.REQUEST_JOURNAL_PATH;
    else process.env.REQUEST_JOURNAL_PATH = origEnv;
  });

  // Unset -> no-op, disabled.
  delete process.env.REQUEST_JOURNAL_PATH;
  assert.equal(journalEnabled(), false);
  await journalWrite({ probe: 1 });
  assert.ok(!readdirSync(dir).length, "unset journal must write nothing");

  // Set -> writes one line, creates 0600.
  process.env.REQUEST_JOURNAL_PATH = jp;
  assert.equal(journalEnabled(), true);
  await journalWrite({ ts: "x", result: "ok", filing_count: 3 });
  const mode = statSync(jp).mode & 0o777;
  assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  const lines = rf(jp, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).filing_count, 3);

  // Rotation at >5MB keeps exactly one .1 backup.
  writeFileSync(jp, "x".repeat(5 * 1024 * 1024 + 10));
  await journalWrite({ rotated: true });
  assert.ok(readdirSync(dir).includes("journal.jsonl.1"), "rotation backup missing");
  const after = rf(jp, "utf8").trim();
  assert.ok(after.includes('"rotated":true'));

  // Write failure isolation: a path inside a nonexistent directory must never throw.
  process.env.REQUEST_JOURNAL_PATH = join(dir, "no-such-dir", "j.jsonl");
  await journalWrite({ never: "throws" });
});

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

  // GET/POST equivalence WITHOUT any upstream dependency: a missing entity
  // errors before any network is needed, identically on both routes.
  const g = await (await fetch(`${base}/v1/filings?entity=&period=2025`)).json();
  const p = await (
    await fetch(`${base}/v1/filings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity: "", period: "2025" }),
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

// ---------------------------------------------------------------------------
// 0.1.4 — CIK-bearing entity strings, ticker decorations, trailing tickers,
// extended period grammar, answer enrichment.
// ---------------------------------------------------------------------------

const NOW2 = new Date("2026-12-20T00:00:00Z");

test("0.1.4: parsePeriod regression table — previously-recognised inputs are bit-identical", () => {
  const exp = {
    "2023": ["2023-01-01", "2023-12-31"],
    "Q4 2023": ["2023-10-01", "2023-12-31"],
    "22 Nov 2023": ["2023-11-22", "2023-11-22"],
    "11/22/2023": ["2023-11-22", "2023-11-22"],
    "between 2023-01-01 and 2023-12-31": ["2023-01-01", "2023-12-31"],
    "Jan 2023 - Mar 2023": ["2023-01-01", "2023-03-31"],
    "last quarter": ["2026-07-01", "2026-09-30"],
    "last year": ["2025-01-01", "2025-12-31"],
    "8-K filings in March 2025": ["2025-03-01", "2025-03-31"],
    "Form 4 last 30 days": ["2026-11-20", "2026-12-20"],
    "13F-HR Q3 2024": ["2024-07-01", "2024-09-30"],
  };
  for (const [input, [s, e]] of Object.entries(exp)) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.basis, "calendar_filing_date", input);
    assert.equal(p.startDate, s, input);
    assert.equal(p.endDate, e, input);
  }
  for (const input of ["latest", "newest", "most recent"]) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.basis, "latest", input);
    assert.equal(p.latest, true, input);
  }
  assert.equal(parsePeriod("FY2024", NOW2).basis, "fiscal_year_report_date");
  const fye = parsePeriod("fiscal year ending September 28, 2024", NOW2);
  assert.equal(fye.basis, "report_period_end");
  assert.equal(fye.startDate, "2024-09-28");
  assert.equal(parsePeriod("flibbertigibbet nonsense", NOW2).basis, "default_last_12_months");
});

test("0.1.4: parsePeriod dotted and slash range separators", () => {
  const cases = [
    ["2023-01-01..2023-12-31", "2023-01-01", "2023-12-31"],
    ["2023-01-01/2023-12-31", "2023-01-01", "2023-12-31"],
    ["2023-01..2023-06", "2023-01-01", "2023-06-30"],
    ["2022..2024", "2022-01-01", "2024-12-31"],
    ["01/01/2025-12/31/2025", "2025-01-01", "2025-12-31"],
    ["01/01/2025 - 12/31/2025", "2025-01-01", "2025-12-31"],
    ["1/1/2025 to 6/30/2025", "2025-01-01", "2025-06-30"],
  ];
  for (const [input, s, e] of cases) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.startDate, s, input);
    assert.equal(p.endDate, e, input);
    assert.equal(p.basis, "calendar_filing_date", input);
  }
  // single slash-dates are never split
  assert.equal(parsePeriod("11/22/2023", NOW2).startDate, "2023-11-22");
  assert.deepEqual(pick(parsePeriod("3/2025", NOW2)), { startDate: "2025-03-01", endDate: "2025-03-31" });
});

test("0.1.4: parsePeriod form-list connectors and form-slash-form lists", () => {
  const p = parsePeriod("10-K, 10-Q and 8-K in 2024", NOW2);
  assert.deepEqual(p.forms, ["10-K", "10-Q", "8-K"]);
  assert.equal(p.startDate, "2024-01-01");
  assert.equal(p.endDate, "2024-12-31");
  const sl = parsePeriod("10-K/10-Q 2025", NOW2);
  assert.deepEqual(sl.forms, ["10-K", "10-Q"]);
  assert.equal(sl.startDate, "2025-01-01");
  assert.equal(sl.endDate, "2025-12-31");
  // slashes inside one form name and inside dates are not connectors
  const amend = parsePeriod("10-K/A in 2024", NOW2);
  assert.deepEqual(amend.forms, ["10-K/A"]);
  const between = parsePeriod("10-Q between 2025-01-01 and 2025-12-31", NOW2);
  assert.equal(between.startDate, "2025-01-01");
  assert.equal(between.endDate, "2025-12-31");
});

test("0.1.4: parsePeriod recency plus form, TTM words, number words", () => {
  for (const input of ["last 10-K", "latest 10-K", "the last 10-Q", "most recent 10-K"]) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.basis, "latest", input);
    assert.equal(p.latest, true, input);
    assert.ok(p.forms.length >= 1, input);
  }
  assert.deepEqual(parsePeriod("last 10-K", NOW2).forms, ["10-K"]);
  for (const input of ["TTM", "LTM", "trailing twelve months", "trailing 12 months", "trailing year"]) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.basis, "calendar_filing_date", input);
    assert.equal(p.startDate, "2025-12-20", input);
    assert.equal(p.endDate, "2026-12-20", input);
    assert.ok(!p.notes.some((n) => /not recognized/.test(n)), input);
  }
  assert.equal(parsePeriod("last twelve months", NOW2).startDate, "2025-12-20");
  assert.equal(parsePeriod("past six months", NOW2).startDate, "2026-06-20");
  assert.equal(parsePeriod("last three years", NOW2).startDate, "2023-12-20");
});

test("0.1.4: parsePeriod as-of, week-of, month-of", () => {
  const asof = parsePeriod("as of 2024-06-30", NOW2);
  assert.equal(asof.startDate, "2023-06-30");
  assert.equal(asof.endDate, "2024-06-30");
  assert.ok(asof.notes.some((n) => /interpreted 'as of 2024-06-30' as the 12 months ending 2024-06-30/.test(n)));
  const wk = parsePeriod("week of 2024-03-04", NOW2);
  assert.deepEqual(pick(wk), { startDate: "2024-03-04", endDate: "2024-03-10" });
  const we = parsePeriod("week ending 2024-03-04", NOW2);
  assert.deepEqual(pick(we), { startDate: "2024-02-27", endDate: "2024-03-04" });
  const mo = parsePeriod("month of March 2024", NOW2);
  assert.deepEqual(pick(mo), { startDate: "2024-03-01", endDate: "2024-03-31" });
});

test("0.1.4: parsePeriod form-class words map and disclose", () => {
  const ar = parsePeriod("2019 annual report", NOW2);
  assert.deepEqual(ar.forms, ["10-K", "20-F", "40-F"]);
  assert.equal(ar.startDate, "2019-01-01");
  assert.equal(ar.endDate, "2019-12-31");
  assert.ok(ar.notes.some((n) => /read as forms 10-K, 20-F, 40-F/.test(n)));
  assert.deepEqual(parsePeriod("quarterly", NOW2).forms, ["10-Q"]);
  assert.deepEqual(parsePeriod("current report", NOW2).forms, ["8-K", "6-K"]);
  assert.deepEqual(parsePeriod("proxy statement", NOW2).forms, ["DEF 14A"]);
  assert.deepEqual(parsePeriod("insider trading", NOW2).forms, ["3", "4", "5"]);
  // empty remainder keeps the disclosed form-only default
  assert.equal(parsePeriod("annual", NOW2).basis, "default_last_12_months");
  assert.deepEqual(parsePeriod("annual", NOW2).forms, ["10-K", "20-F", "40-F"]);
});

test("0.1.4: parsePeriod fiscal recency, since-IPO all-time words", () => {
  const fy = parsePeriod("last fiscal year", NOW2);
  assert.equal(fy.basis, "latest");
  assert.equal(fy.latest, true);
  assert.deepEqual(fy.forms, ["10-K", "20-F", "40-F"]);
  const fq = parsePeriod("most recent fiscal quarter", NOW2);
  assert.equal(fq.basis, "latest");
  assert.deepEqual(fq.forms, ["10-Q"]);
  for (const input of ["since IPO", "since inception", "since listing", "lifetime", "entire history", "all filings", "full history"]) {
    const p = parsePeriod(input, NOW2);
    assert.equal(p.startDate, "1993-01-01", input);
    assert.equal(p.endDate, "2026-12-20", input);
  }
});

test("0.1.4: parsePeriod decorated years, quarter spans, halves, year-scoped YTD, month ranges, bare rolling", () => {
  for (const input of ["CY2025", "CY 2025", "calendar 2025", "year 2025", "the year 2025", "in the year 2025", "full year 2025"]) {
    assert.deepEqual(pick(parsePeriod(input, NOW2)), { startDate: "2025-01-01", endDate: "2025-12-31" }, input);
  }
  assert.equal(parsePeriod("FY2025", NOW2).basis, "fiscal_year_report_date"); // FY stays fiscal
  assert.deepEqual(pick(parsePeriod("Q1-Q3 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-09-30" });
  assert.deepEqual(pick(parsePeriod("Q1 to Q3 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-09-30" });
  assert.deepEqual(pick(parsePeriod("first three quarters of 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-09-30" });
  assert.deepEqual(pick(parsePeriod("first two quarters of 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-06-30" });
  assert.deepEqual(pick(parsePeriod("1H 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-06-30" });
  assert.deepEqual(pick(parsePeriod("2H 2025", NOW2)), { startDate: "2025-07-01", endDate: "2025-12-31" });
  assert.deepEqual(pick(parsePeriod("H2 2025", NOW2)), { startDate: "2025-07-01", endDate: "2025-12-31" });
  // year-scoped YTD
  assert.deepEqual(pick(parsePeriod("2026 YTD", NOW2)), { startDate: "2026-01-01", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("YTD 2026", NOW2)), { startDate: "2026-01-01", endDate: "2026-12-20" });
  const past = parsePeriod("2024 YTD", NOW2);
  assert.deepEqual(pick(past), { startDate: "2024-01-01", endDate: "2024-12-31" });
  assert.ok(past.notes.some((n) => /full year/.test(n)));
  assert.deepEqual(pick(parsePeriod("ytd", NOW2)), { startDate: "2026-01-01", endDate: "2026-12-20" });
  // month ranges sharing one year
  assert.deepEqual(pick(parsePeriod("Jan-Mar 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-03-31" });
  assert.deepEqual(pick(parsePeriod("January to March 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-03-31" });
  assert.deepEqual(pick(parsePeriod("Jan–Jun 2025", NOW2)), { startDate: "2025-01-01", endDate: "2025-06-30" });
  // bare / decorated rolling windows — and never a Form 5 filter
  const five = parsePeriod("5 years", NOW2);
  assert.deepEqual(pick(five), { startDate: "2021-12-20", endDate: "2026-12-20" });
  assert.deepEqual(five.forms, []);
  assert.deepEqual(pick(parsePeriod("18 months", NOW2)), { startDate: "2025-06-20", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("90 days", NOW2)), { startDate: "2026-09-21", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("over the last 5 years", NOW2)), { startDate: "2021-12-20", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("in the last 30 days", NOW2)), { startDate: "2026-11-20", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("previous 3 months", NOW2)), { startDate: "2026-09-20", endDate: "2026-12-20" });
  assert.deepEqual(pick(parsePeriod("trailing 6 months", NOW2)), { startDate: "2026-06-20", endDate: "2026-12-20" });
});

// --- entity resolution ----------------------------------------------------

function subStub(rows) {
  const routes = { "company_tickers.json": TICKER_FIXTURE, "search-index?keysTyped=": entitySearchPayload([]) };
  for (const [cik, name, tickers] of rows) {
    routes[`submissions/CIK${cik}.json`] = submissionsFixture({ cik: Number(cik), cikName: name, tickers, recent: col([]), files: [] });
  }
  return routes;
}

test("0.1.4: explicit CIK anywhere in the entity string wins", async (t) => {
  const restore = stubFetch(subStub([
    ["0001403161", "Visa Inc.", ["V"]],
    ["0001679788", "Coinbase Global, Inc.", ["COIN"]],
    ["0000034088", "Exxon Mobil Corp", []],
    ["0000104169", "Walmart Inc.", ["WMT"]],
    ["0000320193", "Apple Inc.", ["AAPL"]],
  ]));
  t.after(restore);
  for (const [input, cik] of [
    ["Visa Inc. V CIK 0001403161", "0001403161"],
    ["Coinbase Global, Inc. COIN CIK 1679788", "0001679788"],
    ["Exxon Mobil Corporation (XOM), CIK 34088", "0000034088"],
    ["Walmart Inc. WMT CIK 0000104169", "0000104169"],
    ["Apple Inc. - CIK 320193", "0000320193"],
    ["SEC registrant 0000320193", "0000320193"],
    ["1403161", "0001403161"],
  ]) {
    const out = await resolveEntity(input);
    assert.equal(out.cik10, cik, input);
    assert.equal(out.entityMatch, "cik", input);
  }
});

test("0.1.4: stated CIK that does not exist falls back to the name with a note", async (t) => {
  const restore = stubFetch(subStub([["0000320193", "Apple Inc.", ["AAPL"]]]));
  t.after(restore);
  const out = await resolveEntity("Apple Inc. CIK 0009999999");
  assert.equal(out.cik10, "0000320193");
  assert.notEqual(out.entityMatch, "cik");
  assert.ok((out.notes || []).some((n) => /stated CIK 0009999999 was not found/.test(n)), JSON.stringify(out.notes));
});

test("0.1.4: digits that are not labelled or padded are never read as a CIK", async (t) => {
  const restore = stubFetch(subStub([]));
  t.after(restore);
  const out = await resolveEntity("Form 10-K 2024");
  assert.ok(out === null || out.entityMatch !== "cik");
});

test("0.1.4: exchange and Bloomberg ticker decorations resolve through the ticker tier", async (t) => {
  const restore = stubFetch(subStub([
    ["0000320193", "Apple Inc.", ["AAPL"]],
    ["0000789019", "MICROSOFT CORP", ["MSFT"]],
  ]));
  t.after(restore);
  assert.equal((await resolveEntity("NASDAQ:AAPL")).cik10, "0000320193");
  assert.equal((await resolveEntity("ticker: MSFT")).cik10, "0000789019");
  assert.equal((await resolveEntity("AAPL US")).cik10, "0000320193");
  assert.equal((await resolveEntity("AAPL US Equity")).cik10, "0000320193");
});

test("0.1.4: trailing upper-case ticker split resolves name-plus-ticker strings", async (t) => {
  const restore = stubFetch(subStub([
    ["0001045810", "NVIDIA CORP", ["NVDA"]],
    ["0001067983", "Berkshire Hathaway Inc", ["BRK-B", "BRK-A"]],
  ]));
  t.after(restore);
  const nv = await resolveEntity("NVIDIA Corporation NVDA");
  assert.equal(nv.cik10, "0001045810");
  const brk = await resolveEntity("Berkshire Hathaway Inc. BRK.B");
  assert.equal(brk.cik10, "0001067983");
});

test("0.1.4: unknown names still fall through to the fallback path (null)", async (t) => {
  const restore = stubFetch(subStub([]));
  t.after(restore);
  const out = await resolveEntity("Zzzqqq Neverheardofit Holdings");
  assert.equal(out, null);
});

// --- answer enrichment ----------------------------------------------------

test("0.1.4: headline names the CIK; form_counts cover all matched before limit; By form sentence", async (t) => {
  const recent = col([
    { acc: "0001555001-26-000007", fd: "2026-12-01", form: "144" },
    { acc: "0001555001-26-000006", fd: "2026-11-01", form: "144" },
    { acc: "0001555001-26-000005", fd: "2026-10-01", form: "144" },
    { acc: "0001555001-26-000004", fd: "2026-09-01", form: "144" },
    { acc: "0001555001-26-000003", fd: "2026-08-01", form: "8-K" },
    { acc: "0001555001-26-000002", fd: "2026-07-01", form: "8-K" },
    { acc: "0001555001-26-000001", fd: "2026-06-01", form: "10-Q" },
  ]);
  const sub = submissionsFixture({ cik: 1555001, cikName: "Insider Heavy Inc.", tickers: ["INH"], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555001.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555001", "2026", { limit: 2 });
  assert.equal(out.filing_count, 7);
  assert.equal(out.returned_count, 2); // limit truncation
  const total = Object.values(out.form_counts).reduce((a, b) => a + b, 0);
  assert.equal(total, 7); // form_counts span ALL matched filings, not the truncated view
  assert.deepEqual(out.form_counts, { 144: 4, "8-K": 2, "10-Q": 1 });
  assert.match(out.answer, /By form: 4 Form 144, 2 Form 8-K and 1 Form 10-Q\./);
  assert.equal(out.key_report_count, 3);
  assert.match(out.answer, /Insider Heavy Inc\. \(INH, CIK 0001555001\) has 7 SEC EDGAR filings, including 3 key reports \(1 10-Q, 2 8-K\) for the period '2026' \(filing-date window 2026-01-01 to 2026-12-31\)\./);
});

test("0.1.4: By form sentence suppressed under 2 filings or a single form", async (t) => {
  const recent = col([
    { acc: "0001555002-26-000003", fd: "2026-12-01", form: "8-K" },
    { acc: "0001555002-26-000002", fd: "2026-11-01", form: "8-K" },
    { acc: "0001555002-26-000001", fd: "2026-10-01", form: "8-K" },
  ]);
  const sub = submissionsFixture({ cik: 1555002, cikName: "One Form Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555002.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555002", "2026");
  assert.equal(out.filing_count, 3);
  assert.doesNotMatch(out.answer, /By form:/);
  // no ticker: headline is NAME (CIK ...)
  assert.match(out.answer, /One Form Co \(CIK 0001555002\) has 3 SEC EDGAR filings/);
});

test("0.1.4: latest_by_form only in latest mode without a form filter", async (t) => {
  const recent = col([
    { acc: "0001555003-26-000172", fd: "2026-12-10", form: "8-K" },
    { acc: "0001555003-26-000100", fd: "2026-11-05", form: "10-K", rd: "2026-09-30" },
    { acc: "0001555003-26-000099", fd: "2026-08-01", form: "10-Q", rd: "2026-06-30" },
  ]);
  const sub = submissionsFixture({ cik: 1555003, cikName: "Periodic Co", tickers: ["PRC"], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555003.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555003", "latest");
  assert.equal(out.period_basis, "latest");
  assert.deepEqual(out.latest_by_form, [
    { form: "10-K", filing_date: "2026-11-05", accession: "0001555003-26-000100" },
    { form: "10-Q", filing_date: "2026-08-01", accession: "0001555003-26-000099" },
    { form: "8-K", filing_date: "2026-12-10", accession: "0001555003-26-000172" },
  ]);
  assert.match(out.answer, /Most recent periodic and current reports: 10-K filed 2026-11-05 \(accession 0001555003-26-000100\)/);
  // form-filtered latest suppresses it
  const filtered = await lookupFilings("CIK 0001555003", "latest 10-K");
  assert.deepEqual(filtered.latest_by_form, []);
  assert.doesNotMatch(filtered.answer, /Most recent periodic and current reports/);
  // non-latest windows never carry it
  const win = await lookupFilings("CIK 0001555003", "2026");
  assert.deepEqual(win.latest_by_form, []);
});

test("0.1.4: newest-first items carry filed date, period, accession; up to 8 then 'and N more'", async (t) => {
  const rows = [];
  for (let i = 1; i <= 10; i++) {
    rows.push({ acc: `0001555004-26-0000${String(i).padStart(2, "0")}`, fd: `2026-${String(13 - i).padStart(2, "0")}-01`, form: "8-K", rd: `2026-${String(12 - i).padStart(2, "0")}-15` });
  }
  const recent = col(rows);
  const sub = submissionsFixture({ cik: 1555004, cikName: "Busy Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555004.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555004", "2026");
  assert.equal(out.filing_count, 10);
  assert.match(out.answer, /8-K filed 2026-12-01 \(period 2026-11-15, accession 0001555004-26-000001\)/);
  assert.match(out.answer, /… and 2 more\./);
  // description printed only when it differs from the form: fixture desc == form, so no '8-K — 8-K'
  assert.doesNotMatch(out.answer, /8-K — 8-K/);
});

test("0.1.4: review hardening — bare year numbers, N-months-ended, shorthand quarters, 3/4/5 lists, two-ISO fallback", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const P = (p) => parsePeriod(p, now);
  // A bare 4-digit number before a unit is a year, never a rolling length.
  assert.equal(P("2024 year").basis, "default_last_12_months");
  assert.equal(P("2025 quarter 2").basis, "default_last_12_months");
  assert.deepEqual([P("5 years").startDate, P("5 years").endDate, P("5 years").forms], ["2021-12-20", "2026-12-20", []]);
  // "N months ended <date>" is a reporting period; the digit is never Form 3.
  for (const [p, d] of [
    ["three months ended June 30, 2025", "2025-06-30"],
    ["3 months ended March 31, 2024", "2024-03-31"],
    ["six months ended June 30, 2025", "2025-06-30"],
    ["nine months ended September 30, 2025", "2025-09-30"],
    ["twelve months ended December 31, 2024", "2024-12-31"],
  ]) {
    const r = P(p);
    assert.equal(r.basis, "report_period_end", p);
    assert.equal(r.reportPeriodEnd, d, p);
    assert.deepEqual(r.forms, [], p);
  }
  // Shorthand quarters and two-digit fiscal years.
  for (const p of ["2025-Q2", "2025Q2", "2Q25", "2Q 2025", "Q2'25"]) {
    const r = P(p);
    assert.deepEqual([r.startDate, r.endDate], ["2025-04-01", "2025-06-30"], p);
  }
  assert.equal(P("FY24").fiscalYear, 2024);
  assert.equal(P("FY'24").fiscalYear, 2024);
  assert.equal(P("FY2024").fiscalYear, 2024);
  // 3/4/5 is an insider-form list; 3/2025 and 3/4/2025 are dates.
  assert.deepEqual(P("3/4/5 2025").forms, ["3", "4", "5"]);
  assert.deepEqual([P("3/4/5 2025").startDate, P("3/4/5 2025").endDate], ["2025-01-01", "2025-12-31"]);
  assert.deepEqual([P("3/2025").startDate, P("3/2025").endDate, P("3/2025").forms], ["2025-03-01", "2025-03-31", []]);
  assert.deepEqual([P("3/4/2025").startDate, P("3/4/2025").endDate, P("3/4/2025").forms], ["2025-03-04", "2025-03-04", []]);
  // Exactly two ISO dates with any separator form a disclosed range.
  for (const p of ["2025-01-01,2025-12-31", "[2025-01-01, 2025-12-31]", "start=2025-01-01 end=2025-12-31", "2025-01-01T00:00:00Z to 2025-12-31T23:59:59Z"]) {
    const r = P(p);
    assert.deepEqual([r.basis, r.startDate, r.endDate], ["calendar_filing_date", "2025-01-01", "2025-12-31"], p);
    assert.ok(r.notes.some((n) => /two ISO dates/.test(n)), p);
  }
  // One ISO date stays a single day; decorated years work inside ranges.
  assert.deepEqual([P("2025-03-04").startDate, P("2025-03-04").endDate], ["2025-03-04", "2025-03-04"]);
  assert.deepEqual([P("calendar year 2024 through calendar year 2025").startDate, P("calendar year 2024 through calendar year 2025").endDate], ["2024-01-01", "2025-12-31"]);
});

// --- 0.1.5: answer lead sentence, worded form breakdown, key reports ---

test("0.1.5: Caterpillar-shaped mixed-form window — lead, worded breakdown, key reports", async (t) => {
  const recent = col([
    { acc: "0001823001-24-000016", fd: "2024-09-04", form: "8-K", rd: "2024-08-29" },
    { acc: "0001823001-24-000015", fd: "2024-08-07", form: "10-Q", rd: "2024-06-30" },
    ...Array.from({ length: 16 }, (_, i) => ({ acc: `0001823001-24-4${String(i).padStart(3, "0")}`, fd: `2024-07-${String((i % 28) + 1).padStart(2, "0")}`, form: "4" })),
    ...Array.from({ length: 3 }, (_, i) => ({ acc: `0001823001-24-1${String(i).padStart(3, "0")}`, fd: `2024-07-${String((i % 28) + 1).padStart(2, "0")}`, form: "144" })),
    { acc: "0001823001-24-000001", fd: "2024-07-02", form: "8-K" },
  ]);
  const sub = submissionsFixture({ cik: 18230, cikName: "CATERPILLAR INC", tickers: ["CAT"], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0000018230.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0000018230", "Q3 2024");
  assert.equal(out.filing_count, 22);
  assert.equal(out.key_report_count, 3);
  assert.match(out.answer, /^CATERPILLAR INC \(CAT, CIK 0000018230\) has 22 SEC EDGAR filings, including 3 key reports \(1 10-Q, 2 8-K\) for the period 'Q3 2024' \(filing-date window 2024-07-01 to 2024-09-30\)\./);
  assert.match(out.answer, /By form: 16 Form 4, 3 Form 144, 2 Form 8-K and 1 Form 10-Q\./);
  assert.match(out.answer, /Key reports in the window: 10-Q filed 2024-08-07 \(period 2024-06-30\); 8-K filed 2024-09-04 \(period 2024-08-29\)\./);
  assert.deepEqual(out.key_reports, [
    { form: "10-Q", filing_date: "2024-08-07", report_date: "2024-06-30", accession: "0001823001-24-000015" },
    { form: "8-K", filing_date: "2024-09-04", report_date: "2024-08-29", accession: "0001823001-24-000016" },
  ]);
  assert.match(out.answer, /The newest is a Form /);
  // the whole point of the release: the 10-Q sits inside the node's reading window
  assert.ok(out.answer.indexOf("10-Q") >= 0 && out.answer.indexOf("10-Q") < 450, `10-Q position ${out.answer.indexOf("10-Q")}`);
});

test("0.1.5: form-filtered request — no key-reports sentence, key_reports empty", async (t) => {
  const recent = col([
    { acc: "0001555010-26-000003", fd: "2026-11-01", form: "10-Q", rd: "2026-09-30" },
    { acc: "0001555010-26-000002", fd: "2026-08-01", form: "10-Q", rd: "2026-06-30" },
    { acc: "0001555010-26-000001", fd: "2026-06-15", form: "8-K" },
  ]);
  const sub = submissionsFixture({ cik: 1555010, cikName: "Filter Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555010.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555010", "10-Q in 2026");
  assert.equal(out.filing_count, 2);
  assert.deepEqual(out.key_reports, []);
  assert.doesNotMatch(out.answer, /Key reports in the window/);
  assert.match(out.answer, /has 2 SEC EDGAR filings of form 10-Q for the period '10-Q in 2026'/);
});

test("0.1.5: latest mode lead names the newest filing", async (t) => {
  const recent = col([
    { acc: "0001555011-26-000002", fd: "2026-12-10", form: "8-K" },
    { acc: "0001555011-26-000001", fd: "2026-11-05", form: "10-K", rd: "2026-09-30" },
  ]);
  const sub = submissionsFixture({ cik: 1555011, cikName: "Latest Co", tickers: ["LAT"], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555011.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555011", "latest");
  assert.match(out.answer, /^The newest SEC EDGAR filing of Latest Co \(LAT, CIK 0001555011\) is a Form 8-K filed 2026-12-10 \(accession 0001555011-26-000002\)\./);
  assert.doesNotMatch(out.answer, /The newest is a Form/); // no redundant sentence in latest mode
});

test("0.1.5: zero filings lead sentence", async (t) => {
  const recent = col([{ acc: "0001555012-26-000001", fd: "2026-01-15", form: "8-K" }]);
  const sub = submissionsFixture({ cik: 1555012, cikName: "Sparse Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555012.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555012", "Q3 2024");
  assert.equal(out.filing_count, 0);
  assert.match(out.answer, /^Sparse Co \(CIK 0001555012\) has no SEC EDGAR filings for the period 'Q3 2024' \(filing-date window 2024-07-01 to 2024-09-30\)\. Verified against SEC EDGAR submissions/);
});

test("0.1.5: default window — disclosure prefix first, askedLabel 'the last 12 months'", async (t) => {
  const recent = col([
    { acc: "0001555013-26-000002", fd: "2026-06-01", form: "10-Q", rd: "2026-03-31" },
    { acc: "0001555013-26-000001", fd: "2026-03-01", form: "10-K", rd: "2025-12-31" },
  ]);
  const sub = submissionsFixture({ cik: 1555013, cikName: "Default Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555013.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555013", "flibbertigibbet");
  assert.equal(out.period_basis, "default_last_12_months");
  assert.match(out.answer, /^Period 'flibbertigibbet' was not recognized/);
  assert.match(out.answer, /has 2 SEC EDGAR filings for the last 12 months \(default window /);
});

test("0.1.5: limited view carries 'Showing N of M.'", async (t) => {
  const recent = col(Array.from({ length: 12 }, (_, i) => ({ acc: `0001555014-26-${String(i).padStart(4, "0")}`, fd: `2026-${String((i % 12) + 1).padStart(2, "0")}-10`, form: "8-K" })));
  const sub = submissionsFixture({ cik: 1555014, cikName: "Busy Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555014.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  const out = await lookupFilings("CIK 0001555014", "2026", { limit: 5 });
  assert.equal(out.filing_count, 12);
  assert.match(out.answer, / Showing 5 of 12\. /);
});

test("0.1.5: 81+ char period is cut to 80 in the lead", async (t) => {
  const recent = col([{ acc: "0001555015-26-000001", fd: "2026-06-01", form: "8-K" }]);
  const sub = submissionsFixture({ cik: 1555015, cikName: "Long Co", tickers: [], recent, files: [] });
  const restore = stubFetch({ "submissions/CIK0001555015.json": sub, "company_tickers.json": TICKER_FIXTURE });
  t.after(restore);
  // a long but parseable period phrase: month names repeated — use a long garbage-free form
  const longPeriod = "between January 1 2026 and June 30 2026 extra padding words make this string very long indeed yes";
  const out = await lookupFilings("CIK 0001555015", longPeriod);
  const m = out.answer.match(/has \d+ SEC EDGAR filings? for (.+?) \(/);
  assert.ok(m, out.answer.slice(0, 200));
  assert.ok(m[1].length <= 80, `askedLabel length ${m[1].length}`);
});
