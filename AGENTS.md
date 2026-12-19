# plumb-edgar

## Verification

```sh
node --test test/*.test.mjs
```

## Flow and constraints

src/server.mjs -> src/edgar.mjs -> SEC submissions and overlapping archives; fail closed on incomplete upstream evidence; fiscal periods are answered only from issuer XBRL/profile evidence with disclosure, and unrecognized periods degrade to a disclosed 12-month default rather than an error. Verify signal_status in addition to HTTP. Isolate test servers. See docs/ARCHITECTURE.md.
