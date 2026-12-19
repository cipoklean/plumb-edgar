// server.mjs — Plumbline Edgar HTTP surface.
// GET and POST on /v1/filings and /edgar/v1/filings, plus /health and
// /edgar/health. Unsupported methods are 405. Handled failures keep the
// declared envelope: HTTP 200 + signal_status:"error". Logs carry a random
// request id, path, version, time, result class, latency and parameter
// presence booleans ONLY — never raw query text or error strings.

import http from "node:http";
import { randomUUID } from "node:crypto";
import { lookupFilings, DEADLINE_MS } from "./edgar.mjs";
import { journalWrite } from "./journal.mjs";

const PORT = Number(process.env.PORT || 8715);
const HOST = process.env.HOST || "127.0.0.1";
const STARTED_AT = new Date().toISOString();
const VERSION = "0.1.3";

const stats = {
  requests: 0,
  ok: 0,
  errors: 0,
  by_path: {},
  recent_errors: [],
};

function errorCodeFor(e) {
  const code = e?.http;
  if (code === 400 || code === 404) return code === 400 ? "E_BAD_INPUT" : "E_NOT_FOUND";
  if (code === 502 || code === 503) return "E_UPSTREAM";
  return "E_INTERNAL";
}

// X-Miner-Status vocabulary: ok | verified_zero | unresolved | unavailable.
function minerStatusFor(out, e) {
  if (e) {
    if (e.status === "unresolved") return "unresolved";
    if ((e?.http ?? 500) >= 500) return "unavailable";
    return "unresolved";
  }
  return out?.status === "verified_zero" ? "verified_zero" : "ok";
}

function recordStat(pathname, ok, ms, errorCode, presence) {
  if (pathname === "/health" || pathname === "/edgar/health") return;
  stats.requests++;
  if (ok) stats.ok++;
  else stats.errors++;
  const bucket = (stats.by_path[pathname] ||= { ok: 0, error: 0 });
  if (ok) bucket.ok++;
  else bucket.error++;
  // M-02: no raw query strings, params or error text in logs — only the
  // request id, route, version, result class, latency and presence flags.
  console.log(
    JSON.stringify({
      id: randomUUID(),
      ts: new Date().toISOString(),
      path: pathname,
      version: VERSION,
      result: ok ? "ok" : "error",
      ms,
      has_entity: Boolean(presence?.entity),
      has_period: Boolean(presence?.period),
      has_limit: Boolean(presence?.limit),
      ...(errorCode ? { error_code: errorCode } : {}),
    })
  );
  if (!ok) {
    stats.recent_errors.push({ ts: new Date().toISOString(), path: pathname, ms, error_code: errorCode });
    if (stats.recent_errors.length > 20) stats.recent_errors.shift();
  }
}

// readBody is bounded by the SAME request-wide deadline as the upstream
// lookups: the clock starts at server entry, not after the body arrives.
const MAX_BODY_BYTES = 64 * 1024;

