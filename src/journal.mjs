// journal.mjs — opt-in private request journal (REQUEST_JOURNAL_PATH).
// One JSON line per /v1 request, written to a local file the operator
// explicitly enables. Never exposed over HTTP, never part of /health, and a
// journal write failure must never fail a request.

import { appendFile, rename, stat } from "node:fs/promises";
import { chmodSync, existsSync } from "node:fs";

const MAX_BYTES = 5 * 1024 * 1024;
let ready = false;
let readyFor = null;

const journalPath = () => process.env.REQUEST_JOURNAL_PATH || null;

async function ensureFile() {
  const jp = journalPath();
  if (ready && readyFor === jp) return;
  ready = false;
  readyFor = jp;
  // No recursive mkdir: the operator points at a path inside an existing
  // directory. (fs.mkdir recursive on an uncreatable procfs/permission path
  // never settles its promise — a permanent handle leak in tests and a slow
  // promise leak per request in a long-running server.)
  if (!existsSync(jp)) {
    await appendFile(jp, "", { mode: 0o600 });
  }
  try {
    chmodSync(jp, 0o600);
  } catch { /* best effort */ }
  ready = true;
}

/** Append one request record. Fire-and-forget safe: never throws. */
export async function journalWrite(record) {
  const jp = journalPath();
  if (!jp) return;
  try {
    await ensureFile();
    const st = await stat(jp).catch(() => null);
    if (st && st.size > MAX_BYTES) {
      await rename(jp, `${jp}.1`).catch(() => {});
      ready = false;
      await ensureFile();
    }
    await appendFile(jp, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch {
    // Journaling is observability, never request logic — swallow everything.
  }
}

export function journalEnabled() {
  return Boolean(journalPath());
}
