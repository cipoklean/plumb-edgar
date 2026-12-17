// edgar.mjs — SEC EDGAR regulatory filing monitor (REGULATORY_FILING_MONITOR_GENERAL).
//
// Zero dependencies, Node >=20 ESM. Every answer is read live from SEC's public
// data.sec.gov / www.sec.gov endpoints behind a declared User-Agent, a shared
// 5 req/s rate limiter (below SEC's 10 req/s fair-access limit), in-flight
// request coalescing, a bounded TTL cache, and exponential-backoff retry on
// 429/503. Unknown or ambiguous entities fail honestly — never a fake zero.

import { createHash } from "node:crypto";

export const SEC_UA =
  process.env.SEC_USER_AGENT || "PlumblineEdgar/0.1.1 (aghaziedavid@gmail.com)";

const COMPANY_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const SUBMISSIONS_URL = (cik10) => `https://data.sec.gov/submissions/CIK${cik10}.json`;
const ARCHIVE_URL = (name) => `https://data.sec.gov/submissions/${name}`;
const ARCHIVE_DOC_URL = (cik10, accession, primaryDocument) => {
  const acc = String(accession).replace(/-/g, "");
  const doc = primaryDocument && String(primaryDocument).trim() ? String(primaryDocument).trim() : `${acc}-index.htm`;
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik10)}/${acc}/${doc}`;
};

// ---------------------------------------------------------------------------
// Errors — plumb convention: e.http drives the HTTP layer, e.status is the
// Telegraph-facing status string ("unresolved" | "unavailable" | "error").
// ---------------------------------------------------------------------------

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { http: status, status: extra.status || "error", ...extra });
}

// One deadline covers the entire lookupFilings call — entity resolution,
// submissions fetch, and every overlapping archive file — so retries and
// archive traversal can never stretch a request toward the 90s range.
export const DEADLINE_MS = 25_000;

function deadlineError() {
  return httpError(504, `SEC EDGAR request deadline exceeded (${DEADLINE_MS}ms)`, { status: "unavailable" });
}

// ---------------------------------------------------------------------------
// Shared rate limiter + coalescing + bounded TTL cache + retry.
// ---------------------------------------------------------------------------

const MIN_INTERVAL_MS = 200; // 5 requests/second ceiling (SEC allows 10)
const CACHE_MAX = 250;
const TICKERS_TTL_MS = 6 * 60 * 60 * 1000; // company_tickers.json: 6h
const SUBMISSIONS_TTL_MS = 15 * 60 * 1000; // submissions + archive files: 15m

const cache = new Map(); // url -> { ts, ttlMs, data }  (insertion-ordered LRU)
const inflight = new Map(); // url -> Promise<data>
let nextSlot = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function throttle(deadlineAt) {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  const wait = slot - now;
  // A wait that cannot possibly fit inside the caller's budget is refused
  // up front — never queue behind the rate limiter past the deadline.
  if (deadlineAt && wait >= deadlineAt - now) throw deadlineError();
  nextSlot = slot + MIN_INTERVAL_MS;
  if (wait > 0) await sleep(wait);
}

function cacheGet(url) {
  const hit = cache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.ts >= hit.ttlMs) {
    cache.delete(url);
    return null;
  }
  // LRU refresh
  cache.delete(url);
  cache.set(url, hit);
  return { data: hit.data, cacheAgeSec: Math.max(0, Math.round((Date.now() - hit.ts) / 1000)) };
}

function cacheSet(url, data, ttlMs) {
  cache.delete(url);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, { ts: Date.now(), ttlMs, data });
}

// Every waiter on a shared in-flight fetch is bounded by its OWN deadline:
// the race timer is cleared in finally whether the fetch resolves, rejects,
// or the waiter's budget expires first — one slow upstream read can never
// consume the whole request budget past the declared deadline.
async function raceDeadline(p, deadlineAt) {
  if (!deadlineAt) return p;
  const rem = deadlineAt - Date.now();
  if (rem <= 0) throw deadlineError();
  let t;
  try {
    return await Promise.race([
      p,
      new Promise((_, rej) => {
        t = setTimeout(() => rej(deadlineError()), rem);
      }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

async function fetchOnce(url, deadlineAt) {
  if (deadlineAt && Date.now() >= deadlineAt) throw deadlineError();
  await throttle(deadlineAt);
  const remaining = deadlineAt ? deadlineAt - Date.now() : DEADLINE_MS;
  if (remaining <= 0) throw deadlineError();
  const ctrl = new AbortController();
  // No artificial floor: the abort covers the response-body JSON read too
  // and is cleared only in finally, after parsing finishes.
  const t = setTimeout(() => ctrl.abort(), Math.min(25000, remaining));
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: "application/json", "user-agent": SEC_UA },
    });
    if (res.status === 429 || res.status === 503) {
      const err = new Error(`HTTP ${res.status} from ${url}`);
      err.retryable = true;
      err.retryAfterMs = Number(res.headers.get("retry-after")) * 1000 || null;
      throw err;
    }
    if (!res.ok) {
      throw httpError(res.status >= 500 ? 502 : res.status, `HTTP ${res.status} from ${url}`, {
        status: "unavailable",
      });
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, ttlMs, deadlineAt, validate = () => {}) {
  const hit = cacheGet(url);
  if (hit) {
    validate(hit.data); // every caller revalidates cached/shared data
    return hit;
  }
  if (deadlineAt && Date.now() >= deadlineAt) throw deadlineError();

  let p = inflight.get(url);
  if (!p) {
    p = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (deadlineAt && Date.now() >= deadlineAt) throw deadlineError();
        try {
          const data = await fetchOnce(url, deadlineAt);
          validate(data); // validated BEFORE caching — malformed payloads never enter the cache
          cacheSet(url, data, ttlMs);
          return data;
        } catch (e) {
          lastErr = e;
          if (e?.http === 504) throw e; // deadline expiry is final, never retried
          const retryable = e.retryable || e.name === "AbortError" || e.name === "TypeError" || e.code === "ECONNRESET";
          if (!retryable || attempt === 2) break;
          const backoff = e.retryAfterMs && e.retryAfterMs > 0 ? e.retryAfterMs : 500 * 2 ** attempt;
          // A backoff wait that cannot fit inside the remaining budget is
          // refused — never sleep the caller past their deadline.
          if (deadlineAt && backoff >= deadlineAt - Date.now()) throw deadlineError();
          await sleep(Math.min(backoff, 10000));
        }
      }
      throw lastErr;
    })().finally(() => inflight.delete(url));
    inflight.set(url, p);
  }
  const data = await raceDeadline(p, deadlineAt);
  validate(data); // revalidated by each waiter on shared data
  if (deadlineAt && Date.now() > deadlineAt) throw deadlineError();
  return { data, cacheAgeSec: 0 };
}

// ---------------------------------------------------------------------------
// Canonical entity -> CIK resolution.
// ---------------------------------------------------------------------------

// Curated aliases for common/former names and multi-ticker issuers.
// Keys are normKey() output: lowercase, all non-alphanumerics removed.
const CIK_ALIASES = {
  // Alphabet / Google
  alphabet: "0001652044", google: "0001652044", goog: "0001652044", googl: "0001652044",
  // Meta / Facebook
  meta: "0001326801", facebook: "0001326801",
  // Berkshire Hathaway (multi-class)
  berkshirehathaway: "0001067983", berkshire: "0001067983", brka: "0001067983", brkb: "0001067983",
  // TSMC
  tsmc: "0001046179", taiwansemiconductor: "0001046179", taiwansemiconductormanufacturing: "0001046179", tsm: "0001046179",
  // JPMorgan
  jpmorgan: "0000019617", jpmorganchase: "0000019617", jpm: "0000019617",
  // Mega-caps
  apple: "0000320193", aapl: "0000320193",
  microsoft: "0000789019", msft: "0000789019",
  nvidia: "0001045810", nvda: "0001045810",
  tesla: "0001318605", tsla: "0001318605",
  amazon: "0001018724", amzn: "0001018724",
  coinbase: "0001679788", coin: "0001679788",
  asml: "0000937966",
};

const FORM_AT_END_RE =
  /\s+(10-K\/A|10-Q\/A|8-K\/A|20-F\/A|DEF 14A|SC 13D|SC 13G|13F-HR|Form 4|S-1|S-3|10-K|10-Q|8-K|20-F|6-K)\s*$/i;

const normKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const normTitle = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Corporate-suffix variants tried when matching company_tickers titles.
const CORP_SUFFIX_RE = /\s+(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|sa|ag|nv|se|holdings?|group|the|class\s+[a-z]|adr|ads)$/i;

function titleVariants(entity) {
  const base = normTitle(entity);
  const out = new Set([base]);
  let cur = base;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(CORP_SUFFIX_RE, "").trim();
    if (!next || next === cur) break;
    out.add(next);
    cur = next;
  }
  return [...out].filter(Boolean);
}

// fetchJson already coalesces concurrent calls and honors the 6h TTL, so no
// extra memoization is needed here (a promise cache would pin stale data).
async function getCompanyTickers(deadlineAt) {
  const { data } = await fetchJson(COMPANY_TICKERS_URL, TICKERS_TTL_MS, deadlineAt);
  return Object.values(data || {});
}

/**
 * Resolve a free-text entity ("Apple Inc.", "AAPL", "TSMC", "CIK 0000320193",
 * or "Apple 10-Q" with a trailing form mention) to an SEC registrant.
 * Returns { cik10, name, tickers, forms } — forms are any trailing form
 * mentions stripped from the entity string. Throws http 400 status
 * "unresolved" when the entity cannot be uniquely resolved.
 */
export async function resolveEntity(entityRaw, { deadlineAt } = {}) {
  let entity = String(entityRaw ?? "").trim();
  if (!entity) throw httpError(400, "missing entity", { status: "unresolved" });

  // Strip trailing form mentions ("Apple 10-Q" -> "Apple" + ["10-Q"]).
  const forms = [];
  for (;;) {
    const m = entity.match(FORM_AT_END_RE);
    if (!m) break;
    forms.push(canonicalForm(m[1]));
    entity = entity.slice(0, m.index).trim();
  }
  if (!entity) throw httpError(400, `entity '${entityRaw}' is only a form mention`, { status: "unresolved" });

  // Direct CIK: "CIK 0000320193", "cik:320193", or a bare 10-digit string.
  const cikDirect = entity.match(/^cik[:\s#-]*0*(\d{1,10})$/i) || (/^\d{10}$/.test(entity) ? [null, entity] : null);
  if (cikDirect) {
    const cik10 = String(cikDirect[1]).padStart(10, "0");
    const sub = await fetchSubmissions(cik10, deadlineAt);
    return { cik10, name: sub.name || `CIK ${cik10}`, tickers: sub.tickers || [], forms };
  }

  // Canonical alias table (covers former names & multi-ticker issuers).
  const aliasHit = CIK_ALIASES[normKey(entity)];
  if (aliasHit) {
    const sub = await fetchSubmissions(aliasHit, deadlineAt);
    return { cik10: aliasHit, name: sub.name || `CIK ${aliasHit}`, tickers: sub.tickers || [], forms };
  }

  // company_tickers.json matching in two tiers: exact normalized-title or
  // ticker hits outrank prefix matches, so "Apple Inc." resolves to AAPL and
  // never gets diluted by "Apple Hospitality REIT, Inc.".
  const rows = await getCompanyTickers(deadlineAt);
  const upper = entity.toUpperCase();
  const variants = titleVariants(entity);
  const exact = new Map();
  const fuzzy = new Map();
  for (const row of rows) {
    const title = normTitle(row?.title);
    const cik10 = String(row?.cik_str ?? "").padStart(10, "0");
    if (!cik10 || cik10 === "0000000000") continue;
    const rec = { cik_str: row.cik_str, ticker: row.ticker, title: row.title };
    const tickerHit = String(row?.ticker || "").toUpperCase() === upper;
    const exactTitle = variants.includes(title);
    if (tickerHit || exactTitle) {
      if (!exact.has(cik10)) exact.set(cik10, rec);
      continue;
    }
    const fuzzyHit = variants.some(
      (v) => v.length >= 4 && (title.startsWith(v + " ") || (title.length >= 4 && v.startsWith(title + " ")))
    );
    if (fuzzyHit && !fuzzy.has(cik10)) fuzzy.set(cik10, rec);
  }

  // H-01: only exact CIK / verified ticker / documented alias / unique exact
  // normalized legal name may resolve. Prefix-family hits ("Apple Hospitality"
  // for "Apple") are reported strictly as suggestions — they NEVER resolve,
  // so a fictitious or ambiguous name can never pull the wrong legal entity.
  let candidates = [...exact.values()];
  // Ticker-exact hits outrank title hits within the exact tier.
  const tickerExact = candidates.filter((c) => String(c.ticker || "").toUpperCase() === upper);
  if (tickerExact.length) candidates = tickerExact;

  if (candidates.length === 1) {
    const cik10 = String(candidates[0].cik_str).padStart(10, "0");
    const sub = await fetchSubmissions(cik10, deadlineAt);
    return { cik10, name: sub.name || candidates[0].title || `CIK ${cik10}`, tickers: sub.tickers || [], forms };
  }
  if (candidates.length > 1) {
    const list = candidates
      .slice(0, 8)
      .map((c) => `${c.title} (${c.ticker}, CIK ${String(c.cik_str).padStart(10, "0")})`)
      .join("; ");
    throw httpError(
      400,
      `entity '${entityRaw}' is ambiguous across ${candidates.length} SEC registrants: ${list}. Specify a ticker or exact company name.`,
      { status: "unresolved" }
    );
  }
  const hints = [...fuzzy.values()]
    .slice(0, 5)
    .map((c) => `${c.title} (${c.ticker})`)
    .join("; ");
  throw httpError(
    400,
    `unknown entity '${entityRaw}': no SEC registrant matched exactly (not a public SEC filer, or name not recognized)` +
      (hints ? `; similar registered issuers (suggestions only, NOT matched): ${hints}` : ""),
    { status: "unresolved" }
  );
}

async function fetchSubmissions(cik10, deadlineAt) {
  const { data, cacheAgeSec } = await fetchJson(
    SUBMISSIONS_URL(cik10),
    SUBMISSIONS_TTL_MS,
    deadlineAt,
    (d) => validateSubmissions(d, cik10)
  );
  return {
    raw: data,
    name: data?.name || null,
    tickers: Array.isArray(data?.tickers) ? data.tickers : [],
    filings: data?.filings || null,
    cacheAgeSec,
  };
}

// ---------------------------------------------------------------------------
// parsePeriod — natural-language window + form filter -> [startDate, endDate].
// ---------------------------------------------------------------------------

// Form tokens, longest/most-specific first so "10-K/A" wins over "10-K" and
// "144" wins over "4". Explicit "Form <X>" mentions are extracted separately
// (FORM_WORD_RE) before this pass runs on the remainder.
export const FORM_TOKENS = [
  "DEF 14A/A", "PRE 14A/A", "SC 13D/A", "SC 13G/A", "13F-HR/A", "Form 4/A", "Form 4",
  "DEF 14A", "PRE 14A", "SC 13D", "SC 13G", "13F-HR",
  "10-K/A", "10-Q/A", "8-K/A", "20-F/A", "6-K/A",
  "S-1/A", "S-3/A", "S-4/A", "F-1/A", "11-K/A",
  "424B2/A", "144/A", "SD/A", "ARS/A", "4/A", "3/A", "5/A",
  "10-K", "10-Q", "8-K", "20-F", "6-K",
  "S-1", "S-3", "S-4", "F-1", "11-K", "SD", "ARS", "424B2",
  "144", "4", "3", "5", "D",
];
const FORM_RE = new RegExp(`\\b(${FORM_TOKENS.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "gi");

// Explicit "Form <X>" mentions are authoritative: the caller named a form, so
// <X> is ALWAYS captured (uppercased) — never silently dropped to broaden the
// result. The optional trailing word covers SEC's two-word forms
// ("Form DEF 14A", "Form SC 13D", "Form PRE 14A").
const FORM_WORD_RE = /\bform\s+([A-Za-z0-9][A-Za-z0-9./-]{0,12}(?:\s+(?:14A|13D|13G))?)/gi;

const MONTH_INDEX = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3,
  april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sept: 9, sep: 9, october: 10, oct: 10,
  november: 11, nov: 11, december: 12, dec: 12,
};
const MONTH_RE = Object.keys(MONTH_INDEX).join("|");

