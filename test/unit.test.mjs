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
  selectFilings,
  buildFilingViews,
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
  assert.deepEqual(parsePeriod("FY 2025", NOW), { startDate: "2025-01-01", endDate: "2025-12-31", forms: [] });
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

  const form4 = parsePeriod("Form 4 during last 30 days", NOW);
  assert.deepEqual(form4.forms, ["Form 4"]);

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
