// server.mjs — Plumbline Edgar HTTP surface.
// GET and POST on /v1/filings and /edgar/v1/filings, plus /health and
// /edgar/health. Same privacy contract as plumb v0.3.1: /health* never
// touches stats, and recent_errors stores only enumerated error_code values —
// never raw queries or free-text error strings on the public surface.

import http from "node:http";
import { lookupFilings } from "./edgar.mjs";

const PORT = Number(process.env.PORT || 8715);
const HOST = process.env.HOST || "127.0.0.1";
const STARTED_AT = new Date().toISOString();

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

function recordStat(pathname, ok, queryStr, ms, errorCode) {
  if (pathname === "/health" || pathname === "/edgar/health") return;
  stats.requests++;
  if (ok) stats.ok++;
  else stats.errors++;
  const bucket = (stats.by_path[pathname] ||= { ok: 0, error: 0 });
  if (ok) bucket.ok++;
  else bucket.error++;
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      path: pathname,
      query: queryStr,
      status: ok ? "ok" : "error",
      ms,
      ...(errorCode ? { error_code: errorCode } : {}),
    })
  );
  if (!ok) {
    stats.recent_errors.push({ ts: new Date().toISOString(), path: pathname, ms, error_code: errorCode });
    if (stats.recent_errors.length > 20) stats.recent_errors.shift();
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A non-empty body that is not valid JSON is a client error — never
    // silently fall back to the URL query parameters.
    throw Object.assign(new Error("invalid JSON request body"), { http: 400, status: "unresolved" });
  }
  return parsed && typeof parsed === "object" ? parsed : {};
}

const routes = {
  "/v1/filings": async (params) => {
    const entity = params.entity;
    const period = params.period;
    if (!entity || !period) {
      throw Object.assign(new Error("missing required parameters: entity and period"), {
        http: 400,
        status: "unresolved",
      });
    }
    const limit = params.limit != null ? Number(params.limit) : 50;
    return lookupFilings(entity, period, { limit });
  },
  "/edgar/v1/filings": async (params) => routes["/v1/filings"](params),
  "/health": async () => ({
    ok: true,
    service: "plumb-edgar",
    version: "0.1.1",
    started_at: STARTED_AT,
    as_of: new Date().toISOString(),
    stats,
  }),
  "/edgar/health": async () => routes["/health"](),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const handler = routes[url.pathname];
  const started = Date.now();
  if (!handler) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `unknown path ${url.pathname}`, paths: Object.keys(routes) }));
    return;
  }
  try {
    const body = req.method === "POST" ? await readBody(req) : {};
    // entity/period supplied by BOTH URL query and JSON body must agree —
    // a conflict is a client error, never a silent precedence pick.
    const pick = (key) => {
      const b = body[key];
      const q = url.searchParams.get(key);
      if (b != null && q != null && String(b).trim() !== String(q).trim()) {
        throw Object.assign(new Error(`conflicting ${key} between URL query and JSON body`), {
          http: 400,
          status: "unresolved",
        });
      }
      return b ?? q;
    };
    const params = {
      entity: pick("entity"),
      period: pick("period"),
      limit: body.limit ?? url.searchParams.get("limit"),
    };
    const out = await handler(params);
    const ms = Date.now() - started;
    out.signal_status = "ok";
    out.served_by = "plumb-edgar";
    out.latency_ms = ms;
    recordStat(url.pathname, true, url.search, ms, null);
    res.writeHead(200, {
      "content-type": "application/json",
      "x-miner-status": minerStatusFor(out, null),
    });
    res.end(JSON.stringify(out));
  } catch (e) {
    const ms = Date.now() - started;
    recordStat(url.pathname, false, url.search, ms, errorCodeFor(e));
    res.writeHead(200, {
      "content-type": "application/json",
      "x-miner-status": minerStatusFor(null, e),
    });
    res.end(
      JSON.stringify({
        signal_status: "error",
        status: e.status || "error",
        error: e.message,
        path: url.pathname,
      })
    );
  }
});

server.listen(PORT, HOST, () => {
  console.log(`plumb-edgar v0.1.1 listening on http://${HOST}:${PORT} — paths: ${Object.keys(routes).join(", ")}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