// SEC "form" field aliases: a "Form 4"/"Form 4/A" filter matches filing forms
// "4"/"4/A" (and vice versa through formMatches' base//A rule).
const FORM_ALIASES = { "FORM 4": "4", "FORM 4/A": "4/A" };

export function canonicalForm(raw) {
  const f = String(raw || "").trim().replace(/\s+/g, " ");
  const up = f.toUpperCase();
  if (FORM_ALIASES[up]) return FORM_ALIASES[up] === "4" ? "Form 4" : up;
  return up;
}

// The exhaustive set of forms this service can filter on. Any extracted form
// outside this set refuses the whole period — an unknown form token must never
// silently broaden or mis-filter a verified count.
export const KNOWN_FORMS = new Set(FORM_TOKENS.map((t) => canonicalForm(t)));

/**
 * Form-match rule: a base-form filter ("10-K") matches the base form and its
 * amendment ("10-K/A"); an explicit amendment filter ("10-K/A") matches only
 * that amendment. "Form 4" matches SEC's "4"/"4/A" filing forms.
 */
export function formMatches(filingForm, filterForm) {
  const g = String(filingForm || "").trim().toUpperCase();
  let f = String(filterForm || "").trim().toUpperCase();
  if (FORM_ALIASES[f]) f = FORM_ALIASES[f];
  if (!g || !f) return false;
  if (f.endsWith("/A")) return g === f;
  return g === f || g === `${f}/A`;
}

