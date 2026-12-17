// edgar.mjs — SEC EDGAR regulatory filing monitor (REGULATORY_FILING_MONITOR_GENERAL).
//
// Zero dependencies, Node >=20 ESM. Every answer is read live from SEC's public
// data.sec.gov / www.sec.gov endpoints behind a declared User-Agent, a shared
// 5 req/s rate limiter (below SEC's 10 req/s fair-access limit), in-flight
// request coalescing, a bounded TTL cache, and exponential-backoff retry on
// 429/503. Unknown or ambiguous entities fail honestly — never a fake zero.

import { createHash } from "node:crypto";

export const SEC_UA =
  process.env.SEC_USER_AGENT || "PlumblineEdgar/0.1.0 (aghaziedavid@gmail.com)";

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

async function throttle() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + MIN_INTERVAL_MS;
  const wait = slot - now;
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

async function fetchOnce(url) {
  await throttle();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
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

async function fetchJson(url, ttlMs) {
  const hit = cacheGet(url);
  if (hit) return hit;

  let p = inflight.get(url);
  if (!p) {
    p = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const data = await fetchOnce(url);
          cacheSet(url, data, ttlMs);
          return data;
        } catch (e) {
          lastErr = e;
          const retryable = e.retryable || e.name === "AbortError" || e.name === "TypeError" || e.code === "ECONNRESET";
          if (!retryable || attempt === 2) break;
          const backoff = e.retryAfterMs && e.retryAfterMs > 0 ? e.retryAfterMs : 500 * 2 ** attempt;
          await sleep(Math.min(backoff, 10000));
        }
      }
      throw lastErr;
    })().finally(() => inflight.delete(url));
    inflight.set(url, p);
  }
  const data = await p;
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
async function getCompanyTickers() {
  const { data } = await fetchJson(COMPANY_TICKERS_URL, TICKERS_TTL_MS);
  return Object.values(data || {});
}

/**
 * Resolve a free-text entity ("Apple Inc.", "AAPL", "TSMC", "CIK 0000320193",
 * or "Apple 10-Q" with a trailing form mention) to an SEC registrant.
 * Returns { cik10, name, tickers, forms } — forms are any trailing form
 * mentions stripped from the entity string. Throws http 400 status
 * "unresolved" when the entity cannot be uniquely resolved.
 */
export async function resolveEntity(entityRaw) {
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
    const sub = await fetchSubmissions(cik10);
    return { cik10, name: sub.name || `CIK ${cik10}`, tickers: sub.tickers || [], forms };
  }

  // Canonical alias table (covers former names & multi-ticker issuers).
  const aliasHit = CIK_ALIASES[normKey(entity)];
  if (aliasHit) {
    const sub = await fetchSubmissions(aliasHit);
    return { cik10: aliasHit, name: sub.name || `CIK ${aliasHit}`, tickers: sub.tickers || [], forms };
  }

  // company_tickers.json matching in two tiers: exact normalized-title or
  // ticker hits outrank prefix matches, so "Apple Inc." resolves to AAPL and
  // never gets diluted by "Apple Hospitality REIT, Inc.".
  const rows = await getCompanyTickers();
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

  let candidates = exact.size ? [...exact.values()] : [...fuzzy.values()];
  // Ticker-exact hits outrank title hits within the chosen tier.
  const tickerExact = candidates.filter((c) => String(c.ticker || "").toUpperCase() === upper);
  if (tickerExact.length) candidates = tickerExact;

  if (candidates.length === 1) {
    const cik10 = String(candidates[0].cik_str).padStart(10, "0");
    const sub = await fetchSubmissions(cik10);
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
  throw httpError(400, `unknown entity '${entityRaw}': no SEC registrant matched (not a public SEC filer, or name not recognized)`, {
    status: "unresolved",
  });
}

