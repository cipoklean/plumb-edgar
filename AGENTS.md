# plumb-edgar

## Verification

```sh
node --test test/*.test.mjs
```

## Flow and constraints

src/server.mjs -> src/edgar.mjs -> SEC submissions and overlapping archives; fail closed on incomplete evidence, never guess fiscal period. Verify signal_status in addition to HTTP. Isolate test servers. See docs/ARCHITECTURE.md.