const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const MONTH_YEAR_RE = /\b(\d{4})-(\d{2})\b/;

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
}

function toISO(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function parseISODate(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return toISO(Number(m[1]), Number(m[2]), Number(m[3]));
}

function addDaysISO(iso, delta) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return toISO(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function subMonthsISO(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const total = y * 12 + (m - 1) - n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const nd = Math.min(d, daysInMonth(ny, nm));
  return toISO(ny, nm, nd);
}

function subYearsISO(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const ny = y - n;
  const nd = Math.min(d, daysInMonth(ny, m));
  return toISO(ny, m, nd);
}

function badPeriod(raw, why) {
  return httpError(400, `cannot parse period '${raw}': ${why}`, { status: "unresolved" });
}

/**
 * Parse a period string into { startDate, endDate, forms } — B-03 grammar.
 *
 * Strict whole-input contract: after masking rolling windows and extracting
 * form filters, the ENTIRE remainder must match one anchored date grammar.
 * Any leftover qualifier ("before X", repeated dates, quarter+FY mixes,
 * unrecognized words) refuses with http 400 "unresolved" — an incorrect
 * count must never look more trustworthy than a refusal.
 *
 * Order of operations:
 *   1. terminal sentence punctuation ("... in 2025.") is stripped FIRST so a
 *      trailing full stop can never change the count;
 *   2. rolling windows ("last 4 days") and ytd are masked BEFORE form tokens,
 *      so the digit in "last 4 days" can never be read as Form 4;
 *   3. explicit "Form <X>" mentions then bare form tokens are extracted, and
 *      every extracted form must be a known supported form (incl. 144) —
 *      unknown forms refuse instead of silently broadening the result;
 *   4. filler words are peeled, then one anchored grammar must consume the
 *      whole remaining string.
 */
export function parsePeriod(periodRaw, nowDate = new Date()) {
  const raw = String(periodRaw ?? "").trim();
  if (!raw) throw badPeriod(periodRaw, "empty period");

  // 1) Terminal punctuation is sentence decoration, never grammar.
  let s = raw.replace(/[.,;!?]+\s*$/, "").replace(/\s+/g, " ").trim();

  const today = toISO(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, nowDate.getUTCDate());
  if (!today) throw badPeriod(raw, "invalid reference date");

  // 2) Mask rolling windows and ytd before any form scan. Multiple rolling
  //    windows (or rolling+ytd) conflict — refuse rather than pick one.
  const rollings = [];
  s = s.replace(
    /\b(?:last|past)\s+(\d+|a|an|one)\s+(day|days|week|weeks|month|months|year|years)\b/gi,
    (m, n, unit) => {
      rollings.push({ n: /^\d+$/.test(n) ? Number(n) : 1, unit: unit.toLowerCase().replace(/s$/, "") });
      return " ";
    }
  );
  let ytd = false;
  s = s.replace(/\b(?:ytd|year[-\s]to[-\s]date)\b/gi, () => {
    ytd = true;
    return " ";
  });
  const rollingCount = rollings.length + (ytd ? 1 : 0);
  if (rollingCount > 1) throw badPeriod(raw, "conflicting rolling windows in one period");

  // 3) Form filters: explicit "Form <X>" mentions first (authoritative),
  //    then bare form tokens. Every extracted form must be supported.
  const forms = [];
  s = s.replace(FORM_WORD_RE, (m, tok) => {
    forms.push(canonicalForm(tok));
    return " ";
  });
  s = s.replace(FORM_RE, (m) => {
    forms.push(canonicalForm(m));
    return " ";
  });
  const formFilter = [...new Set(forms)];
  for (const f of formFilter) {
    if (!KNOWN_FORMS.has(f) && !KNOWN_FORMS.has(canonicalForm(f))) {
      throw badPeriod(raw, `unsupported form '${f}' — supported: ${[...KNOWN_FORMS].slice(0, 12).join(", ")}, …`);
    }
  }

  // 4) Peel filler words left around removed forms/windows, iteratively.
  s = s.replace(/\s+/g, " ").trim();
  const LEAD_FILLER = /^(?:(?:in|during|for|of|the|on|from|between|and|filings?|reports?|edgar|sec|calendar\s+year|cy)(?:\s+|$))/i;
  const TAIL_FILLER = /(?:\s+|^)(?:in|during|for|of|on|from|through|until|to|filings?|reports?)$/i;
  for (;;) {
    const next = s.replace(LEAD_FILLER, "").replace(TAIL_FILLER, "").trim();
    if (next === s) break;
    s = next;
  }

  // A rolling window combined with any absolute-date remainder is a
  // conflict, never a silent pick of one window over the other.
  if (rollingCount === 1 && s !== "") {
    throw badPeriod(raw, "conflicting windows: a rolling window cannot combine with absolute dates");
  }

  // Every ISO-shaped token in the remainder must be a real calendar date.
  const isoShaped = s.match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
  for (const tok of isoShaped) {
    if (!parseISODate(tok)) throw badPeriod(raw, `invalid calendar date '${tok}'`);
  }

  // Quarter+fiscal-year mixes are never resolvable filing windows.
  if (/\bq[1-4]\b/i.test(s) && /\b(?:fy|fiscal\s+year)\b/i.test(s)) {
    throw badPeriod(raw, "a quarter inside a reporting fiscal year is not supported; use filing dates");
  }
  // Open-ended "before" windows are explicitly unsupported (never silently
  // reinterpreted as "after" or a wrong range).
  if (/^before\b/i.test(s)) {
    throw badPeriod(raw, "open-ended 'before' windows are not supported; use an explicit date range");
  }

  let startDate = null;
  let endDate = today;
  let fiscalYear = null;
  let matched = false;

  // Anchored grammars — each must consume the WHOLE remaining string.
  let m = s.match(/^(\d{4}-\d{2}-\d{2})\s*(?:\.\.|to|through|until|till|and|–|—|-)\s*(\d{4}-\d{2}-\d{2})$/i);
  if (m) {
    startDate = parseISODate(m[1]);
    endDate = parseISODate(m[2]);
    matched = true;
  }
  if (!matched && (m = s.match(/^since\s+(\d{4}-\d{2}-\d{2})$/i))) {
    startDate = parseISODate(m[1]);
    endDate = today;
    matched = true;
  }
  if (!matched && (m = s.match(/^after\s+(\d{4}-\d{2}-\d{2})$/i))) {
    const d = parseISODate(m[1]);
    startDate = d ? addDaysISO(d, 1) : null; // "after X" excludes X itself
    endDate = today;
    matched = true;
  }
  if (!matched && (m = s.match(/^(?:fy|fiscal\s+year)\s*(\d{4})$/i))) {
    // Fiscal-year requests are parsed here but REFUSED in lookupFilings:
    // reporting fiscal years require historical issuer evidence this service
    // does not carry. Dates stay null on purpose.
    fiscalYear = Number(m[1]);
    return { startDate: null, endDate: null, forms: formFilter, fiscalYear };
  }
  if (!matched && (m = s.match(/^q([1-4])\s*(?:of\s+)?(19|20)(\d{2})$/i))) {
    const q = Number(m[1]);
    const y = Number(`${m[2]}${m[3]}`);
    const mStart = (q - 1) * 3 + 1;
    startDate = toISO(y, mStart, 1);
    endDate = toISO(y, mStart + 2, daysInMonth(y, mStart + 2));
    matched = true;
  }
  if (!matched && (m = s.match(/^(19|20)(\d{2})\s*q([1-4])$/i))) {
    const q = Number(m[3]);
    const y = Number(`${m[1]}${m[2]}`);
    const mStart = (q - 1) * 3 + 1;
    startDate = toISO(y, mStart, 1);
    endDate = toISO(y, mStart + 2, daysInMonth(y, mStart + 2));
    matched = true;
  }
  if (!matched && (m = s.match(new RegExp(`^(${MONTH_RE})\\.?\\s+(19|20)(\\d{2})$`, "i")))) {
    const mo = MONTH_INDEX[m[1].toLowerCase().replace(/\.$/, "")];
    const y = Number(`${m[2]}${m[3]}`);
    startDate = toISO(y, mo, 1);
    endDate = toISO(y, mo, daysInMonth(y, mo));
    matched = true;
  }
  if (!matched && (m = s.match(new RegExp(`^(19|20)(\\d{2})\\s+(${MONTH_RE})\\.?$`, "i")))) {
    const y = Number(`${m[1]}${m[2]}`);
    const mo = MONTH_INDEX[m[3].toLowerCase().replace(/\.$/, "")];
    startDate = toISO(y, mo, 1);
    endDate = toISO(y, mo, daysInMonth(y, mo));
    matched = true;
  }
  if (!matched && (m = s.match(/^(\d{4})-(\d{2})$/))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) throw badPeriod(raw, `invalid month in '${m[0]}'`);
    startDate = toISO(y, mo, 1);
    endDate = toISO(y, mo, daysInMonth(y, mo));
    matched = true;
  }
  if (!matched && (m = s.match(/^(19|20)(\d{2})$/))) {
    const y = Number(`${m[1]}${m[2]}`);
    startDate = toISO(y, 1, 1);
    endDate = toISO(y, 12, 31);
    matched = true;
  }
  if (!matched && (m = s.match(/^(\d{4}-\d{2}-\d{2})$/))) {
    startDate = endDate = parseISODate(m[1]);
    matched = true;
  }

  if (!matched) {
    if (rollingCount === 1 && s === "") {
      // Rolling window consumed the whole remainder.
      if (ytd) {
        startDate = toISO(Number(today.slice(0, 4)), 1, 1);
      } else {
        const { n, unit } = rollings[0];
        if (unit === "day") startDate = addDaysISO(today, -n);
        else if (unit === "week") startDate = addDaysISO(today, -7 * n);
        else if (unit === "month") startDate = subMonthsISO(today, n);
        else startDate = subYearsISO(today, n);
      }
      endDate = today;
      matched = true;
    }
  }
  if (!matched) {
    throw badPeriod(
      raw,
      "expected a complete date window (e.g. '2025', 'Q3 2025', 'last 6 months', '2025-01-01 to 2025-12-31')" +
        (s ? ` — unparsed qualifier '${s.slice(0, 60)}'` : "")
    );
  }
  if (!startDate || !endDate) throw badPeriod(raw, "invalid calendar date in window");
  if (startDate > endDate) throw badPeriod(raw, `start ${startDate} is after end ${endDate}`);
  return { startDate, endDate, forms: formFilter };
}

// ---------------------------------------------------------------------------
// Submissions parsing — columnar arrays -> filing objects.
// ---------------------------------------------------------------------------

const RECENT_COLS = [
  "accessionNumber", "filingDate", "reportDate", "acceptanceDateTime",
  "form", "primaryDocument", "primaryDocDescription",
];

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealISODate(s) {
  if (typeof s !== "string" || !ISO_DATE_ONLY_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  return toISO(y, m, d) === s;
}

/**
 * B-02 contract validation for the main SEC submissions payload: a malformed
 * or incomplete upstream object must degrade to 502 "unavailable" — never to
 * a confident zero count. Requires the matching padded CIK, mandatory
 * filings.recent columns (accessionNumber/filingDate/form) of equal length
 * with nonblank strings and real ISO dates, every other array column at the
 * same length, and an explicit files array whose entries carry a valid name,
 * a valid non-inverted date range, and an optional nonnegative integer count.
 */
export function validateSubmissions(data, cik10) {
  const bad = (msg) => {
    throw httpError(502, `SEC submissions payload for CIK ${cik10} is inconsistent: ${msg}`, { status: "unavailable" });
  };
  if (!data || typeof data !== "object" || Array.isArray(data)) bad("payload is not a JSON object");
  if (String(data.cik ?? "").padStart(10, "0") !== cik10) {
    bad(`returned cik '${data.cik ?? "missing"}' does not match requested CIK ${cik10}`);
  }
  const recent = data?.filings?.recent;
  if (!recent || typeof recent !== "object" || Array.isArray(recent)) bad("missing filings.recent object");
  for (const col of ["accessionNumber", "filingDate", "form"]) {
    if (!Array.isArray(recent[col])) bad(`missing or non-array mandatory column '${col}'`);
  }
  const n = recent.accessionNumber.length;
  for (const [k, v] of Object.entries(recent)) {
    if (Array.isArray(v) && v.length !== n) {
      bad(`column '${k}' length ${v.length} differs from accessionNumber length ${n}`);
    }
  }
  for (let i = 0; i < n; i++) {
    const acc = recent.accessionNumber[i];
    if (typeof acc !== "string" || !acc.trim()) bad(`blank accessionNumber at row ${i}`);
    if (!isRealISODate(recent.filingDate[i])) bad(`invalid filingDate '${recent.filingDate[i]}' at row ${i}`);
    const fm = recent.form[i];
    if (typeof fm !== "string" || !fm.trim()) bad(`blank form at row ${i}`);
  }
  const files = data?.filings?.files;
  if (!Array.isArray(files)) bad("missing filings.files array");
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || typeof f !== "object" || Array.isArray(f)) bad(`files entry ${i} is not an object`);
    if (typeof f.name !== "string" || !f.name.trim()) bad(`files entry ${i} has no valid name`);
    if (!isRealISODate(f.filingFrom) || !isRealISODate(f.filingTo)) {
      bad(`files entry ${i} (${f.name}) has invalid filingFrom/filingTo dates`);
    }
    if (f.filingFrom > f.filingTo) bad(`files entry ${i} (${f.name}) has an inverted date range`);
    if (f.filingCount != null && (!Number.isInteger(f.filingCount) || f.filingCount < 0)) {
      bad(`files entry ${i} (${f.name}) has invalid filingCount '${f.filingCount}'`);
    }
  }
  return data;
}