async function fetchSubmissions(cik10) {
  const { data, cacheAgeSec } = await fetchJson(SUBMISSIONS_URL(cik10), SUBMISSIONS_TTL_MS);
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

// Form tokens, longest/most-specific first so "10-K/A" wins over "10-K".
export const FORM_TOKENS = [
  "DEF 14A", "SC 13D", "SC 13G", "13F-HR", "Form 4",
  "10-K/A", "10-Q/A", "8-K/A", "20-F/A",
  "S-1", "S-3", "10-K", "10-Q", "8-K", "20-F", "6-K",
];
const FORM_RE = new RegExp(`\\b(${FORM_TOKENS.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "gi");

const MONTH_INDEX = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3,
  april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sept: 9, sep: 9, october: 10, oct: 10,
  november: 11, nov: 11, december: 12, dec: 12,
};
const MONTH_RE = Object.keys(MONTH_INDEX).join("|");

// SEC "form" field aliases: a "Form 4" filter matches filing form "4".
const FORM_ALIASES = { "FORM 4": "4" };

export function canonicalForm(raw) {
  const f = String(raw || "").trim().replace(/\s+/g, " ");
  const up = f.toUpperCase();
  if (FORM_ALIASES[up]) return FORM_ALIASES[up] === "4" ? "Form 4" : up;
  return up;
}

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
 * Parse a period string into { startDate, endDate, forms }.
 * Supports rolling windows ("last 6 months", "past 30 days", "ytd"),
 * calendar years ("2025", "FY 2025"), quarters ("Q3 2025", "2025 Q4"),
 * month+year ("November 2026", "2026-11"), explicit ranges
 * ("2025-01-01 to 2025-12-31", "since 2025-01-01", "after 2025-06-01") and
 * single dates. Form filters ("10-Q", "10-K/A", "20-F", ...) are extracted
 * from anywhere in the string. Throws http 400 status "unresolved".
 */
export function parsePeriod(periodRaw, nowDate = new Date()) {
  const raw = String(periodRaw ?? "").trim();
  if (!raw) throw badPeriod(periodRaw, "empty period");

  // 1) Extract form filters wherever they appear.
  const forms = [];
  const remainder = raw.replace(FORM_RE, (m) => {
    forms.push(canonicalForm(m));
    return " ";
  });
  // canonicalForm("Form 4") returns "Form 4"; keep SEC filing form for matching.
  const formFilter = [...new Set(forms)];

  // 2) Strip filler words left around the removed forms ("10-Q filings in
  //    2025" -> "2025"), iteratively since several may stack.
  let s = remainder.replace(/\s+/g, " ").trim();
  const LEAD_FILLER = /^(?:(?:in|during|for|of|the|on|from|between|and|filings?|reports?|edgar|sec)\s+)/i;
  const TAIL_FILLER = /\s+(?:in|during|for|of|on|from|through|until|to|filings?|reports?)$/i;
  for (;;) {
    const next = s.replace(LEAD_FILLER, "").replace(TAIL_FILLER, "").trim();
    if (next === s) break;
    s = next;
  }

  const today = toISO(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, nowDate.getUTCDate());
  if (!today) throw badPeriod(raw, "invalid reference date");
  let startDate = null;
  let endDate = today;

  const dates = [...s.matchAll(ISO_DATE_RE)].map((m) => toISO(+m[1], +m[2], +m[3])).filter(Boolean);
  // An ISO-shaped token that failed calendar validation (e.g. 2025-02-30) is a
  // bad date, not a "YYYY-MM" month — refuse rather than silently truncating.
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(s) && dates.length === 0) {
    throw badPeriod(raw, "invalid calendar date");
  }

  // Explicit two-date ranges: "A to B", "A..B", "A through B", "from A to B".
  const rangeM = s.match(/(\d{4}-\d{2}-\d{2})\s*(?:\.\.|to|through|until|till|–|—)\s*(\d{4}-\d{2}-\d{2})/i);
  if (rangeM) {
    startDate = parseISODate(rangeM[1]);
    endDate = parseISODate(rangeM[2]);
    if (!startDate || !endDate) throw badPeriod(raw, "invalid range endpoint");
  } else if (/\bsince\s+\d{4}-\d{2}-\d{2}/i.test(s)) {
    startDate = parseISODate(s.match(/\d{4}-\d{2}-\d{2}/)[0]);
    endDate = today;
  } else if (/\bafter\s+\d{4}-\d{2}-\d{2}/i.test(s)) {
    const d = parseISODate(s.match(/\d{4}-\d{2}-\d{2}/)[0]);
    if (!d) throw badPeriod(raw, "invalid 'after' date");
    startDate = addDaysISO(d, 1); // "after X" excludes X itself
    endDate = today;
  } else if (dates.length === 1 && !/[a-z]/i.test(s.replace(dates[0], ""))) {
    // Single bare ISO date (nothing but the date left in the string).
    startDate = endDate = dates[0];
  } else {
    // Quarter: "Q3 2025" / "2025 Q4" / "Q3 of 2025"
    let qm = s.match(/\bq([1-4])\s*(?:of\s+)?(19|20)(\d{2})\b/i);
    if (qm) {
      const q = Number(qm[1]);
      const y = Number(`${qm[2]}${qm[3]}`);
      const mStart = (q - 1) * 3 + 1;
      startDate = toISO(y, mStart, 1);
      endDate = toISO(y, mStart + 2, daysInMonth(y, mStart + 2));
    } else if ((qm = s.match(/\b(19|20)(\d{2})\s*q([1-4])\b/i))) {
      const q = Number(qm[3]);
      const y = Number(`${qm[1]}${qm[2]}`);
      const mStart = (q - 1) * 3 + 1;
      startDate = toISO(y, mStart, 1);
      endDate = toISO(y, mStart + 2, daysInMonth(y, mStart + 2));
    }
    let m;
    if (!startDate) {
      // Month + year: "November 2026", "Oct 2025", "2026-11".
      m = s.match(new RegExp(`\\b(${MONTH_RE})\\.?\\s+(19|20)(\\d{2})\\b`, "i")) ||
          s.match(new RegExp(`\\b(19|20)(\\d{2})[-\\s](${MONTH_RE})\\b`, "i")) ||
          s.match(MONTH_YEAR_RE);
      if (m && m[3] !== undefined && MONTH_INDEX[m[1].toLowerCase()] !== undefined) {
        // "Month YYYY" order
        const mo = MONTH_INDEX[m[1].toLowerCase()];
        const y = Number(`${m[2]}${m[3]}`);
        startDate = toISO(y, mo, 1);
        endDate = toISO(y, mo, daysInMonth(y, mo));
      } else if (m && MONTH_INDEX[m[3]?.toLowerCase?.()] !== undefined) {
        // "YYYY Month" order
        const y = Number(`${m[1]}${m[2]}`);
        const mo = MONTH_INDEX[m[3].toLowerCase()];
        startDate = toISO(y, mo, 1);
        endDate = toISO(y, mo, daysInMonth(y, mo));
      } else if (m && /^\d{4}-\d{2}$/.test(m[0])) {
        // "YYYY-MM" compact month-year (checked before bare year).
        const [y, mo] = m[0].split("-").map(Number);
        startDate = toISO(y, mo, 1);
        endDate = toISO(y, mo, daysInMonth(y, mo));
      }
    }
    if (!startDate) {
      // Calendar year: "2025", "FY 2025", "calendar year 2025".
      m = s.match(/^(?:(?:calendar\s+year|fy|cy|in|during|for|the|of)\s*)*(19|20)(\d{2})\s*$/i);
      if (m) {
        const y = Number(`${m[1]}${m[2]}`);
        startDate = toISO(y, 1, 1);
        endDate = toISO(y, 12, 31);
      }
    }
    if (!startDate) {
      // Rolling windows: "last/past N days|weeks|months|years", "ytd".
      m = s.match(/\b(?:last|past)\s+(\d+|a|an|one)\s+(day|days|week|weeks|month|months|year|years)\b/i);
      if (m) {
        const n = /^(\d+)$/.test(m[1]) ? Number(m[1]) : 1;
        const unit = m[2].toLowerCase().replace(/s$/, "");
        if (unit === "day") startDate = addDaysISO(today, -n);
        else if (unit === "week") startDate = addDaysISO(today, -7 * n);
        else if (unit === "month") startDate = subMonthsISO(today, n);
        else startDate = subYearsISO(today, n);
      } else if (/\b(?:ytd|year[-\s]to[-\s]date)\b/i.test(s)) {
        const y = Number(today.slice(0, 4));
        startDate = toISO(y, 1, 1);
      }
    }
  }

  if (!startDate || !endDate) {
    throw badPeriod(raw, "expected a date window (e.g. '2025', 'Q3 2025', 'last 6 months', '2025-01-01 to 2025-12-31')");
  }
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

export async function lookupFilings(entityRaw, periodRaw, { limit = 50 } = {}) {
  const asOf = new Date().toISOString();
  const period = parsePeriod(periodRaw);
  const { cik10, name, tickers, forms: entityForms } = await resolveEntity(entityRaw);
  const forms = [...new Set([...period.forms, ...entityForms])];

  const { raw: subRaw, cacheAgeSec: subAge } = await fetchSubmissions(cik10);
  const recentRows = filingsFromRecent(subRaw?.filings?.recent);

  // Full-history traversal: if the window reaches before the oldest filing in
  // filings.recent, fetch every archive JSON whose [filingFrom, filingTo]
  // overlaps the window.
  let allRows = [...recentRows];
  let historyFilesFetched = 0;
  let maxCacheAge = subAge;
  const dates = recentRows.map((f) => f.filingDate).filter(Boolean).sort();
  const oldestRecent = dates.length ? dates[0] : null;
  const files = Array.isArray(subRaw?.filings?.files) ? subRaw.filings.files : [];
  if (oldestRecent == null || period.startDate < oldestRecent) {
    for (const f of files) {
      const from = f?.filingFrom;
      const to = f?.filingTo;
      if (!from || !to) continue;
      if (to < period.startDate || from > period.endDate) continue;
      const { data: arch, cacheAgeSec: archAge } = await fetchJson(ARCHIVE_URL(f.name), SUBMISSIONS_TTL_MS);
      historyFilesFetched++;
      maxCacheAge = Math.max(maxCacheAge, archAge);
      allRows = allRows.concat(filingsFromRecent(arch?.filings?.recent));
    }
  }

  const matched = selectFilings(allRows, { startDate: period.startDate, endDate: period.endDate, forms });

  const primaryTicker = Array.isArray(tickers) && tickers.length ? tickers[0] : null;
  const entityLabel = `${name || "Unknown registrant"} (${primaryTicker || `CIK ${cik10}`})`;

  const formCounts = {};
  for (const f of matched) formCounts[f.form] = (formCounts[f.form] || 0) + 1;

  const { filings, urls, filingDetails } = buildFilingViews(cik10, matched, limit);

  const formNote = forms.length ? ` for form(s) ${forms.join(", ")}` : "";
  const windowNote = `${period.startDate} to ${period.endDate}`;
  const count = matched.length;
  const status = count > 0 ? "verified" : "verified_zero";
  const answer =
    count > 0
      ? `${entityLabel} has ${count} SEC filing(s)${formNote} in ${windowNote}; newest first: ${filings[0]}.`
      : `${entityLabel} has 0 SEC filings${formNote} in ${windowNote} (verified against SEC EDGAR submissions${historyFilesFetched ? ` incl. ${historyFilesFetched} archive file(s)` : ""}).`;

  const source = SUBMISSIONS_URL(cik10);
  const evidence = createHash("sha256")
    .update(
      JSON.stringify({
        cik10, name, startDate: period.startDate, endDate: period.endDate, forms,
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
    period_start: period.startDate,
    period_end: period.endDate,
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