async function readBody(req, deadlineAt) {
  // The deadline is ABSOLUTE: it fires even when the client goes silent and
  // no further chunks ever arrive to re-check the clock.
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("request deadline exceeded while reading body"), { http: 504, status: "unavailable" }));
    }, Math.max(1, deadlineAt - Date.now()));
  });
  const consume = (async () => {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      chunks.push(c);
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        throw Object.assign(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`), { http: 400, status: "unresolved" });
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
  consume.catch(() => {}); // abandoning the loser of the race is not an unhandled rejection
  let rawText;
  try {
    rawText = await Promise.race([consume, expiry]);
  } finally {
    clearTimeout(timer);
  }
  const text = rawText.trim();
  if (!text) {
    throw Object.assign(new Error("empty POST body: send a JSON object with entity and period"), {
      http: 400,
      status: "unresolved",
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A non-empty body that is not valid JSON is a client error — never
    // silently fall back to the URL query parameters.
    throw Object.assign(new Error("invalid JSON request body"), { http: 400, status: "unresolved" });
  }
  // Only a plain JSON object is a valid request envelope: arrays, nulls and
  // scalars can never fall through to query data.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("POST body must be a plain JSON object"), { http: 400, status: "unresolved" });
  }
  return parsed;
}

const bad = (msg) => Object.assign(new Error(msg), { http: 400, status: "unresolved" });

/**
 * Merge one logical parameter across the JSON body and EVERY URL query
 * occurrence: repeated keys with conflicting values are a client error,
 * never a silent first-wins pick.
 */
function pickParam(key, body, searchParams) {
  const values = [];
  const b = body?.[key];
  if (body && key in body && b === null) throw bad(`invalid null ${key} in request body`);
  if (b != null) values.push(b);
  for (const v of searchParams.getAll(key)) values.push(v);
  const distinct = [...new Set(values.map((v) => String(v).trim()))];
  if (distinct.length > 1) throw bad(`conflicting ${key} values in request`);
  return values.length ? values[0] : null;
}

async function filingsHandler(params, deadlineAt) {
  const { entity, period, limit } = params;
  // Wrong-typed JSON values are client errors, never silently coerced.
  if (entity != null && typeof entity !== "string") throw bad("entity must be a string");
  if (period != null && typeof period !== "string") throw bad("period must be a string");
  if (entity == null || entity === "") {
    throw bad("missing required parameter: entity");
  }
  let lim = 50;
  if (limit != null) {
    const validShape =
      (typeof limit === "number" && Number.isInteger(limit)) ||
      (typeof limit === "string" && /^\d+$/.test(limit.trim()));
    if (!validShape) {
      throw bad("limit must be an integer between 1 and 200");
    }
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw bad("limit must be an integer between 1 and 200");
    }
    lim = n;
  }
  return lookupFilings(entity, period, { limit: lim, deadlineAt });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now(); // request-wide clock starts at server entry
  const deadlineAt = started + DEADLINE_MS;
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;
  const isFilings = pathname === "/v1/filings" || pathname === "/edgar/v1/filings";
  const isHealth = pathname === "/health" || pathname === "/edgar/health";

  if (!isFilings && !isHealth) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `unknown path ${pathname}`, paths: ["/v1/filings", "/edgar/v1/filings", "/health", "/edgar/health"] }));
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json", allow: "GET, POST" });
    res.end(JSON.stringify({ error: `method ${req.method} not supported on ${pathname}`, allow: ["GET", "POST"] }));
    return;
  }
  if (isHealth) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "plumb-edgar",
        version: VERSION,
        started_at: STARTED_AT,
        as_of: new Date().toISOString(),
        stats,
      })
    );
    return;
  }

  let presence = {};
  let rawForJournal = {
    entity: url.searchParams.get("entity"),
    period: url.searchParams.get("period"),
    limit: url.searchParams.get("limit"),
  };
  try {
    const body = req.method === "POST" ? await readBody(req, deadlineAt) : null;
    if (body) {
      for (const k of ["entity", "period", "limit"]) {
        if (body[k] != null && typeof body[k] === "string") rawForJournal[k] = body[k];
      }
    }
    const params = {
      entity: pickParam("entity", body, url.searchParams),
      period: pickParam("period", body, url.searchParams),
      limit: pickParam("limit", body, url.searchParams),
    };
    presence = { entity: params.entity != null, period: params.period != null, limit: params.limit != null };
    const out = await filingsHandler(params, deadlineAt);
    const ms = Date.now() - started;
    out.signal_status = "ok";
    out.served_by = "plumb-edgar";
    out.latency_ms = ms;
    recordStat(pathname, true, ms, null, presence);
    journalWrite({
      ts: new Date().toISOString(),
      id: randomUUID(),
      path: pathname,
      method: req.method,
      entity: params.entity ?? null,
      period: params.period ?? null,
      limit: params.limit ?? null,
      result: "ok",
      ms,
      filing_count: out.filing_count ?? null,
      cik: out.cik ?? null,
      entity_match: out.entity_match ?? null,
      period_basis: out.period_basis ?? null,
      period_start: out.period_start ?? null,
      period_end: out.period_end ?? null,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "x-miner-status": minerStatusFor(out, null),
    });
    res.end(JSON.stringify(out));
  } catch (e) {
    const ms = Date.now() - started;
    recordStat(pathname, false, ms, errorCodeFor(e), presence);
    journalWrite({
      ts: new Date().toISOString(),
      id: randomUUID(),
      path: pathname,
      method: req.method,
      entity: rawForJournal.entity,
      period: rawForJournal.period,
      limit: rawForJournal.limit,
      result: "error",
      error: String(e?.message || e).slice(0, 300),
      ms,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "x-miner-status": minerStatusFor(null, e),
    });
    res.end(
      JSON.stringify({
        signal_status: "error",
        status: e.status || "error",
        error: e.message,
        path: pathname,
      })
    );
  }
});

server.listen(PORT, HOST, () => {
  console.log(`plumb-edgar v${VERSION} listening on http://${HOST}:${PORT} — paths: /v1/filings, /edgar/v1/filings, /health, /edgar/health`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