export function filingsFromRecent(recent) {
  if (!recent || typeof recent !== "object") return [];
  const n = (recent.accessionNumber || []).length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = {};
    for (const k of RECENT_COLS) o[k] = recent[k]?.[i] ?? null;
    if (o.accessionNumber) out.push(o);
  }
  return out;
}

/**
 * SEC archive files (CIK{cik10}-submissions-NNN.json) store the columnar
 * filing arrays at the TOP LEVEL (arch.accessionNumber, arch.filingDate,
 * arch.form, ...) — unlike the main submissions file, they are NOT nested
 * under filings.recent. Accept both shapes, but require non-empty parallel
 * arrays: a malformed or empty archive must never degrade into a silent
 * partial count or a fake verified_zero. Throws http 502 "unavailable".
 */
export function rowsFromArchiveJson(arch, archiveName = "archive") {
  const col = arch?.filings?.recent ?? arch;
  const invalid = (msg) =>
    httpError(502, `SEC archive ${archiveName} is inconsistent: ${msg}`, { status: "unavailable" });
  if (!col || typeof col !== "object" || Array.isArray(col)) {
    throw invalid("missing columnar filing object");
  }
  for (const c of ["accessionNumber", "filingDate", "form"]) {
    if (!Array.isArray(col[c])) throw invalid(`missing or non-array mandatory column '${c}'`);
  }
  const n = col.accessionNumber.length;
  if (n === 0) throw invalid("empty accessionNumber column");
  for (const [k, v] of Object.entries(col)) {
    if (Array.isArray(v) && v.length !== n) {
      throw invalid(`column '${k}' length ${v.length} differs from accessionNumber length ${n}`);
    }
  }
  for (let i = 0; i < n; i++) {
    if (typeof col.accessionNumber[i] !== "string" || !col.accessionNumber[i].trim()) {
      throw invalid(`blank accessionNumber at row ${i}`);
    }
    if (!isRealISODate(col.filingDate[i])) throw invalid(`invalid filingDate '${col.filingDate[i]}' at row ${i}`);
    if (typeof col.form[i] !== "string" || !col.form[i].trim()) throw invalid(`blank form at row ${i}`);
  }
  return filingsFromRecent(col);
}

