# Request path

```
HTTP GET/POST -> src/server.mjs (405 before health, strict body/params, 64 KiB body cap, absolute deadline)
  -> src/edgar.mjs lookupFilings(entity, period)
  -> parsePeriod: tolerant whole-string grammar — natural dates, ranges, halves,
     ordinal quarters, since/before windows, recency words, reporting-period
     phrases (basis report_period_end), fiscal years (basis fiscal_year_*),
     dotted/slash range separators, form lists, TTM words, as-of/week-of
     windows, form-class words, decorated years, quarter spans, bare rolling
     windows;
     unrecognized text degrades to the disclosed default_last_12_months window
  -> resolveEntity: tiered CIK -> alias -> ticker -> exact name -> SEC entity
     search -> normalized -> prefix -> words, then full-text mention mode
     (efts search-index) with entity_match disclosure; a registrant name that
     is merely a prefix of a longer query never resolves
  -> SEC submissions JSON (validateSubmissions before caching)
  -> EVERY overlapping archive file in filings.files[] (validated pre-cache,
     declared count equality enforced)
  -> conflict detection across all rows -> signal_status envelope
```

Failure modes and where tests live:

- incomplete/inconsistent SEC payloads -> 502 `status:"unavailable"`, never verified_zero; validateSubmissions tests
- malformed archive is never cached — an upstream fix is picked up on the next lookup; archive malformed-then-fixed test
- conflicting duplicate accessions across recent+archive -> 502; conflict tests
- missing entity -> 400 `status:"unresolved"`; server tests. Unrecognized period text is never an error: it answers over the disclosed default window with confidence 0.5
- rolling+absolute window combinations degrade to the disclosed default window; parsePeriod tests
- fiscal years resolve from SEC XBRL dei evidence (fy/fp) with issuer-profile fallback; fiscal tests
- HTTP 200 carries the handled-error envelope; transport errors (404/405) use real status codes. Verify signal_status in addition to HTTP. All in test/unit.test.mjs (node --test).
