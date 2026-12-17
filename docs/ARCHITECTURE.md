# Request path

```
HTTP GET/POST -> src/server.mjs (405 before health, strict body/params, 64 KiB body cap, absolute deadline)
  -> src/edgar.mjs lookupFilings(entity, period)
  -> parsePeriod: anchored whole-string grammar, terminal punctuation stripped,
     rolling windows protected, FY/before explicitly refused
  -> resolveEntity: exact ticker/name/CIK match against SEC company_tickers.json
  -> SEC submissions JSON (validateSubmissions before caching)
  -> EVERY overlapping archive file in filings.files[] (validated pre-cache,
     declared count equality enforced)
  -> conflict detection across all rows -> signal_status envelope
```

Failure modes and where tests live:

- incomplete/inconsistent SEC payloads -> 502 `status:"unavailable"`, never verified_zero; validateSubmissions tests
- malformed archive is never cached — an upstream fix is picked up on the next lookup; archive malformed-then-fixed test
- conflicting duplicate accessions across recent+archive -> 502; conflict tests
- unresolvable issuer or period grammar -> 400 `status:"unresolved"`; parsePeriod/resolveEntity tests
- rolling+absolute window combinations -> conflicting windows error; parsePeriod tests
- HTTP 200 carries the handled-error envelope; transport errors (404/405) use real status codes. Verify signal_status in addition to HTTP. All in test/unit.test.mjs (node --test).