/**
 * Resolve an SEC fiscalYearEnd ("MMDD", e.g. Apple "0927", Microsoft "0630",
 * Alphabet "1231") into the exact filing-date window for fiscal year `fy`:
 * end = the FY-end date clamped to the last valid day of the month, start =
 * the day after the prior FY-end date. Returns null when fiscalYearEnd is
 * missing or malformed — callers must fail honestly, never substitute the
 * calendar year.
 */
export function fiscalYearWindow(fy, fiscalYearEndRaw) {
  const s = String(fiscalYearEndRaw || "").trim();
  const m = s.match(/^(\d{2})(\d{2})$/);
  if (!m) return null;
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  const y = Number(fy);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  if (!Number.isInteger(y) || y < 1900 || y > 2200) return null;
  const endDate = toISO(y, mm, Math.min(dd, daysInMonth(y, mm)));
  const prevEnd = toISO(y - 1, mm, Math.min(dd, daysInMonth(y - 1, mm)));
  const startDate = prevEnd ? addDaysISO(prevEnd, 1) : null;
  if (!endDate || !startDate) return null;
  return { startDate, endDate, fiscalYearEnd: s };
}

/**
 * Merge filing rows (from filings.recent and any archive files), dedupe by
 * accessionNumber, filter to [startDate, endDate] + optional form filter, and
 * sort newest-first (filingDate DESC, acceptanceDateTime DESC).
 */
