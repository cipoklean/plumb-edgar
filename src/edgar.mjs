// edgar.mjs — SEC EDGAR regulatory filing monitor (REGULATORY_FILING_MONITOR_GENERAL).
//
// Zero dependencies, Node >=20 ESM. Every answer is read live from SEC's public
// data.sec.gov / www.sec.gov endpoints behind a declared User-Agent, a shared
// 5 req/s rate limiter (below SEC's 10 req/s fair-access limit), in-flight
// request coalescing, a bounded TTL cache, and exponential-backoff retry on
// 429/503. Unknown or ambiguous entities fail honestly — never a fake zero.

import { createHash } from "node:crypto";

export const VERSION = "0.1.5";

export const SEC_UA =
  process.env.SEC_USER_AGENT || `PlumblineEdgar/${VERSION} (aghaziedavid@gmail.com)`;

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
    // efts returns transient 500s under load; treat every 5xx like 429/503
    // so fetchJson's bounded backoff gets a second and third attempt.
    if (res.status === 429 || res.status >= 500) {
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
 * Resolve a free-text entity to an SEC registrant, tiered and disclosed.
 * Returns { cik10, name, tickers, forms, entityMatch, alternatives } or null
 * when no tier T1-T7 matches (caller then falls to full-text mention mode).
 * Throws only on upstream failure (unavailable) or empty entity input.
 */
export async function resolveEntity(entityRaw, { deadlineAt } = {}) {
  let entity = String(entityRaw ?? "").trim();
  if (!entity) throw httpError(400, "missing entity", { status: "unresolved" });
  const requestedEntity = entity;

  // Pre-clean: strip surrounding quotes.
  entity = entity.replace(/^["'`]+|["'`]+$/g, "").trim();

  const entityNotes = [];

  // A.2 — exchange/ticker decorations as the WHOLE entity: peel to the bare
  // ticker and let the ticker tier resolve it. "NASDAQ:AAPL", "ticker: MSFT",
  // Bloomberg-style "AAPL US" / "AAPL US Equity".
  {
    const dm =
      entity.match(/^(?:nasdaq|nyse|nysearca|nyse\s+american|amex|otc|otcqx|otcqb|ticker|symbol)\s*[:\s]\s*([A-Za-z][A-Za-z.\-]{0,5})$/i) ||
      entity.match(/^([A-Za-z][A-Za-z.\-]{0,5})\s+(?:US|UN|UW|UQ)(?:\s+Equity)?$/);
    if (dm) entity = dm[1];
  }

  // Pull a parenthetical ticker/CIK: "SAP SE (SAP)", "(NASDAQ: AAPL)", "(CIK 320193)".
  let parenTicker = null;
  let parenCik = null;
  const pm = entity.match(/\(([^()]*)\)\s*$/);
  if (pm) {
    const inner = pm[1].trim().replace(/^(?:nasdaq|nyseamerican|nyse|amex|otc|cik)\s*[:.]?\s*/i, "").trim();
    if (/^\d{1,10}$/.test(inner)) parenCik = inner;
    else if (/^[A-Za-z][A-Za-z.-]{0,7}$/.test(inner)) parenTicker = inner.toUpperCase();
    entity = entity.slice(0, pm.index).trim();
  }

  // Strip leading "the", trailing possessive, trailing noise words.
  entity = entity.replace(/^the\s+/i, "");
  for (;;) {
    const next = entity
      .replace(/(?:'s|')\s*$/, "")
      .replace(/\s+(?:sec\s+filings?|filings?|company)\s*$/i, "")
      .trim();
    if (next === entity) break;
    entity = next;
  }

  // Strip trailing form mentions ("Apple 10-Q" -> "Apple" + ["10-Q"]).
  const forms = [];
  for (;;) {
    const m = entity.match(FORM_AT_END_RE);
    if (!m) break;
    forms.push(canonicalForm(m[1]));
    entity = entity.slice(0, m.index).trim();
  }
  if (!entity) throw httpError(400, `entity '${entityRaw}' is only a form mention`, { status: "unresolved" });

  // A.1 — an explicit CIK anywhere in the string wins: "Visa Inc. V CIK
  // 0001403161", "SEC registrant 0000320193", "1403161". Never guessed from
  // other digits: the CIK must be labelled, zero-padded to 10 digits, or the
  // entire entity. A stated CIK that does not exist at SEC falls back to
  // resolving the remaining text, disclosed.
  {
    const cm =
      entity.match(/\bCIK\b[\s:#.-]*0*(\d{1,10})\b/i) ||
      entity.match(/\b(0\d{9})\b/) ||
      (/^\d{1,10}$/.test(entity) ? [entity, entity] : null);
    if (cm) {
      const cik10 = String(cm[1]).padStart(10, "0");
      const sub = await fetchSubmissions(cik10, deadlineAt).then(
        (s) => s,
        (e) => (e?.http === 404 ? null : Promise.reject(e))
      );
      if (sub) {
        return {
          cik10,
          name: sub.name || `CIK ${cik10}`,
          tickers: Array.isArray(sub.tickers) ? sub.tickers : [],
          forms,
          entityMatch: "cik",
          alternatives: [],
          requestedEntity,
          notes: entityNotes,
        };
      }
      entityNotes.push(`stated CIK ${cik10} was not found at SEC; resolving the remaining name text instead`);
      entity = entity.replace(cm[0], " ").replace(/\s+/g, " ").trim();
      if (!entity) throw httpError(400, `entity '${entityRaw}' is only a CIK mention that does not exist at SEC`, { status: "unresolved" });
    }
  }


  const finish = async (cik10, fallbackName, tickerList, entityMatch, altPool) => {
    const sub = await fetchSubmissions(cik10, deadlineAt);
    const alternatives = buildAlternatives(altPool || [], cik10);
    return {
      cik10,
      name: sub.name || fallbackName || `CIK ${cik10}`,
      tickers: Array.isArray(sub.tickers) && sub.tickers.length ? sub.tickers : tickerList || [],
      forms,
      entityMatch,
      alternatives,
      requestedEntity,
      notes: entityNotes,
    };
  };

  // T1 — direct CIK (explicit or parenthetical).
  const cikDirect =
    entity.match(/^cik[:\s#-]*0*(\d{1,10})$/i) ||
    (/^\d{10}$/.test(entity) ? [null, entity] : null) ||
    (parenCik ? [null, parenCik] : null);
  if (cikDirect) {
    const cik10 = String(cikDirect[1]).padStart(10, "0");
    return finish(cik10, null, [], "cik", []);
  }

  // T2 — curated alias table. company_tickers is only needed for the
  // alternatives list here: an alias resolution must never fail just because
  // the ticker list is unavailable.
  const aliasHit = CIK_ALIASES[normKey(entity)];
  if (aliasHit) {
    let alts = [];
    try {
      alts = lowerTierCandidates(getTickerIndex(await getCompanyTickers(deadlineAt)), entity, 5);
    } catch { /* alternatives are best-effort for alias resolutions */ }
    return finish(aliasHit, null, [], "alias", alts);
  }

  const rows = await getCompanyTickers(deadlineAt);
  const index = getTickerIndex(rows);

  // T3 — exact ticker. A verified parenthetical ticker wins first.
  if (parenTicker) {
    const hit = index.find((r) => r.tickerUpper === parenTicker);
    if (hit) {
      return finish(hit.cik10, hit.title, [hit.ticker], "ticker", lowerTierCandidates(index, entity, 5, hit.cik10));
    }
  }
  {
    const upper = entity.toUpperCase();
    const hits = index.filter((r) => r.tickerUpper === upper);
    if (hits.length) {
      return finish(hits[0].cik10, hits[0].title, [hits[0].ticker], "ticker",
        buildAltPool(hits.slice(1), lowerTierCandidates(index, entity, 5, hits[0].cik10)));
    }
  }

  // T4 — exact normalized name, corporate suffixes stripped on both sides.
  const queryVariants = strippedVariants(entity);
  {
    const hits = index.filter((r) => r.variants.some((v) => queryVariants.includes(v)));
    if (hits.length) {
      return finish(hits[0].cik10, hits[0].title, hits[0].ticker ? [hits[0].ticker] : [], "exact_name",
        buildAltPool(hits.slice(1), lowerTierCandidates(index, entity, 5, hits[0].cik10)));
    }
  }

  // Entity search is queried once whenever T1-T4 miss; used by T4b and T6.
  let searchHits = null;
  const getSearch = async () => {
    if (searchHits) return searchHits;
    searchHits = await fetchEntitySearch(entity, deadlineAt);
    return searchHits;
  };

  // T4b — exact suffix-stripped normalized name among SEC entity-search hits.
  {
    const hits = (await getSearch()).filter((h) =>
      strippedVariants(h.name).some((v) => queryVariants.includes(v))
    );
    if (hits.length) {
      const first = hits[0];
      const restAsRecs = hits.slice(1).map((h) => ({ cik10: h.cik10, title: h.name, ticker: null }));
      return finish(first.cik10, first.name, [], "sec_entity_search",
        buildAltPool(restAsRecs, lowerTierCandidates(index, entity, 5, first.cik10)));
    }
  }

  // A.3 — name followed by a trailing upper-case ticker ("NVIDIA Corporation
  // NVDA", "Berkshire Hathaway Inc. BRK.B"). Only reached when the full
  // string did not resolve through the exact tiers above. Accept when the
  // remainder resolves to a registrant whose ticker list carries the token
  // ('.' and '-' treated as equal); else, when the remainder does not
  // resolve at all, accept the ticker if its registrant name starts with the
  // remainder's first word.
  {
    const tm = entity.match(/^(.+\S)\s+([A-Za-z][A-Za-z.\-]{0,5})$/);
    const NOT_A_TICKER = /^(?:INC|CORP|CO|LTD|LLC|LLP|LP|PLC|SA|AG|NV|SE|ADR|ADS|ETF|USA|US|UK|REIT|TRUST|FUND|GROUP|HOLDINGS?)\.?$/;
    if (tm && /[A-Z]/.test(tm[2]) && tm[2] === tm[2].toUpperCase() && !NOT_A_TICKER.test(tm[2])) {
      const rest = tm[1].trim();
      const tok = tm[2];
      const tokNorm = tok.replace(/-/g, ".").toUpperCase();
      const tickerEq = (a) => String(a || "").replace(/-/g, ".").toUpperCase() === tokNorm;
      // The remainder is a probe: its own failure must never fail this entity.
      const restEnt = await resolveEntity(rest, { deadlineAt }).catch(() => null);
      if (restEnt) {
        if ((restEnt.tickers || []).some(tickerEq)) {
          return finish(restEnt.cik10, restEnt.name, restEnt.tickers, restEnt.entityMatch, []);
        }
      } else {
        const firstWord = rest.split(/\s+/)[0].toLowerCase();
        const hitsT = index.filter((r) => tickerEq(r.tickerUpper) && r.title.toLowerCase().startsWith(firstWord));
        if (hitsT.length) {
          return finish(hitsT[0].cik10, hitsT[0].title, hitsT[0].ticker ? [hitsT[0].ticker] : [], "ticker",
            buildAltPool(hitsT.slice(1), [], hitsT[0].cik10));
        }
      }
    }
  }

  // T5 — squashed equality (all non-alphanumerics removed, suffix-stripped).
  const qSquashed = queryVariants.map((v) => v.replace(/[^a-z0-9]+/g, "")).filter(Boolean);
  {
    const hits = index.filter((r) => r.squashedVariants.some((v) => qSquashed.includes(v)));
    if (hits.length) {
      return finish(hits[0].cik10, hits[0].title, hits[0].ticker ? [hits[0].ticker] : [], "normalized_name",
        buildAltPool(hits.slice(1), lowerTierCandidates(index, entity, 6, hits[0].cik10)));
    }
  }

  // T6 — word-boundary prefix: the registrant title STARTS WITH the query
  // (never the reverse — a registrant name that is merely a prefix of a
  // longer query with extra unknown words must not resolve).
  const qBase = queryVariants[queryVariants.length - 1] || normTitle(entity);
  const qSquash = qBase.replace(/[^a-z0-9]+/g, "");
  {
    const hits = index.filter((r) =>
      r.variants.some((v) => qBase.length >= 3 && v.startsWith(qBase + " ")) ||
      r.squashedVariants.some((v) => qSquash.length >= 5 && v.startsWith(qSquash) && v.length > qSquash.length)
    );
    if (hits.length) {
      return finish(hits[0].cik10, hits[0].title, hits[0].ticker ? [hits[0].ticker] : [], "prefix",
        buildAltPool(hits.slice(1), lowerTierCandidates(index, entity, 7, hits[0].cik10)));
    }
    const sh = (await getSearch()).filter((h) => {
      const hv = strippedVariants(h.name);
      return hv.some((v) => qBase.length >= 3 && v.startsWith(qBase + " "));
    });
    if (sh.length) {
      const first = sh[0];
      const rest = sh.slice(1).map((h) => ({ cik10: h.cik10, title: h.name, ticker: null }));
      return finish(first.cik10, first.name, [], "prefix", buildAltPool(rest, []));
    }
  }

  // T7 — all query words appear as whole words in the title, in order.
  {
    const qWords = qBase.split(" ").filter(Boolean);
    const eligible = qWords.length >= 2 || (qWords.length === 1 && qWords[0].length >= 4);
    if (eligible) {
      const inOrder = (titleWords) => {
        let ti = 0;
        for (const qw of qWords) {
          let found = false;
          while (ti < titleWords.length) {
            if (titleWords[ti] === qw) { found = true; ti++; break; }
            ti++;
          }
          if (!found) return false;
        }
        return true;
      };
      const hits = index.filter((r) => inOrder(r.normTitle.split(" ").filter(Boolean)));
      if (hits.length) {
        return finish(hits[0].cik10, hits[0].title, hits[0].ticker ? [hits[0].ticker] : [], "words",
          buildAltPool(hits.slice(1), [], hits[0].cik10));
      }
    }
  }

  // Nothing resolved — caller falls to full-text mention mode.
  return null;
}

function buildAltPool(...lists) {
  const out = [];
  for (const l of lists) for (const r of l || []) out.push(r);
  return out;
}

function buildAlternatives(pool, winnerCik) {
  const seen = new Set([winnerCik]);
  const out = [];
  for (const r of pool) {
    const cik10 = r.cik10 || String(r.cik_str || "").padStart(10, "0");
    if (!cik10 || seen.has(cik10)) continue;
    seen.add(cik10);
    const label = r.ticker || `CIK ${cik10}`;
    out.push(`${r.title || r.name || "Unknown"} (${label})`);
    if (out.length >= 5) break;
  }
  return out;
}

// Candidates from the lower tiers (squashed/prefix/words) for the
// alternatives list — never for resolution once a higher tier has won.
function lowerTierCandidates(index, entity, tier, excludeCik = null) {
  const qv = strippedVariants(entity);
  const qBase = qv[qv.length - 1] || normTitle(entity);
  const qSquash = qBase.replace(/[^a-z0-9]+/g, "");
  const qSqAll = qv.map((v) => v.replace(/[^a-z0-9]+/g, "")).filter(Boolean);
  const pool = new Map();
  for (const r of index) {
    if (r.cik10 === excludeCik) continue;
    let hit = false;
    if (tier <= 5) hit = r.squashedVariants.some((v) => qSqAll.includes(v));
    if (!hit && tier <= 6) {
      hit =
        r.variants.some((v) => qBase.length >= 3 && v.startsWith(qBase + " ")) ||
        r.squashedVariants.some((v) => qSquash.length >= 5 && v.startsWith(qSquash) && v.length > qSquash.length);
    }
    if (!hit && tier <= 7) {
      const qWords = qBase.split(" ").filter(Boolean);
      if (qWords.length >= 2 || (qWords.length === 1 && qWords[0].length >= 4)) {
        const tw = r.normTitle.split(" ").filter(Boolean);
        let ti = 0;
        let ok = true;
        for (const qw of qWords) {
          let found = false;
          while (ti < tw.length) {
            if (tw[ti] === qw) { found = true; ti++; break; }
            ti++;
          }
          if (!found) { ok = false; break; }
        }
        hit = ok;
      }
    }
    if (hit && !pool.has(r.cik10)) pool.set(r.cik10, r);
    if (pool.size >= 8) break;
  }
  return [...pool.values()];
}

// Suffix-stripped normalized name variants, longest first.
function strippedVariants(s) {
  const base = normTitle(s);
  const out = [];
  let cur = base;
  for (let i = 0; i < 5; i++) {
    if (!cur) break;
    out.push(cur);
    const next = cur.replace(CORP_SUFFIX_RE, "").trim();
    if (!next || next === cur) break;
    cur = next;
  }
  return out.filter(Boolean);
}

// Memoized per-payload index over company_tickers rows: normalized titles,
// suffix-stripped variants and squashed forms, in SEC (size) order.
const tickerIndexCache = new WeakMap();
function getTickerIndex(rows) {
  if (tickerIndexCache.has(rows)) return tickerIndexCache.get(rows);
  const index = [];
  for (const row of rows) {
    const cik10 = String(row?.cik_str ?? "").padStart(10, "0");
    if (!cik10 || cik10 === "0000000000") continue;
    const normTitleV = normTitle(row?.title);
    if (!normTitleV) continue;
    const variants = strippedVariants(row?.title || "");
    index.push({
      cik10,
      ticker: row?.ticker || null,
      tickerUpper: String(row?.ticker || "").toUpperCase(),
      title: row?.title || "",
      normTitle: normTitleV,
      variants,
      squashedVariants: variants.map((v) => v.replace(/[^a-z0-9]+/g, "")).filter(Boolean),
    });
  }
  tickerIndexCache.set(rows, index);
  return index;
}

const ENTITY_SEARCH_URL = (q) =>
  `https://efts.sec.gov/LATEST/search-index?keysTyped=${encodeURIComponent(q)}`;

/**
 * SEC entity search (efts keysTyped). Returns [{cik10, name}] in rank order.
 * A malformed payload is an upstream failure — never an empty match list.
 */
export async function fetchEntitySearch(query, deadlineAt) {
  const validate = (d) => {
    const hits = d?.hits?.hits;
    if (!d || typeof d !== "object" || !Array.isArray(hits)) {
      throw httpError(502, "SEC entity search payload is malformed", { status: "unavailable" });
    }
    return d;
  };
  try {
    const { data } = await fetchJson(ENTITY_SEARCH_URL(query), 6 * 3600_000, deadlineAt, validate);
    const out = [];
    for (const h of data.hits.hits) {
      const cik = String(h?._id || "").replace(/^0+/, "") || h?._id;
      const name = h?._source?.entity;
      if (!cik || !name || typeof name !== "string") continue;
      out.push({ cik10: String(cik).padStart(10, "0"), name });
    }
    return out;
  } catch (e) {
    if (e?.http) throw e;
    throw httpError(502, `SEC entity search failed: ${e?.message || e}`, { status: "unavailable" });
  }
}

const FTS_URL = (phrase, startdt, enddt, forms) =>
  `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent('"' + phrase + '"')}` +
  `&dateRange=custom&startdt=${startdt}&enddt=${enddt}` +
  (forms && forms.length ? `&forms=${encodeURIComponent(forms.join(","))}` : "");

/**
 * SEC full-text search mention mode. Returns { total, relation, rows } where
 * rows carry adsh/form/fileDate/displayName/cik/docName. Malformed payload or
 * upstream failure is an unavailable error — never a silent zero.
 */
export async function fetchFullTextMentions(phrase, startdt, enddt, forms, deadlineAt) {
  const validate = (d) => {
    const total = d?.hits?.total?.value;
    const hits = d?.hits?.hits;
    if (!d || typeof d !== "object" || !Number.isInteger(total) || total < 0 || !Array.isArray(hits)) {
      throw httpError(502, "SEC full-text search payload is malformed", { status: "unavailable" });
    }
    return d;
  };
  let data;
  try {
    ({ data } = await fetchJson(FTS_URL(phrase, startdt, enddt, forms), 3600_000, deadlineAt, validate));
  } catch (e) {
    if (e?.http) throw e;
    throw httpError(502, `SEC full-text search failed: ${e?.message || e}`, { status: "unavailable" });
  }
  const rows = [];
  for (const h of data.hits.hits) {
    const s = h?._source || {};
    const id = String(h?._id || "");
    const docName = id.includes(":") ? id.slice(id.indexOf(":") + 1) : null;
    rows.push({
      accessionNumber: s.adsh || null,
      form: s.form || null,
      filingDate: typeof s.file_date === "string" ? s.file_date.slice(0, 10) : null,
      reportDate: typeof s.period_ending === "string" ? s.period_ending.slice(0, 10) : null,
      displayName: Array.isArray(s.display_names) && s.display_names.length ? s.display_names[0] : null,
      cik: Array.isArray(s.ciks) && s.ciks.length ? String(s.ciks[0]) : null,
      docName,
      acceptanceDateTime: null,
      primaryDocument: docName,
      primaryDocDescription: null,
    });
  }
  return { total: data.hits.total.value, relation: data.hits.total.relation || "eq", rows };
}

/**
 * Issuer fiscal evidence: SEC XBRL dei:EntityCommonStockSharesOutstanding
 * carries {accn, fy, fp, form} per periodic report. Returns a map
 * accession -> {fy, fp, form}. Malformed payload = unavailable.
 */
export async function fetchFiscalEvidence(cik10, deadlineAt) {
  const url = `https://data.sec.gov/api/xbrl/companyconcept/CIK${cik10}/dei/EntityCommonStockSharesOutstanding.json`;
  const validate = (d) => {
    if (!d || typeof d !== "object" || !d.units || typeof d.units !== "object") {
      throw httpError(502, "SEC XBRL companyconcept payload is malformed", { status: "unavailable" });
    }
    return d;
  };
  let data;
  try {
    ({ data } = await fetchJson(url, 6 * 3600_000, deadlineAt, validate));
  } catch (e) {
    if (e?.http) throw e;
    if (e?.httpStatus === 404 || /404/.test(String(e?.message))) return new Map();
    throw httpError(502, `SEC XBRL companyconcept fetch failed: ${e?.message || e}`, { status: "unavailable" });
  }
  const byAcc = new Map();
  for (const arr of Object.values(data.units || {})) {
    if (!Array.isArray(arr)) continue;
    for (const x of arr) {
      const accn = x?.accn;
      if (!accn || byAcc.has(accn)) continue;
      if (!Number.isInteger(x?.fy) || typeof x?.fp !== "string") continue;
      byAcc.set(accn, { fy: x.fy, fp: x.fp, form: x.form || null, end: x.end || null });
    }
  }
  return byAcc;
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

// ---------------------------------------------------------------------------
// parsePeriod — tolerant natural-language window + form filter.
// NEVER refuses a non-empty period: anything unrecognized degrades to the
// disclosed default_last_12_months window. Returns:
//   { startDate, endDate, forms, basis, notes, raw,
//     latest, reportPeriodEnd, reportKind, fiscalYear, fiscalQuarter,
//     singleDay, ytd }
// basis is one of: calendar_filing_date, latest, report_period_end,
// report_date, fiscal_year_report_date, fiscal_year_profile_estimate,
// default_last_12_months. (report_date and fiscal_year_profile_estimate are
// chosen downstream in lookupFilings, which has the issuer evidence.)
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
}

function toISO(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return null;
  const dd = Math.min(d, daysInMonth(y, m));
  if (dd < 1) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

function exactISO(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function parseISODate(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return exactISO(Number(m[1]), Number(m[2]), Number(m[3]));
}

function addDaysISO(iso, delta) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return exactISO(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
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

const ORDINALS = { first: 1, second: 2, third: 3, fourth: 4, "1st": 1, "2nd": 2, "3rd": 3, "4th": 4 };

function monthNum(name) {
  return MONTH_INDEX[String(name || "").toLowerCase().replace(/\.$/, "")] || null;
}

/**
 * Parse one date expression. Returns
 *   { kind: 'day'|'month'|'quarter'|'year', start, end, q, year, notes }
 * or null. Invalid calendar days clamp to the last valid day of the month
 * with a note — never a refusal.
 */
export function parseDateExpr(s0) {
  const notes = [];
  const s = String(s0 || "").trim().replace(/\s+/g, " ")
    // decorated calendar years inside ranges: "calendar year 2024", "CY2025"
    .replace(/^(?:calendar\s+year|cy|the\s+year|year)\s*((?:19|20)\d{2})$/i, "$1");
  if (!s) return null;
  let m;

  const clampDay = (y, mo, d, tok) => {
    const ex = exactISO(y, mo, d);
    if (ex) return ex;
    const cl = toISO(y, mo, d);
    if (cl) notes.push(`invalid calendar date '${tok}' clamped to ${cl}`);
    return cl;
  };

  // ISO or slash-ISO: 2023-11-22 / 2023/11/22
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/))) {
    const d = clampDay(Number(m[1]), Number(m[2]), Number(m[3]), m[0]);
    return d ? { kind: "day", start: d, end: d, notes } : null;
  }
  // US or day-first numeric: 11/22/2023 (US order; first number >12 -> D/M)
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    let a = Number(m[1]);
    let b = Number(m[2]);
    const y = Number(m[3]);
    let mo;
    let dd;
    if (a > 12 && b <= 12) { mo = b; dd = a; }
    else { mo = a; dd = b; }
    const d = clampDay(y, mo, dd, m[0]);
    return d ? { kind: "day", start: d, end: d, notes } : null;
  }
  // 22 Nov 2023 / 22nd November 2023
  if ((m = s.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})\\.?,?\\s+((?:19|20)\\d{2})$`, "i")))) {
    const d = clampDay(Number(m[3]), monthNum(m[2]), Number(m[1]), m[0]);
    return d ? { kind: "day", start: d, end: d, notes } : null;
  }
  // Nov 22, 2023 / November 22nd 2023
  if ((m = s.match(new RegExp(`^(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*((?:19|20)\\d{2})$`, "i")))) {
    const d = clampDay(Number(m[3]), monthNum(m[1]), Number(m[2]), m[0]);
    return d ? { kind: "day", start: d, end: d, notes } : null;
  }
  // Month year: November 2023 / Nov 2023
  if ((m = s.match(new RegExp(`^(${MONTH_RE})\\.?\\s+((?:19|20)\\d{2})$`, "i")))) {
    const y = Number(m[2]);
    const mo = monthNum(m[1]);
    return { kind: "month", start: toISO(y, mo, 1), end: toISO(y, mo, daysInMonth(y, mo)), notes };
  }
  // Year month: 2023 November / 2023 Nov
  if ((m = s.match(new RegExp(`^((?:19|20)\\d{2})\\s+(${MONTH_RE})\\.?$`, "i")))) {
    const y = Number(m[1]);
    const mo = monthNum(m[2]);
    return { kind: "month", start: toISO(y, mo, 1), end: toISO(y, mo, daysInMonth(y, mo)), notes };
  }
  // Numeric month/year: 3/2025 (month first; never a range separator)
  if ((m = s.match(/^(\d{1,2})\/((?:19|20)\d{2})$/))) {
    const mo = Number(m[1]);
    const y = Number(m[2]);
    if (mo < 1 || mo > 12) return null;
    return { kind: "month", start: toISO(y, mo, 1), end: toISO(y, mo, daysInMonth(y, mo)), notes };
  }
  // ISO month: 2023-11
  if ((m = s.match(/^(\d{4})-(\d{2})$/))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) return null;
    return { kind: "month", start: toISO(y, mo, 1), end: toISO(y, mo, daysInMonth(y, mo)), notes };
  }
  // Quarter: Q1 2025 / 2025 Q1
  if ((m = s.match(/^q([1-4])\s*(?:of\s+)?((?:19|20)\d{2})$/i)) || (m = s.match(/^((?:19|20)\d{2})\s*q([1-4])$/i))) {
    let q;
    let y;
    if (m.length === 3 && /^q/i.test(m[0])) { q = Number(m[1]); y = Number(m[2]); }
    else { y = Number(m[1]); q = Number(m[2]); }
    const mStart = (q - 1) * 3 + 1;
    return {
      kind: "quarter", q, year: y,
      start: toISO(y, mStart, 1),
      end: toISO(y, mStart + 2, daysInMonth(y, mStart + 2)),
      notes,
    };
  }
  // Bare year
  if ((m = s.match(/^((?:19|20)\d{2})$/))) {
    const y = Number(m[1]);
    return { kind: "year", year: y, start: toISO(y, 1, 1), end: toISO(y, 12, 31), notes };
  }
  return null;
}

/** End-of-expression date for report-period phrases (day->itself, month->last day, etc). */
function endOfExpr(expr) {
  return expr ? expr.end : null;
}

// True when the digit at `offset` sits inside a slash list made only of the
// insider form numbers 3, 4 and 5 ("3/4/5", "4/5") — not inside a date.
function isInsiderSlashList(whole, offset) {
  let a = offset;
  let b = offset;
  while (a > 0 && /[\d/]/.test(whole[a - 1])) a--;
  while (b < whole.length && /[\d/]/.test(whole[b])) b++;
  return /^[345](?:\/[345]){1,2}$/.test(whole.slice(a, b));
}

export function parsePeriod(periodRaw, nowDate = new Date()) {
  const raw = String(periodRaw ?? "").trim();
  const notes = [];
  const extraForms = []; // form-class mappings — not recoverable from raw tokens
  const todayD = exactISO(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, nowDate.getUTCDate()) ||
    exactISO(2026, 1, 1);

  const defaultResult = (extraNote) => {
    const startDate = subYearsISO(todayD, 1);
    const endDate = todayD;
    const note = raw
      ? `Period '${raw}' was not recognized as a date range; showing the last 12 months (${startDate} to ${endDate})`
      : `No period given; showing the last 12 months (${startDate} to ${endDate})`;
    return {
      startDate, endDate, forms: [...new Set([...extractForms(raw).forms, ...extraForms])], basis: "default_last_12_months",
      notes: [...notes, ...(extraNote ? [extraNote] : []), note],
      raw, latest: false, reportPeriodEnd: null, reportKind: null,
      fiscalYear: null, fiscalQuarter: null, singleDay: false,
    };
  };

  if (!raw) return defaultResult(null);

  // 1) Terminal punctuation is sentence decoration, never grammar.
  let s = raw.replace(/[.,;!?]+\s*$/, "").replace(/\s+/g, " ").trim();

  // 1b) Shorthand normalisation (before any form token is read):
  //     "3 months ended ..." is a reporting period, never Form 3;
  //     FY24 / FY'24 -> FY2024; 2025-Q2, 2025Q2, 2Q25, 2Q 2025, Q2'25 -> Q2 2025.
  s = s
    .replace(/\b(3|6|9|12)(?=\s+months\s+end(?:ed|ing)\b)/gi, (d) => ({ 3: "three", 6: "six", 9: "nine", 12: "twelve" })[d])
    .replace(/\bFY\s*'?(\d{2})\b(?![-/])/gi, "FY20$1")
    .replace(/\b((?:19|20)\d{2})-?Q([1-4])\b/gi, "Q$2 $1")
    .replace(/\b([1-4])Q\s?'?((?:19|20)\d{2})\b/gi, "Q$1 $2")
    .replace(/\b([1-4])Q\s?'?(\d{2})\b/gi, "Q$1 20$2")
    .replace(/\bQ([1-4])\s?'(\d{2})\b/gi, "Q$1 20$2");

  // 2) Mask rolling windows BEFORE form tokens: the digit in "last 4 days"
  //    can never be read as Form 4. "last N quarters" = 3N months rolling.
  const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  const rollings = [];
  s = s.replace(
    /\b((?:(?:over|in)\s+the\s+)?(?:last|past|previous|trailing)\s+)?(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(day|days|week|weeks|month|months|year|years|quarter|quarters)\b(?!\s+(?:of|end(?:ed|ing))\b)/gi,
    (mm, prefix, n, unit) => {
      // Without a last/past/previous/trailing prefix, a 4+ digit number is a
      // calendar year ("2024 year", "2025 quarter 2"), never a window length.
      if (!prefix && /^\d{4,}$/.test(n)) return mm;
      rollings.push({ n: /^\d+$/.test(n) ? Number(n) : NUMBER_WORDS[n.toLowerCase()] || 1, unit: unit.toLowerCase().replace(/s$/, "") });
      return " ";
    }
  );
  // Trailing-twelve-months words are exactly the rolling last-12-months window.
  s = s.replace(/\b(?:ttm|ltm|trailing\s+twelve\s+months|trailing\s+12\s+months|trailing\s+year)\b/gi, () => {
    rollings.push({ n: 12, unit: "month" });
    return " ";
  });
  // Year-scoped YTD: current year -> Jan 1..today; a past year -> the full
  // year, disclosed. Bare YTD is unaffected (masked below as today).
  {
    const ym = s.match(/^(?:(?:((?:19|20)\d{2})\s+)?(?:ytd|year[-\s]to[-\s]date)|(?:ytd|year[-\s]to[-\s]date)\s+((?:19|20)\d{2}))$/i);
    const yy = ym && Number(ym[1] || ym[2]);
    if (ym && yy) {
      const cy = Number(todayD.slice(0, 4));
      // finish() is not yet in scope here — build the same shape literally.
      const literal = (startDate, endDate) => ({
        startDate, endDate, forms: [], notes, raw,
        latest: false, reportPeriodEnd: null, reportKind: null,
        fiscalYear: null, fiscalQuarter: null, singleDay: false,
        basis: "calendar_filing_date",
      });
      if (yy === cy) {
        return literal(toISO(yy, 1, 1), todayD);
      }
      if (yy < cy) {
        notes.push(`YTD for past year ${yy} read as the full year ${yy}`);
        return literal(toISO(yy, 1, 1), toISO(yy, 12, 31));
      }
    }
  }
  let ytd = false;
  s = s.replace(/\b(?:ytd|year[-\s]to[-\s]date)\b/gi, () => {
    ytd = true;
    return " ";
  });

  // 3) Form filters: explicit "Form <X>" mentions first (authoritative — ANY
  //    form the caller names is an exact SEC form filter), then bare tokens.
  const forms = [];
  s = s.replace(FORM_WORD_RE, (mm, tok) => {
    forms.push(canonicalForm(tok));
    return " ";
  });
  s = s.replace(FORM_RE, (mm, ...args) => {
    const offset = args[args.length - 2];
    const whole = args[args.length - 1];
    // A bare 3/4/5 immediately after a month name is the day of a natural
    // date ("March 4, 2025"), never a form filter.
    if (/^[345]$/.test(mm)) {
      const before = whole.slice(Math.max(0, offset - 14), offset);
      if (new RegExp(`(?:${MONTH_RE})\\.?\\s*$`, "i").test(before)) return mm;
      const after = whole.slice(offset + mm.length, offset + mm.length + 8);
      if (/^\s*\/\d/.test(after) || /\d?\/$/.test(before.replace(/\s+$/, ""))) {
        // "3/4/5" (only insider form numbers) is a form list; any other
        // slash-adjacent digit belongs to a date ("3/2025", "3/4/2025").
        if (!isInsiderSlashList(whole, offset)) return mm;
      }
    }
    forms.push(canonicalForm(mm));
    return " ";
  });
  // B.7 — form-class words apply only when no explicit form token was found:
  // they add the mapped form filter and are removed so the rest parses
  // normally. Longest phrases first so "annual report" beats bare "annual".
  if (!forms.length) {
    const CLASS_MAP = [
      [/\bannual\s+(?:reports?|filings?)\b/i, ["10-K", "20-F", "40-F"], "annual report"],
      [/\bannual\b/i, ["10-K", "20-F", "40-F"], "annual"],
      [/\bquarterly\s+(?:reports?|filings?)\b/i, ["10-Q"], "quarterly report"],
      [/\bquarterly\b/i, ["10-Q"], "quarterly"],
      [/\bcurrent\s+reports?\b/i, ["8-K", "6-K"], "current report"],
      [/\bproxy\s+statements?\b/i, ["DEF 14A"], "proxy statement"],
      [/\bproxy\b/i, ["DEF 14A"], "proxy"],
      [/\binsider\s+(?:transactions?|trading|filings?|forms?)\b/i, ["3", "4", "5"], "insider filings"],
    ];
    for (const [re, mapped, label] of CLASS_MAP) {
      const cm = s.match(re);
      if (cm) {
        forms.push(...mapped);
        extraForms.push(...mapped);
        notes.push(`'${cm[0]}' read as forms ${mapped.join(", ")}`);
        s = s.replace(re, " ");
        break;
      }
    }
  }
  const formFilter = [...new Set(forms)];

  // B.2 — form-list connectors: with at least one form extracted, leftover
  // list punctuation and connector words at the boundaries are filler, never
  // grammar. Mid-string words are untouched, so "between X and Y" and
  // "X and Y" ranges survive — the peeling only ever eats the edges.
  if (formFilter.length) {
    s = s.replace(/[,;&+()]/g, " ")
      .replace(/(?:^|\s)\/|\/(?=\s|$)/g, " ") // "10-K/10-Q" list slashes — never digit-flanked date slashes
      .replace(/\s+/g, " ").trim();
    const LEAD_CONN = /^(?:(?:and|or|plus|both|all|any|forms|form\s+types)(?:\s+|$))/i;
    const TAIL_CONN = /(?:\s+|^)(?:and|or|plus|both|all|any|forms|form\s+types)$/i;
    for (;;) {
      const next = s.replace(LEAD_CONN, "").replace(TAIL_CONN, "").trim();
      if (next === s) break;
      s = next;
    }
  }

  // Recency words are checked on the pre-peel string as well: the tail
  // filler strip would otherwise eat the "filing" in "last filing".
  const prePeel = s.replace(/\s+/g, " ").trim();

  // 4) Peel filler words left around removed forms/windows, iteratively.
  s = s.replace(/\s+/g, " ").trim();
  const LEAD_FILLER = /^(?:(?:in|during|for|of|the|on|between|and|filings?|reports?|edgar|sec|calendar\s+year|cy)(?:\s+|$))/i;
  const TAIL_FILLER = /(?:\s+|^)(?:in|during|for|of|on|filings?|reports?)$/i;
  for (;;) {
    const next = s.replace(LEAD_FILLER, "").replace(TAIL_FILLER, "").trim();
    if (next === s) break;
    s = next;
  }

  const finish = (obj) => ({
    forms: formFilter, notes, raw,
    latest: false, reportPeriodEnd: null, reportKind: null,
    fiscalYear: null, fiscalQuarter: null, singleDay: false,
    basis: "calendar_filing_date",
    ...obj,
  });

  const rollingActive = rollings.length + (ytd ? 1 : 0) > 0;
  // A rolling window combined with an absolute-date remainder is an internal
  // conflict — degrade to the disclosed default, never pick one silently.
  if (rollingActive && s !== "") return defaultResult("conflicting windows: rolling window combined with absolute dates");

  // --- recency words -------------------------------------------------------
  // B.8 — "last fiscal year/quarter" reads as the most recently filed
  // annual/quarterly report, not a calendar window. ("last year"/"last
  // quarter" without the word "fiscal" keep their calendar meaning below.)
  if (!rollingActive) {
    const fm = s.match(/^(?:the\s+)?(?:last|latest|most\s+recent|current|previous)\s+fiscal\s+(year|quarter)$/i);
    if (fm) {
      const annual = fm[1].toLowerCase() === "year";
      const mapped = annual ? ["10-K", "20-F", "40-F"] : ["10-Q"];
      const useForms = formFilter.length ? formFilter : mapped;
      if (!formFilter.length) notes.push(annual ? "read as the most recently filed annual report" : "read as the most recently filed quarterly report");
      return finish({
        startDate: subYearsISO(todayD, 1), endDate: todayD, basis: "latest", latest: true,
        forms: useForms,
      });
    }
  }
  const RECENCY_RE = /^(?:latest|newest|most\s+recent(?:\s+filing)?|last\s+filing|current|most\s+recently\s+filed)$/i;
  if ((RECENCY_RE.test(s || "") || RECENCY_RE.test(prePeel || "")) && !rollingActive) {
    return finish({ startDate: subYearsISO(todayD, 1), endDate: todayD, basis: "latest", latest: true });
  }
  // B.3 — a recency word plus a form filter: "last 10-K" == "latest 10-K".
  if (formFilter.length && !rollingActive) {
    const REC_FORM_RE = /^(?:the\s+)?(?:last|latest|newest|most\s+recent|current|previous)$/i;
    if (REC_FORM_RE.test(s || "") || REC_FORM_RE.test(prePeel || "")) {
      return finish({ startDate: subYearsISO(todayD, 1), endDate: todayD, basis: "latest", latest: true });
    }
  }

  // --- reporting-period phrases -------------------------------------------
  {
    const body = s;
    const tryKind = (re, rk) => {
      const pm = body.match(re);
      if (!pm) return undefined;
      const dateText = pm[1].replace(/[.,;!?]+\s*$/, "").trim();
      const expr = parseDateExpr(dateText);
      if (!expr) return null; // recognized phrase, unrecognized date
      notes.push(...(expr.notes || []));
      const date = endOfExpr(expr);
      return finish({
        startDate: date, endDate: date,
        basis: "report_period_end", reportPeriodEnd: date, reportKind: rk,
      });
    };
    const attempts = [
      [/^(?:fiscal\s+year|year)\s+end(?:ed|ing)\s+(.+)$/i, "annual"],
      [/^fye\.?\s+(.+)$/i, "annual"],
      [/^quarter\s+end(?:ed|ing)\s+(.+)$/i, "quarter"],
      [/^period\s+end(?:ed|ing)\s+(.+)$/i, "period"],
      [/^(?:the\s+)?three\s+months\s+end(?:ed|ing)\s+(.+)$/i, "quarter"],
      [/^(?:the\s+)?twelve\s+months\s+end(?:ed|ing)\s+(.+)$/i, "annual"],
      [/^(?:the\s+)?(?:six|nine)\s+months\s+end(?:ed|ing)\s+(.+)$/i, "period"],
    ];
    for (const [re, rk] of attempts) {
      const r = tryKind(re, rk);
      if (r === null) return defaultResult("reporting-period phrase with an unrecognized date");
      if (r) return r;
    }
  }

  // --- fiscal years ---------------------------------------------------------
  {
    let m = s.match(/^(?:fy\s?|fiscal\s+(?:year\s+)?)((?:19|20)\d{2})(?:\s+q([1-4]))?$/i);
    let fy = null;
    let fq = null;
    if (m) {
      fy = Number(m[1]);
      fq = m[2] ? Number(m[2]) : null;
    } else if ((m = s.match(/^q([1-4])\s+(?:of\s+)?(?:fy\s?|fiscal\s+(?:year\s+)?)((?:19|20)\d{2})$/i))) {
      fq = Number(m[1]);
      fy = Number(m[2]);
    }
    if (fy != null) {
      return finish({
        startDate: null, endDate: null,
        basis: "fiscal_year_report_date", fiscalYear: fy, fiscalQuarter: fq,
      });
    }
  }

  // --- decorated calendar years: CY2025, calendar 2025, full year 2025, ... --
  {
    const m = s.match(/^(?:(?:cy|calendar(?:\s+year)?|year|the\s+year|in\s+the\s+year|full\s+year)\s+|cy)((?:19|20)\d{2})$/i);
    if (m) {
      const y = Number(m[1]);
      return finish({ startDate: toISO(y, 1, 1), endDate: toISO(y, 12, 31) });
    }
  }

  // --- quarter spans and first-N quarters: Q1-Q3 2025, first three quarters of 2025
  {
    let m = s.match(/^q([1-4])\s*(?:[-–—]|to)\s*q([1-4])\s+((?:19|20)\d{2})$/i);
    if (m) {
      const qa = Number(m[1]);
      const qb = Number(m[2]);
      const y = Number(m[3]);
      const mStart = (qa - 1) * 3 + 1;
      const mEnd = (qb - 1) * 3 + 3;
      return finish({ startDate: toISO(y, mStart, 1), endDate: toISO(y, mEnd, daysInMonth(y, mEnd)) });
    }
    m = s.match(/^first\s+(two|three)\s+quarters\s+of\s+((?:19|20)\d{2})$/i);
    if (m) {
      const qb = m[1].toLowerCase() === "two" ? 2 : 3;
      const y = Number(m[2]);
      const mEnd = (qb - 1) * 3 + 3;
      return finish({ startDate: toISO(y, 1, 1), endDate: toISO(y, mEnd, daysInMonth(y, mEnd)) });
    }
  }

  // --- month ranges sharing one year: Jan-Mar 2025, January to March 2025 ----
  {
    const m = s.match(new RegExp(`^(${MONTH_RE})\\.?\\s*(?:[-–—]|to)\\s*(${MONTH_RE})\\.?,?\\s+((?:19|20)\\d{2})$`, "i"));
    if (m) {
      const y = Number(m[3]);
      const ma = monthNum(m[1]);
      const mb = monthNum(m[2]);
      if (ma && mb) {
        return finish({ startDate: toISO(y, ma, 1), endDate: toISO(y, mb, daysInMonth(y, mb)) });
      }
    }
  }

  // --- halves ---------------------------------------------------------------
  {
    let m = s.match(/^h([12])\s*((?:19|20)\d{2})$/i) || s.match(/^((?:19|20)\d{2})\s*h([12])$/i) || s.match(/^([12])h\s*((?:19|20)\d{2})$/i);
    let half = null;
    let y = null;
    if (m) {
      if (/^h/i.test(m[0])) { half = Number(m[1]); y = Number(m[2]); }
      else if (/^\dh/i.test(m[0])) { half = Number(m[1]); y = Number(m[2]); }
      else { y = Number(m[1]); half = Number(m[2]); }
    } else if ((m = s.match(/^(first|second)\s+half(?:\s+of)?\s+((?:19|20)\d{2})$/i))) {
      half = m[1].toLowerCase() === "first" ? 1 : 2;
      y = Number(m[2]);
    }
    if (half != null) {
      const startM = half === 1 ? 1 : 7;
      return finish({
        startDate: toISO(y, startM, 1),
        endDate: toISO(y, startM + 5, daysInMonth(y, startM + 5)),
      });
    }
  }

  // --- ordinal quarters -----------------------------------------------------
  {
    const m = s.match(/^(first|second|third|fourth|1st|2nd|3rd|4th)\s+quarter(?:\s+of)?\s+((?:19|20)\d{2})$/i);
    if (m) {
      const q = ORDINALS[m[1].toLowerCase()];
      const y = Number(m[2]);
      const mStart = (q - 1) * 3 + 1;
      return finish({ startDate: toISO(y, mStart, 1), endDate: toISO(y, mStart + 2, daysInMonth(y, mStart + 2)) });
    }
  }

  // --- today / yesterday ------------------------------------------------------
  if (/^today$/i.test(s)) {
    return finish({ startDate: todayD, endDate: todayD, singleDay: true });
  }
  if (/^yesterday$/i.test(s)) {
    const yd = addDaysISO(todayD, -1);
    return finish({ startDate: yd, endDate: yd, singleDay: true });
  }

  // --- this/last/past calendar units ----------------------------------------
  {
    const m = s.match(/^(this|last|previous|past)\s+(week|month|quarter|year)$/i);
    if (m) {
      const which = m[1].toLowerCase();
      const unit = m[2].toLowerCase();
      const [ty, tm, td] = todayD.split("-").map(Number);
      const qStartM = Math.floor((tm - 1) / 3) * 3 + 1;
      if (which === "this") {
        let startDate = todayD;
        if (unit === "week") startDate = addDaysISO(todayD, -6);
        else if (unit === "month") startDate = toISO(ty, tm, 1);
        else if (unit === "quarter") startDate = toISO(ty, qStartM, 1);
        else startDate = toISO(ty, 1, 1);
        return finish({ startDate, endDate: todayD });
      }
      if (which === "past") {
        // Rolling past units.
        const startDate = unit === "week" ? addDaysISO(todayD, -7)
          : unit === "month" ? subMonthsISO(todayD, 1)
          : unit === "quarter" ? subMonthsISO(todayD, 3)
          : subYearsISO(todayD, 1);
        return finish({ startDate, endDate: todayD });
      }
      // last/previous: week is a 7-day rolling window; month/quarter/year are
      // the previous full calendar unit.
      if (unit === "week") {
        return finish({ startDate: addDaysISO(todayD, -7), endDate: todayD });
      }
      if (unit === "month") {
        const pm = subMonthsISO(toISO(ty, tm, 1), 1);
        const [py, pmth] = pm.split("-").map(Number);
        return finish({ startDate: toISO(py, pmth, 1), endDate: toISO(py, pmth, daysInMonth(py, pmth)) });
      }
      if (unit === "quarter") {
        let pq = qStartM - 3;
        let py = ty;
        if (pq < 1) { pq = 10; py = ty - 1; }
        return finish({ startDate: toISO(py, pq, 1), endDate: toISO(py, pq + 2, daysInMonth(py, pq + 2)) });
      }
      return finish({ startDate: toISO(ty - 1, 1, 1), endDate: toISO(ty - 1, 12, 31) });
    }
  }

  // --- all-time words ---------------------------------------------------------
  if (/^(?:all|all[-\s]time|ever|to\s+date|historical|everything|since\s+ipo|since\s+inception|since\s+listing|lifetime|entire\s+history|all\s+filings|full\s+history)$/i.test(s)) {
    return finish({ startDate: "1993-01-01", endDate: todayD });
  }

  // --- ranges ----------------------------------------------------------------
  {
    // year-year compact form: 2023-2024
    let m = s.match(/^((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})$/);
    if (m) {
      return finish({ startDate: toISO(Number(m[1]), 1, 1), endDate: toISO(Number(m[2]), 12, 31) });
    }
    // general range: <expr> to|through|until|-|– <expr>
    const sep = s.match(/^(.+?)\s+(to|through|until|till|thru|and|–|—|-)\s+(.+)$/i);
    if (sep) {
      const a = parseDateExpr(sep[1].replace(/^from\s+/i, ""));
      const b = parseDateExpr(sep[3]);
      if (a && b) {
        notes.push(...(a.notes || []), ...(b.notes || []));
        const startDate = a.start;
        const endDate = b.end;
        if (startDate <= endDate) return finish({ startDate, endDate });
        return finish({ startDate: endDate, endDate: startDate, notes: [...notes, "inverted range normalized"] });
      }
    }
    // slash-date ranges joined by a bare hyphen: 01/01/2025-12/31/2025
    const sdh = s.match(/^(\d{1,2}\/\d{1,2}\/\d{4})\s*[-–—]\s*(\d{1,2}\/\d{1,2}\/\d{4})$/);
    if (sdh) {
      const a = parseDateExpr(sdh[1]);
      const b = parseDateExpr(sdh[2]);
      if (a && b) {
        notes.push(...(a.notes || []), ...(b.notes || []));
        const startDate = a.start;
        const endDate = b.end;
        if (startDate <= endDate) return finish({ startDate, endDate });
        return finish({ startDate: endDate, endDate: startDate, notes: [...notes, "inverted range normalized"] });
      }
    }
    // dotted/ellipsis separators: 2023-01-01..2023-12-31, 2022..2024
    const dots = s.match(/^(.+?)\s*(?:\.{2,3}|…)\s*(.+)$/);
    if (dots) {
      const a = parseDateExpr(dots[1]);
      const b = parseDateExpr(dots[2]);
      if (a && b) {
        notes.push(...(a.notes || []), ...(b.notes || []));
        const startDate = a.start;
        const endDate = b.end;
        if (startDate <= endDate) return finish({ startDate, endDate });
        return finish({ startDate: endDate, endDate: startDate, notes: [...notes, "inverted range normalized"] });
      }
    }
    // slash separator: 2023-01-01/2023-12-31 — but a single date containing
    // slashes (11/22/2023, 2023/11/22, 3/2025) is never split.
    if (s.includes("/") && !parseDateExpr(s)) {
      const sl = s.match(/^([^/]+?)\s*\/\s*([^/]+)$/);
      if (sl) {
        const a = parseDateExpr(sl[1]);
        const b = parseDateExpr(sl[2]);
        if (a && b) {
          notes.push(...(a.notes || []), ...(b.notes || []));
          const startDate = a.start;
          const endDate = b.end;
          if (startDate <= endDate) return finish({ startDate, endDate });
          return finish({ startDate: endDate, endDate: startDate, notes: [...notes, "inverted range normalized"] });
        }
      }
    }
  }


  // --- as of / as at: the 12 months ending on that date ----------------------
  {
    const m = s.match(/^as\s+(?:of|at)\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[1].replace(/[.,;!?]+\s*$/, "").trim());
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      const endDate = expr.end;
      notes.push(`interpreted 'as of ${m[1].trim()}' as the 12 months ending ${endDate}`);
      return finish({ startDate: subYearsISO(endDate, 1), endDate });
    }
  }

  // --- week of / week ending / month of ---------------------------------------
  {
    let m = s.match(/^week\s+of\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[1].replace(/[.,;!?]+\s*$/, "").trim());
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      return finish({ startDate: expr.start, endDate: addDaysISO(expr.start, 6) });
    }
    m = s.match(/^week\s+ending\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[1].replace(/[.,;!?]+\s*$/, "").trim());
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      return finish({ startDate: addDaysISO(expr.end, -6), endDate: expr.end });
    }
    m = s.match(/^month\s+of\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[1].replace(/[.,;!?]+\s*$/, "").trim());
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      return finish({ startDate: expr.start, endDate: expr.end });
    }
  }

  // --- since / after / from -------------------------------------------------
  {
    const m = s.match(/^(since|after|from)\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[2]);
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      const startDate = m[1].toLowerCase() === "after" ? addDaysISO(expr.end, 1) : expr.start;
      return finish({ startDate, endDate: todayD });
    }
  }

  // --- before / until / through / up to (open-ended past) -------------------
  {
    const m = s.match(/^(before|until|through|up\s+to|thru)\s+(.+)$/i);
    if (m) {
      const expr = parseDateExpr(m[2]);
      if (!expr) return defaultResult(`unrecognized date in '${m[0]}'`);
      notes.push(...(expr.notes || []));
      const kw = m[1].toLowerCase();
      const endDate = kw === "before" ? addDaysISO(expr.start, -1) : expr.end;
      return finish({ startDate: "1993-01-01", endDate });
    }
  }

  // --- rolling consumed the whole string --------------------------------------
  if (rollingActive && s === "") {
    if (ytd) {
      return finish({ startDate: toISO(Number(todayD.slice(0, 4)), 1, 1), endDate: todayD });
    }
    const { n, unit } = rollings[0];
    let startDate;
    if (unit === "day") startDate = addDaysISO(todayD, -n);
    else if (unit === "week") startDate = addDaysISO(todayD, -7 * n);
    else if (unit === "month") startDate = subMonthsISO(todayD, n);
    else if (unit === "quarter") startDate = subMonthsISO(todayD, 3 * n);
    else startDate = subYearsISO(todayD, n);
    return finish({ startDate, endDate: todayD });
  }

  // --- single date expression consuming the whole remainder --------------------
  {
    const expr = parseDateExpr(s);
    if (expr) {
      notes.push(...(expr.notes || []));
      return finish({
        startDate: expr.start, endDate: expr.end,
        singleDay: expr.kind === "day",
      });
    }
  }

  // --- exactly two ISO dates with any separator ("[2025-01-01, 2025-12-31]",
  //     "start=2025-01-01 end=2025-12-31", ISO datetimes) -----------------------
  if (!rollingActive) {
    const isoAll = [...raw.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?![\d-])/g)]
      .map((m) => exactISO(Number(m[1]), Number(m[2]), Number(m[3])))
      .filter(Boolean);
    const uniq = [...new Set(isoAll)].sort();
    if (uniq.length === 2) {
      notes.push(`read the two ISO dates in '${raw}' as the range ${uniq[0]} to ${uniq[1]}`);
      return finish({ startDate: uniq[0], endDate: uniq[1] });
    }
  }

  // --- anything else: disclosed 12-month default --------------------------------
  return defaultResult(null);
}

// Standalone form extraction for the default path (does not disturb the main
// parse — same rules, same order).
function extractForms(text) {
  let s = String(text || "");
  const forms = [];
  s = s.replace(FORM_WORD_RE, (mm, tok) => {
    forms.push(canonicalForm(tok));
    return " ";
  });
  s = s.replace(FORM_RE, (mm, ...args) => {
    const offset = args[args.length - 2];
    const whole = args[args.length - 1];
    if (/^[345]$/.test(mm)) {
      const before = whole.slice(Math.max(0, offset - 14), offset);
      if (new RegExp(`(?:${MONTH_RE})\\.?\\s*$`, "i").test(before)) return mm;
      const after = whole.slice(offset + mm.length, offset + mm.length + 8);
      if (/^\s*\/\d/.test(after) || /\d?\/$/.test(before.replace(/\s+$/, ""))) {
        // "3/4/5" (only insider form numbers) is a form list; any other
        // slash-adjacent digit belongs to a date ("3/2025", "3/4/2025").
        if (!isInsiderSlashList(whole, offset)) return mm;
      }
    }
    forms.push(canonicalForm(mm));
    return " ";
  });
  return { forms: [...new Set(forms)] };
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
    const desc = f.primaryDocDescription || "";
    const descPart = desc && desc !== f.form ? ` — ${desc}` : "";
    const periodPart = f.reportDate ? `period ${f.reportDate}, ` : "";
    return `${f.form}${descPart} filed ${f.filingDate} (${periodPart}accession ${f.accessionNumber})`;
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
// Three outcome classes: answered (verified/verified_zero), or a thrown
// error only for missing entities and upstream outages. Every well-formed
// entity+period pair produces a truthful, explicitly-labelled answer.
// ---------------------------------------------------------------------------

const ANNUAL_FORMS = ["10-K", "10-KT", "20-F", "40-F"];
const QUARTER_FORMS = ["10-Q", "10-QT"];

function rowsReportDate(row) {
  return row.reportDate && /^\d{4}-\d{2}-\d{2}$/.test(row.reportDate) ? row.reportDate : null;
}

/** Dedupe-by-accession newest-first selection over arbitrary predicates. */
function selectRows(rows, pred) {
  const byAcc = new Map();
  for (const f of rows) {
    if (!f?.accessionNumber) continue;
    if (!pred(f)) continue;
    const prev = byAcc.get(f.accessionNumber);
    if (!prev || String(f.acceptanceDateTime || "") > String(prev.acceptanceDateTime || "")) {
      byAcc.set(f.accessionNumber, f);
    }
  }
  return [...byAcc.values()].sort((a, b) => {
    if (a.filingDate !== b.filingDate) return String(a.filingDate) < String(b.filingDate) ? 1 : -1;
    const aa = String(a.acceptanceDateTime || "");
    const bb = String(b.acceptanceDateTime || "");
    return aa < bb ? 1 : aa > bb ? -1 : 0;
  });
}

export async function lookupFilings(entityRaw, periodRaw, { limit = 50, deadlineAt = Date.now() + DEADLINE_MS } = {}) {
  const asOf = new Date().toISOString();
  const period = parsePeriod(periodRaw);
  const notes = [...(period.notes || [])];

  const ent = await resolveEntity(entityRaw, { deadlineAt });

  // ------------------------------------------------------------------
  // Full-text mention mode: the entity is not an SEC registrant on file.
  // ------------------------------------------------------------------
  if (!ent) {
    return lookupFullText(entityRaw, period, notes, { limit, deadlineAt, asOf, periodRaw });
  }

  const { cik10, name, tickers, forms: entityForms } = ent;
  if (Array.isArray(ent.notes)) notes.push(...ent.notes.filter((n) => n && !notes.includes(n)));

  // Entity-form and period-form filters that differ are a UNION, disclosed.
  let unionNote = null;
  if (
    entityForms.length && period.forms.length &&
    (entityForms.some((f) => !period.forms.includes(f)) || period.forms.some((f) => !entityForms.includes(f)))
  ) {
    unionNote = `form filters from the entity (${entityForms.join(", ")}) and period (${period.forms.join(", ")}) differ; results match ANY of them (union)`;
    notes.push(unionNote);
  }
  const forms = [...new Set([...period.forms, ...entityForms])];

  const { raw: subRaw, cacheAgeSec: subAge } = await fetchSubmissions(cik10, deadlineAt);
  const recentRows = filingsFromRecent(subRaw?.filings?.recent);
  const files = Array.isArray(subRaw?.filings?.files) ? subRaw.filings.files : [];
  const fiscalYearEndProfile = subRaw?.fiscalYearEnd || null;

  // ------------------------------------------------------------------
  // Archive traversal helper: every manifest archive whose [filingFrom,
  // filingTo] overlaps the filing-date window is fetched exactly once.
  // Any fetch/validation failure is a hard error — never a partial count.
  // ------------------------------------------------------------------
  let allRows = [...recentRows];
  let historyFilesFetched = 0;
  let maxCacheAge = subAge;
  const fetchedNames = new Set();
  const ensureArchives = async (winStart, winEnd) => {
    for (const f of files) {
      const from = f?.filingFrom;
      const to = f?.filingTo;
      const overlaps = (!from || from <= winEnd) && (!to || to >= winStart);
      if (!overlaps || fetchedNames.has(f?.name)) continue;
      if (!f?.name) {
        throw httpError(502, "SEC submissions manifest lists an overlapping archive file with no name", {
          status: "unavailable",
        });
      }
      if (Date.now() >= deadlineAt) throw deadlineError();
      fetchedNames.add(f.name);
      let arch;
      let archAge;
      try {
        ({ data: arch, cacheAgeSec: archAge } = await fetchJson(
          ARCHIVE_URL(f.name),
          SUBMISSIONS_TTL_MS,
          deadlineAt,
          (candidate) => {
            const rows = rowsFromArchiveJson(candidate, f.name);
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
      allRows = allRows.concat(rowsFromArchiveJson(arch, f.name));
    }
  };

  const todayD = asOf.slice(0, 10);

  // ------------------------------------------------------------------
  // Basis-specific window + selection.
  // ------------------------------------------------------------------
  let startDate = period.startDate;
  let endDate = period.endDate;
  let periodBasis = period.basis;
  let matched = null;
  let trailing12mCount = null;
  let confidence = null;

  if (periodBasis === "latest") {
    // The single newest matching filing. Look in the trailing 12 months
    // first; only registrants with nothing recent need full history.
    const winStart = subYearsISO(todayD, 1);
    await ensureArchives(winStart, todayD);
    const inYear = selectRows(allRows, (f) =>
      f.filingDate >= winStart && f.filingDate <= todayD &&
      (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
    );
    trailing12mCount = inYear.length;
    if (inYear.length) {
      matched = [inYear[0]];
    } else {
      await ensureArchives("1993-01-01", todayD);
      const ever = selectRows(allRows, (f) =>
        f.filingDate <= todayD && (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
      );
      matched = ever.length ? [ever[0]] : [];
    }
    if (matched.length) {
      startDate = endDate = matched[0].filingDate;
      notes.push(`newest matching filing is a ${matched[0].form} filed ${matched[0].filingDate}; ${trailing12mCount} matching filing(s) in the trailing 12 months`);
    } else {
      startDate = endDate = todayD;
      notes.push("no matching filing found in the registrant's SEC history");
    }
  } else if (periodBasis === "report_period_end") {
    const date = period.reportPeriodEnd;
    startDate = endDate = date;
    await ensureArchives(date, addDaysISO(date, 400));
    // Periodic-report form restriction when the caller gave no form filter.
    let restrict = forms;
    if (!restrict.length) {
      restrict = period.reportKind === "annual" ? ANNUAL_FORMS
        : period.reportKind === "quarter" ? QUARTER_FORMS
        : [...ANNUAL_FORMS, ...QUARTER_FORMS];
      notes.push(`no form filter given; restricted to periodic-report forms (${restrict.join(", ")})`);
    }
    matched = selectRows(allRows, (f) =>
      rowsReportDate(f) === date && restrict.some((flt) => formMatches(f.form, flt))
    );
  } else if (periodBasis === "fiscal_year_report_date") {
    const Y = period.fiscalYear;
    const xbrl = await fetchFiscalEvidence(cik10, deadlineAt);
    // Round 1: generous filing-date window so the periodic reports of
    // fiscal year Y are in scope wherever their reportDate lands.
    await ensureArchives(`${Y - 1}-01-01`, `${Y + 1}-12-31` < todayD ? `${Y + 1}-12-31` : todayD);
    const rowByAcc = new Map();
    for (const r of allRows) if (r?.accessionNumber && !rowByAcc.has(r.accessionNumber)) rowByAcc.set(r.accessionNumber, r);

    const annualAcc = [...xbrl.entries()].filter(([, v]) => v.fy === Y && v.fp === "FY").map(([a]) => a);
    const prevAnnualAcc = [...xbrl.entries()].filter(([, v]) => v.fy === Y - 1 && v.fp === "FY").map(([a]) => a);
    const annualRow = annualAcc.map((a) => rowByAcc.get(a)).find(Boolean);
    const prevRow = prevAnnualAcc.map((a) => rowByAcc.get(a)).find(Boolean);

    if (annualRow) {
      endDate = rowsReportDate(annualRow) || annualRow.filingDate;
      if (prevRow) {
        const prevEnd = rowsReportDate(prevRow) || prevRow.filingDate;
        startDate = addDaysISO(prevEnd, 1);
      } else {
        startDate = addDaysISO(subYearsISO(endDate, 1), 1);
        notes.push(`no XBRL annual report for fiscal ${Y - 1}; fiscal-year start estimated as one year before the end plus one day`);
      }
      // Round 2: the authoritative report-date window decides which archives
      // must overlap: filings for this fiscal year file up to ~400d late.
      await ensureArchives(startDate, addDaysISO(endDate, 400) < todayD ? addDaysISO(endDate, 400) : todayD);
      if (period.fiscalQuarter != null) {
        const fpWanted = period.fiscalQuarter === 4 ? ["FY"] : [`Q${period.fiscalQuarter}`];
        const accSet = new Set(
          [...xbrl.entries()].filter(([, v]) => v.fy === Y && fpWanted.includes(v.fp)).map(([a]) => a)
        );
        matched = selectRows(allRows, (f) =>
          accSet.has(f.accessionNumber) &&
          (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
        );
        notes.push(`fiscal Q${period.fiscalQuarter} reports identified by SEC XBRL fy=${Y} fp=${fpWanted.join("/")}`);
      } else {
        matched = selectRows(allRows, (f) => {
          const rd = rowsReportDate(f) || f.filingDate;
          return rd >= startDate && rd <= endDate &&
            (!forms.length || forms.some((flt) => formMatches(f.form, flt)));
        });
      }
    } else if (fiscalYearEndProfile) {
      // Profile fallback: window (FYE(Y-1)+7d, FYE(Y)+7d] on report dates.
      const winOk = /^\d{4}$/.test(String(fiscalYearEndProfile).trim());
      if (winOk) {
        periodBasis = "fiscal_year_profile_estimate";
        const mmdd = fiscalYearEndProfile;
        const mm = Number(mmdd.slice(0, 2));
        const dd = Number(mmdd.slice(2, 4));
        const fyeCur = toISO(Y, mm, Math.min(dd, daysInMonth(Y, mm)));
        const fyePrev = toISO(Y - 1, mm, Math.min(dd, daysInMonth(Y - 1, mm)));
        startDate = addDaysISO(fyePrev, 8);
        endDate = addDaysISO(fyeCur, 7);
        await ensureArchives(startDate, addDaysISO(endDate, 400) < todayD ? addDaysISO(endDate, 400) : todayD);
        notes.push(`no SEC XBRL annual report found for fiscal ${Y}; fiscal-year window estimated from the issuer profile fiscalYearEnd ${mmdd} — this is an estimate`);
        confidence = 0.7;
        const winLenDays = Math.round((new Date(endDate) - new Date(startDate)) / 86400000);
        if (period.fiscalQuarter != null) {
          const qLen = Math.floor(winLenDays / 4);
          const qs = addDaysISO(startDate, (period.fiscalQuarter - 1) * qLen);
          const qe = period.fiscalQuarter === 4 ? endDate : addDaysISO(qs, qLen - 1);
          matched = selectRows(allRows, (f) => {
            const rd = rowsReportDate(f) || f.filingDate;
            return rd >= qs && rd <= qe && (!forms.length || forms.some((flt) => formMatches(f.form, flt)));
          });
        } else {
          matched = selectRows(allRows, (f) => {
            const rd = rowsReportDate(f) || f.filingDate;
            return rd >= startDate && rd <= endDate &&
              (!forms.length || forms.some((flt) => formMatches(f.form, flt)));
          });
        }
      } else {
        periodBasis = "default_last_12_months";
        startDate = subYearsISO(todayD, 1);
        endDate = todayD;
        await ensureArchives(startDate, todayD);
        matched = selectRows(allRows, (f) =>
          f.filingDate >= startDate && f.filingDate <= endDate &&
          (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
        );
        notes.push(`fiscal year ${Y} could not be determined for this issuer; showing the last 12 months (${startDate} to ${endDate})`);
        confidence = 0.5;
      }
    } else {
      periodBasis = "default_last_12_months";
      startDate = subYearsISO(todayD, 1);
      endDate = todayD;
      await ensureArchives(startDate, todayD);
      matched = selectRows(allRows, (f) =>
        f.filingDate >= startDate && f.filingDate <= endDate &&
        (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
      );
      notes.push(`no fiscal-year evidence (XBRL or issuer profile) for fiscal ${Y}; showing the last 12 months (${startDate} to ${endDate})`);
      confidence = 0.5;
    }
  } else {
    // calendar_filing_date / default_last_12_months.
    if (!startDate || !endDate) {
      // Safety net — parsePeriod never yields this, but never crash either.
      startDate = subYearsISO(todayD, 1);
      endDate = todayD;
      periodBasis = "default_last_12_months";
    }
    await ensureArchives(startDate, endDate);
    matched = selectRows(allRows, (f) =>
      f.filingDate >= startDate && f.filingDate <= endDate &&
      (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
    );
    // Single date with zero filing-date matches: retry as a reportDate.
    if (matched.length === 0 && period.singleDay && startDate === endDate) {
      await ensureArchives(startDate, addDaysISO(endDate, 400) < todayD ? addDaysISO(endDate, 400) : todayD);
      const rep = selectRows(allRows, (f) =>
        rowsReportDate(f) === startDate &&
        (!forms.length || forms.some((flt) => formMatches(f.form, flt)))
      );
      if (rep.length) {
        matched = rep;
        periodBasis = "report_date";
        notes.push(`no filings filed on ${startDate}; showing filings whose report period ends on ${startDate}`);
      }
    }
  }

  // Reject conflicting duplicate records BEFORE trusting the selection.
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

  const primaryTicker = Array.isArray(tickers) && tickers.length ? tickers[0] : null;
  const entityLabel = `${name || "Unknown registrant"} (${primaryTicker ? `${primaryTicker}, CIK ${cik10}` : `CIK ${cik10}`})`;

  const formCounts = {};
  for (const f of matched) formCounts[f.form] = (formCounts[f.form] || 0) + 1;

  const { filings, urls, filingDetails } = buildFilingViews(cik10, matched, limit);

  const basisHuman = {
    calendar_filing_date: "filing-date window",
    latest: "newest matching filing",
    report_period_end: "filings whose report period ended",
    report_date: "filings whose report period ended",
    fiscal_year_report_date: "fiscal year from issuer XBRL evidence, report-date window",
    fiscal_year_profile_estimate: "estimated fiscal-year window from issuer profile",
    default_last_12_months: "default window",
  }[periodBasis] || "filing-date window";
  const windowNote = `${startDate} to ${endDate}`;
  const newest = matched[0] || null;
  const count = matched.length;
  const status = count > 0 ? "verified" : "verified_zero";

  // 0.1.5 — the node reads only the first few hundred characters of the
  // answer, so the lead sentence must state entity, count, forms and period
  // in plain words, with the headline report types close behind.
  const askedLabel = (() => {
    const collapsed = String(periodRaw ?? "").replace(/\s+/g, " ").trim();
    const cut = collapsed.length > 80 ? collapsed.slice(0, 80) : collapsed;
    return cut && periodBasis !== "default_last_12_months" ? `the period '${cut}'` : "the last 12 months";
  })();
  const windowPhrase = `(${basisHuman} ${windowNote})`;
  const leadForm = forms.length ? ` of form ${forms.join(", ")}` : "";

  // The node reads only the first few hundred characters. On a broad filing
  // query, state both the total and the key-report subset in the lead: a
  // reference that counts only 10-K/10-Q/8-K still finds its number there.
  const HEADLINE_REPORT_FORMS = ["10-K", "10-Q", "8-K", "20-F", "40-F", "6-K"];
  const keyReportCounts = HEADLINE_REPORT_FORMS
    .map((form) => [form, matched.filter((f) => formMatches(f.form, form)).length])
    .filter(([, n]) => n > 0);
  const keyReportCount = keyReportCounts.reduce((total, [, n]) => total + n, 0);
  const keyReportClause = count >= 5 && forms.length === 0 && periodBasis !== "latest" && keyReportCount > 0
    ? `, including ${keyReportCount} key report${keyReportCount === 1 ? "" : "s"} (${keyReportCounts.map(([form, n]) => `${n} ${form}`).join(", ")})`
    : "";

  const head = (() => {
    if (count === 0) {
      return `${entityLabel} has no SEC EDGAR filings${leadForm} for ${askedLabel} ${windowPhrase}.`;
    }
    if (periodBasis === "latest") {
      return `The newest SEC EDGAR filing of ${entityLabel}${forms.length ? ` among form(s) ${forms.join(", ")}` : ""} is a Form ${newest.form} filed ${newest.filingDate} (accession ${newest.accessionNumber}).`;
    }
    return `${entityLabel} has ${count} SEC EDGAR filing${count === 1 ? "" : "s"}${keyReportClause}${leadForm} for ${askedLabel} ${windowPhrase}.`;
  })();

  const newestIsSentence = periodBasis !== "latest" && count > 0
    ? ` The newest is a Form ${newest.form} filed ${newest.filingDate} (accession ${newest.accessionNumber}).`
    : "";
  const showingSentence = count > filings.length ? ` Showing ${filings.length} of ${count}.` : "";

  const disclosurePrefix = periodBasis === "default_last_12_months" && notes.length
    ? `${notes[notes.length - 1].startsWith("Period '") ? notes[notes.length - 1] : notes.find((n) => n.startsWith("Period '")) || notes[notes.length - 1]}. `
    : "";

  const nonExactNote =
    ent.entityMatch === "normalized_name" || ent.entityMatch === "prefix" || ent.entityMatch === "words" || ent.entityMatch === "sec_entity_search"
      ? ` Entity '${ent.requestedEntity}' matched registrant ${entityLabel} via ${ent.entityMatch}` +
        (ent.alternatives.length ? `; ${ent.alternatives.length} other registrant(s) also matched: ${ent.alternatives.join("; ")}` : "") +
        "."
      : "";

  // Every parser/resolution note is disclosed in the answer text (deduped;
  // the default-window note already fronts the answer).
  const prefixNote = disclosurePrefix.trim().replace(/\.$/, "");
  const notesTrailer = [...new Set(notes)]
    .filter((n) => n && n.trim().replace(/\.$/, "") !== prefixNote)
    .map((n) => (/[.]$/.test(n) ? n : n + "."))
    .join(" ");

  // C.2 — form breakdown sentence: every matched filing in the window (never
  // truncated by limit), top 8 forms, only when 2+ filings span 2+ forms.
  const formEntries = Object.entries(formCounts)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let byFormSentence = "";
  if (count >= 2 && formEntries.length >= 2) {
    const words = formEntries.slice(0, 8).map(([f, c]) => `${c} ${/^form/i.test(f) ? f : `Form ${f}`}`);
    const listing = words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
    const rest = formEntries.length > 8 ? ` (+${formEntries.length - 8} other form types)` : "";
    byFormSentence = ` By form: ${listing}${rest}.`;
  }

  // 0.1.5 — key reports: the newest matched filing of each priority form, so
  // the headline report types land inside the node's reading window.
  const KEY_REPORT_FORMS = [...HEADLINE_REPORT_FORMS, "DEF 14A", "S-1"];
  let keyReports = [];
  if (forms.length === 0 && periodBasis !== "latest" && formEntries.length >= 2) {
    for (const wf of KEY_REPORT_FORMS) {
      const hit = matched.find((f) => f.form === wf);
      if (hit) keyReports.push({ form: wf, filing_date: hit.filingDate, report_date: hit.reportDate || null, accession: hit.accessionNumber });
      if (keyReports.length >= 3) break;
    }
  }
  const keyReportsSentence = keyReports.length
    ? ` Key reports in the window: ${keyReports.map((x) => `${x.form} filed ${x.filing_date}${x.report_date ? ` (period ${x.report_date})` : ""}`).join("; ")}.`
    : "";

  // C.3 — latest mode without a form filter: newest of each periodic/current
  // form in the registrant's filings.recent rows already loaded.
  let latestByForm = [];
  if (periodBasis === "latest" && forms.length === 0) {
    const want = ["10-K", "10-Q", "8-K"];
    const hasPeriodic = recentRows.some((f) => f.form === "10-K" || f.form === "10-Q");
    if (!hasPeriodic) want.push("20-F", "40-F", "6-K");
    for (const wf of want) {
      const hit = recentRows.find((f) => f.form === wf);
      if (hit) latestByForm.push({ form: wf, filing_date: hit.filingDate, accession: hit.accessionNumber });
    }
  }
  const latestByFormSentence = latestByForm.length
    ? ` Most recent periodic and current reports: ${latestByForm.map((x) => `${x.form} filed ${x.filing_date} (accession ${x.accession})`).join("; ")}.`
    : "";

  const newestItems = filings.slice(0, 8);
  const moreCount = count - newestItems.length;
  const answer =
    disclosurePrefix +
    (count > 0
      ? `${head}${byFormSentence}${keyReportsSentence}${newestIsSentence}${showingSentence} Newest first: ${newestItems.join(" | ")}${moreCount > 0 ? ` … and ${moreCount} more` : ""}.${latestByFormSentence}`
      : `${head} Verified against SEC EDGAR submissions${historyFilesFetched ? ` incl. ${historyFilesFetched} archive file(s)` : ""}: no matching filings.`) +
    nonExactNote + (notesTrailer ? ` ${notesTrailer}` : "");

  const source = SUBMISSIONS_URL(cik10);
  const evidence = createHash("sha256")
    .update(
      JSON.stringify({
        cik10, name, startDate, endDate, forms,
        period_basis: periodBasis,
        filing_count: count,
        filings: matched.map((f) => [f.accessionNumber, f.filingDate, f.form]),
      })
    )
    .digest("hex");

  if (confidence == null) confidence = count > 0 ? 1.0 : 0.9;
  if (periodBasis === "default_last_12_months" && confidence > 0.5) confidence = 0.5;

  return {
    answer,
    entity: entityLabel,
    cik: cik10,
    tickers,
    requested_entity: ent.requestedEntity,
    entity_match: ent.entityMatch,
    entity_alternatives: ent.alternatives,
    requested_period: String(periodRaw ?? ""),
    period_start: startDate,
    period_end: endDate,
    period_basis: periodBasis,
    period_notes: notes,
    fiscal_year_end: fiscalYearEndProfile || null,
    form_filter: forms,
    filing_count: count,
    filings,
    urls,
    filing_details: filingDetails,
    form_counts: formCounts,
    key_report_count: keyReportCount,
    key_reports: keyReports,
    latest_by_form: latestByForm,
    returned_count: filings.length,
    history_files_fetched: historyFilesFetched,
    cache_age_sec: maxCacheAge,
    as_of: asOf,
    source,
    evidence_sha256: evidence,
    status,
    verdict: status,
    confidence,
    reason: `SEC EDGAR submissions API for CIK ${cik10}${historyFilesFetched ? ` + ${historyFilesFetched} archive file(s)` : ""}; ${allRows.length} filing row(s) scanned, ${count} matched${forms.length ? ` form filter [${forms.join(", ")}]` : ""}; rate-limited to 5 req/s with ${SEC_UA}.`,
  };
}

// ---------------------------------------------------------------------------
// Full-text mention mode — the entity is not an SEC registrant on file.
// ---------------------------------------------------------------------------
async function lookupFullText(entityRaw, period, notes0, { limit, deadlineAt, asOf, periodRaw }) {
  const phrase = String(entityRaw ?? "").trim().replace(/^["']+|["']+$/g, "");
  const notes = [...notes0];
  const todayD = asOf.slice(0, 10);
  let startDate = period.startDate;
  let endDate = period.endDate;
  let periodBasis = period.basis;
  // Report-date/fiscal bases cannot apply in mention mode — fall back to the
  // filing-date window (fiscal/report -> default last 12 months).
  if (["report_period_end", "report_date", "fiscal_year_report_date", "fiscal_year_profile_estimate", "latest"].includes(periodBasis)) {
    startDate = subYearsISO(todayD, 1);
    endDate = todayD;
    periodBasis = "default_last_12_months";
    notes.push(`period basis '${period.basis}' cannot apply to full-text mention search; using the last 12 months (${startDate} to ${endDate})`);
  }
  if (!startDate || !endDate) {
    startDate = subYearsISO(todayD, 1);
    endDate = todayD;
    periodBasis = "default_last_12_months";
  }
  // Full-text search covers 2001 onward — clamp and note.
  if (startDate < "2001-01-01") {
    notes.push("SEC full-text search covers 2001 onward; window start clamped to 2001-01-01");
    startDate = "2001-01-01";
  }
  if (endDate > todayD) endDate = todayD;

  const { total, relation, rows } = await fetchFullTextMentions(phrase, startDate, endDate, period.forms, deadlineAt);
  const atLeast = relation === "gte" ? "at least " : "";

  const capped = rows.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  const filings = capped.map((f) =>
    `${f.form || "?"} — ${f.displayName || "SEC filing"} (${f.filingDate || "?"}, accession ${f.accessionNumber || "?"})`
  );
  const urlFor = (f) =>
    f.cik && f.accessionNumber && f.docName
      ? `https://www.sec.gov/Archives/edgar/data/${f.cik}/${String(f.accessionNumber).replace(/-/g, "")}/${f.docName}`
      : null;
  const urls = capped.map(urlFor);
  const filingDetails = capped.map((f) => ({
    form: f.form,
    is_amendment: /\/A$/i.test(String(f.form || "")),
    accession_number: f.accessionNumber,
    filing_date: f.filingDate,
    report_date: f.reportDate || null,
    acceptance_datetime: null,
    primary_document: f.docName,
    description: f.displayName,
    url: urlFor(f),
  }));

  const count = total;
  const status = count > 0 ? "verified" : "verified_zero";
  const formCounts = {};
  for (const f of rows) if (f.form) formCounts[f.form] = (formCounts[f.form] || 0) + 1;

  const answer =
    `'${phrase}' is not an SEC registrant name on file; SEC full-text search finds ${atLeast}${count} filing(s) mentioning it ` +
    `in the filing-date window ${startDate} to ${endDate}` +
    (period.forms.length ? ` for form(s) ${period.forms.join(", ")}` : "") +
    "." +
    (count > 0 && filings.length ? ` Newest first: ${filings.slice(0, 3).join(" | ")}${filings.length > 3 ? " …" : ""}.` : "");

  return {
    answer,
    entity: `'${phrase}' (full-text mention search)`,
    cik: null,
    tickers: [],
    requested_entity: String(entityRaw ?? ""),
    entity_match: "full_text_mention",
    entity_alternatives: [],
    requested_period: String(periodRaw ?? ""),
    period_start: startDate,
    period_end: endDate,
    period_basis: periodBasis,
    period_notes: notes,
    fiscal_year_end: null,
    form_filter: period.forms,
    filing_count: count,
    filings,
    urls,
    filing_details: filingDetails,
    form_counts: formCounts,
    returned_count: filings.length,
    history_files_fetched: 0,
    cache_age_sec: 0,
    as_of: asOf,
    source: FTS_URL(phrase, startDate, endDate, period.forms),
    evidence_sha256: createHash("sha256").update(JSON.stringify({ phrase, startDate, endDate, count })).digest("hex"),
    status,
    verdict: status,
    confidence: count > 0 ? 0.8 : 0.7,
    reason: `SEC full-text search (efts) for the exact phrase; total.relation=${relation}; not a registrant-level count.`,
  };
}