export function selectFilings(rows, { startDate, endDate, forms = [] }) {
  const byAcc = new Map();
  for (const f of rows) {
    if (!f?.accessionNumber || !f?.filingDate) continue;
    if (f.filingDate < startDate || f.filingDate > endDate) continue;
    if (forms.length && !forms.some((flt) => formMatches(f.form, flt))) continue;
    const prev = byAcc.get(f.accessionNumber);
    if (!prev || String(f.acceptanceDateTime || "") > String(prev.acceptanceDateTime || "")) {
      byAcc.set(f.accessionNumber, f);
    }
  }
  return [...byAcc.values()].sort((a, b) => {
    if (a.filingDate !== b.filingDate) return a.filingDate < b.filingDate ? 1 : -1;
    const aa = String(a.acceptanceDateTime || "");
    const bb = String(b.acceptanceDateTime || "");
    return aa < bb ? 1 : aa > bb ? -1 : 0;
  });
}

// ---------------------------------------------------------------------------
// Filing views — filings/urls/filing_details arrays aligned 1:1, newest first.
// ---------------------------------------------------------------------------

export function buildFilingViews(cik10, matched, limit = 50) {
  const capped = matched.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  const filings = capped.map((f) => {
    const desc = f.primaryDocDescription || f.form || "SEC filing";
    return `${f.form} — ${desc} (${f.filingDate}, accession ${f.accessionNumber})`;
  });
  const urls = capped.map((f) => ARCHIVE_DOC_URL(cik10, f.accessionNumber, f.primaryDocument));
  const filingDetails = capped.map((f) => ({
    form: f.form,
    is_amendment: /\/A$/i.test(String(f.form || "")),
    accession_number: f.accessionNumber,
    filing_date: f.filingDate,
    report_date: f.reportDate || null,
    acceptance_datetime: f.acceptanceDateTime || null,
    primary_document: f.primaryDocument || null,
    description: f.primaryDocDescription || null,
    url: ARCHIVE_DOC_URL(cik10, f.accessionNumber, f.primaryDocument),
  }));
  return { filings, urls, filingDetails };
}

// ---------------------------------------------------------------------------
// lookupFilings — canonical Telegraph v3 output.
// ---------------------------------------------------------------------------

export async function lookupFilings(entityRaw, periodRaw, { limit = 50, deadlineAt = Date.now() + DEADLINE_MS } = {}) {
  const asOf = new Date().toISOString();
  const period = parsePeriod(periodRaw);
  // Reporting fiscal years are explicitly unsupported: answering them requires
  // historical issuer evidence (the issuer's own fiscalYearEnd per year) that
  // a submissions snapshot cannot prove. Refuse honestly — never substitute
  // the calendar year or a single current fiscalYearEnd guess.
  if (period.fiscalYear != null) {
    throw badPeriod(periodRaw, "reporting fiscal years require historical issuer evidence; use filing dates");
  }
  const { cik10, name, tickers, forms: entityForms } = await resolveEntity(entityRaw, { deadlineAt });
  // Form filters embedded in the entity string and in the period must agree —
  // two different filters are a conflict, never a silently widened union.
  if (entityForms.length && period.forms.length && (entityForms.some((f) => !period.forms.includes(f)) || period.forms.some((f) => !entityForms.includes(f)))) {
    throw badPeriod(periodRaw, "conflicting entity and period form filters");
  }
  const forms = [...new Set([...period.forms, ...entityForms])];

  const { raw: subRaw, cacheAgeSec: subAge } = await fetchSubmissions(cik10, deadlineAt);
  const recentRows = filingsFromRecent(subRaw?.filings?.recent);

  // Calendar/rolling/quarter windows use the parsed filing dates directly.
  let startDate = period.startDate;
  let endDate = period.endDate;
  const periodBasis = "calendar_filing_date";

  // Full-history traversal: every archive JSON in the manifest whose
  // [filingFrom, filingTo] overlaps the window is fetched — overlap alone
  // decides. Any archive that fails to fetch or fails columnar validation is
  // a hard error — NEVER a silent partial count or verified_zero.
  let allRows = [...recentRows];
  let historyFilesFetched = 0;
  let maxCacheAge = subAge;
  const files = Array.isArray(subRaw?.filings?.files) ? subRaw.filings.files : [];
  // EVERY manifest archive is considered; overlap alone decides what is
  // fetched — never gated on where filings.recent happens to end.
  {
    for (const f of files) {
      const from = f?.filingFrom;
      const to = f?.filingTo;
      const overlaps =
        (!from || from <= endDate) && (!to || to >= startDate);
      if (!overlaps) continue;
      if (!f?.name) {
        throw httpError(502, "SEC submissions manifest lists an overlapping archive file with no name", {
          status: "unavailable",
        });
      }
      if (Date.now() >= deadlineAt) throw deadlineError();
      let arch;
      let archAge;
      try {
        // Columnar shape AND the manifest's declared count are validated
        // INSIDE fetchJson — before anything is cached or shared — so a
        // malformed archive is never served to this or any later request.
        ({ data: arch, cacheAgeSec: archAge } = await fetchJson(
          ARCHIVE_URL(f.name),
          SUBMISSIONS_TTL_MS,
          deadlineAt,
          (candidate) => {
            const rows = rowsFromArchiveJson(candidate, f.name); // throws 502 on malformed shape
            if (typeof f.filingCount === "number" && f.filingCount >= 0 && rows.length !== f.filingCount) {
              throw httpError(
                502,
                `SEC archive ${f.name} parsed ${rows.length} filings but manifest declares filingCount=${f.filingCount}`,
                { status: "unavailable" }
              );
            }
          }
        ));
      } catch (e) {
        if (e?.http === 504) throw e;
        throw httpError(502, `SEC archive ${f.name} fetch failed: ${e?.message || e}`, {
          status: "unavailable",
        });
      }
      historyFilesFetched++;
      maxCacheAge = Math.max(maxCacheAge, archAge);
      const rows = rowsFromArchiveJson(arch, f.name); // valid by construction (validated pre-cache)
      allRows = allRows.concat(rows);
    }
  }

  // Reject conflicting duplicate records BEFORE filtering: the same
  // accession number appearing with two different filing dates or forms is
  // inconsistent upstream evidence, never a silently deduped row.
  const accSeen = new Map();
  for (const r of allRows) {
    if (!r?.accessionNumber) continue;
    const prev = accSeen.get(r.accessionNumber);
    if (prev && (prev.filingDate !== r.filingDate || prev.form !== r.form)) {
      throw httpError(
        502,
        `SEC filings data conflict for accession ${r.accessionNumber}: '${prev.form}/${prev.filingDate}' vs '${r.form}/${r.filingDate}'`,
        { status: "unavailable" }
      );
    }
    accSeen.set(r.accessionNumber, r);
  }
  const matched = selectFilings(allRows, { startDate, endDate, forms });

  const primaryTicker = Array.isArray(tickers) && tickers.length ? tickers[0] : null;
  const entityLabel = `${name || "Unknown registrant"} (${primaryTicker || `CIK ${cik10}`})`;

  const formCounts = {};
  for (const f of matched) formCounts[f.form] = (formCounts[f.form] || 0) + 1;

  const { filings, urls, filingDetails } = buildFilingViews(cik10, matched, limit);

  const formNote = forms.length ? ` for form(s) ${forms.join(", ")}` : "";
  const basisNote = "filing-date window";
  const windowNote = `${startDate} to ${endDate}`;
  const newest = matched[0] || null;
  const count = matched.length;
  const status = count > 0 ? "verified" : "verified_zero";
  // Front-loaded answer: count, issuer, window + basis, form filter, newest
  // filing + accession, and (showing N of M) when the list is capped.
  const head =
    `${entityLabel}: ${count} SEC filing${count === 1 ? "" : "s"}${formNote} — ` +
    `${basisNote} ${windowNote}` +
    (newest ? `; newest ${newest.form} filed ${newest.filingDate} (accession ${newest.accessionNumber})` : "") +
    (count > filings.length ? `; showing ${filings.length} of ${count}` : "") +
    ".";
  const answer =
    count > 0
      ? `${head} Newest first: ${filings.slice(0, 3).join(" | ")}${filings.length > 3 ? " …" : ""}.`
      : `${head} Verified against SEC EDGAR submissions${historyFilesFetched ? ` incl. ${historyFilesFetched} archive file(s)` : ""}: no matching filings.`;

  const source = SUBMISSIONS_URL(cik10);
  const evidence = createHash("sha256")
    .update(
      JSON.stringify({
        cik10, name, startDate, endDate, forms,
        period_basis: periodBasis,
        fiscal_year: period.fiscalYear ?? null,
        filing_count: count,
        filings: matched.map((f) => [f.accessionNumber, f.filingDate, f.form]),
      })
    )
    .digest("hex");

  return {
    answer,
    entity: entityLabel,
    cik: cik10,
    tickers,
    period_start: startDate,
    period_end: endDate,
    period_basis: periodBasis,
    fiscal_year_end: null,
    form_filter: forms,
    filing_count: count,
    filings,
    urls,
    filing_details: filingDetails,
    form_counts: formCounts,
    returned_count: filings.length,
    history_files_fetched: historyFilesFetched,
    cache_age_sec: maxCacheAge,
    as_of: asOf,
    source,
    evidence_sha256: evidence,
    status,
    verdict: status,
    confidence: count > 0 ? 1.0 : 0.9,
    reason: `SEC EDGAR submissions API for CIK ${cik10}${historyFilesFetched ? ` + ${historyFilesFetched} archive file(s)` : ""}; ${allRows.length} filing row(s) scanned, ${count} matched${forms.length ? ` form filter [${forms.join(", ")}]` : ""}; rate-limited to 5 req/s with ${SEC_UA}.`,
  };
}
