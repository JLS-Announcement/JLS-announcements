// =====================================================================
// JLS SAVE SERVICE — Cloudflare Worker
//
// Saves every announcement sent from the JLS form into a GitHub repository,
// and gives the records page (records.html) the saved list.
//
//   POST /submit   body: { category, type, lang, fields, message }
//                  -> adds the entry to data/<category>/<year>.json
//   GET  /entries?year=2026
//                  -> { ok, year, years, marriage: [...], death: [...], other: [...] }
//
// Settings (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   GITHUB_TOKEN     (Secret) fine-grained token, "Contents: Read and write"
//                    on the data repository only
//   GITHUB_REPO      e.g. "your-name/JLS-records-data"
//   GITHUB_BRANCH    optional, default "main"
//   ALLOWED_ORIGINS  optional, comma list of sites allowed to save, e.g.
//                    "https://your-name.github.io"  (empty = allow all)
//   START_YEAR       optional, first year shown on the records page, default 2026
// =====================================================================

const CATEGORIES = ["marriage", "death", "other"];
const MAX_MESSAGE = 10000;
const MAX_FIELDS_JSON = 30000;

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/submit") {
        if (!originAllowed(request, env)) {
          return json({ ok: false, error: "origin not allowed" }, 403, cors);
        }
        return json(await submit(request, env), 200, cors);
      }
      if (request.method === "GET" && url.pathname === "/entries") {
        return json(await entries(url, env), 200, cors, "public, max-age=20");
      }
      if (request.method === "GET" && url.pathname === "/") {
        return json({ ok: true, service: "JLS save service" }, 200, cors);
      }
      return json({ ok: false, error: "not found" }, 404, cors);
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      return json({ ok: false, error: String((err && err.message) || err) }, status, cors);
    }
  }
};

// ---------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------

async function submit(request, env) {
  const raw = await request.text();
  if (raw.length > MAX_FIELDS_JSON + MAX_MESSAGE + 2000) { throw httpError(413, "too large"); }
  let body;
  try { body = JSON.parse(raw); } catch (e) { throw httpError(400, "bad JSON"); }

  const category = String(body.category || "");
  const type = String(body.type || "");
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const fields = body.fields && typeof body.fields === "object" ? body.fields : {};
  if (!CATEGORIES.includes(category)) { throw httpError(400, "unknown category"); }
  if (!/^[a-z]{2,30}$/.test(type)) { throw httpError(400, "bad type"); }
  if (!message || message.length > MAX_MESSAGE) { throw httpError(400, "message missing or too long"); }
  if (JSON.stringify(fields).length > MAX_FIELDS_JSON) { throw httpError(413, "fields too large"); }

  const now = new Date();
  const entry = {
    id: crypto.randomUUID(),
    savedAt: now.toISOString(),
    category,
    type,
    typeName: typeof body.typeName === "string" ? body.typeName.slice(0, 60) : "",
    lang: body.lang === "en" ? "en" : "hi",
    fields,
    message
  };
  const path = `data/${category}/${now.getUTCFullYear()}.json`;

  // Several people may send at the same moment; GitHub then refuses the
  // older copy (409), so read again and retry.
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = await readList(env, path);
    if (file.list.some((e) => e.message === message)) {
      return { ok: true, duplicate: true };
    }
    file.list.unshift(entry);
    const label = category === "other" ? type : category === "death" ? `death/${type}` : category;
    const saved = await writeList(env, path, file.list, file.sha, `Add ${label} announcement`);
    if (saved) { return { ok: true, id: entry.id, path }; }
    await sleep(300 + Math.random() * 700);
  }
  throw httpError(503, "busy, try again");
}

// ---------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------

async function entries(url, env) {
  const thisYear = new Date().getUTCFullYear();
  const startYear = parseInt(env.START_YEAR || "2026", 10) || thisYear;
  let year = parseInt(url.searchParams.get("year") || String(thisYear), 10);
  if (!(year >= 2000 && year <= thisYear + 1)) { year = thisYear; }

  const years = [];
  for (let y = thisYear; y >= Math.min(startYear, thisYear); y--) { years.push(y); }

  const result = { ok: true, year, years };
  const lists = await Promise.all(CATEGORIES.map((c) => readList(env, `data/${c}/${year}.json`)));
  CATEGORIES.forEach((c, i) => { result[c] = lists[i].list; });
  return result;
}

// ---------------------------------------------------------------------
// GitHub helpers
// ---------------------------------------------------------------------

function repoUrl(env, rest) {
  if (!env.GITHUB_REPO || !env.GITHUB_TOKEN) { throw httpError(500, "GITHUB_REPO / GITHUB_TOKEN not set"); }
  const base = env.GITHUB_API || "https://api.github.com";
  return `${base}/repos/${env.GITHUB_REPO}/${rest}`;
}

function ghHeaders(env) {
  return {
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "jls-save-service"
  };
}

async function readList(env, path) {
  const branch = env.GITHUB_BRANCH || "main";
  const res = await fetch(repoUrl(env, `contents/${path}?ref=${encodeURIComponent(branch)}`), { headers: ghHeaders(env) });
  if (res.status === 404) { return { list: [], sha: null }; }
  if (!res.ok) { throw httpError(502, `GitHub read failed (${res.status})`); }
  const meta = await res.json();
  let base64 = meta.encoding === "base64" ? meta.content : "";
  if (!base64) {
    // Files over 1 MB come without content; read them through the blob API.
    const blob = await fetch(repoUrl(env, `git/blobs/${meta.sha}`), { headers: ghHeaders(env) });
    if (!blob.ok) { throw httpError(502, `GitHub blob read failed (${blob.status})`); }
    base64 = (await blob.json()).content || "";
  }
  let list = [];
  try { list = JSON.parse(fromBase64(base64)); } catch (e) { list = []; }
  return { list: Array.isArray(list) ? list : [], sha: meta.sha };
}

async function writeList(env, path, list, sha, message) {
  const body = {
    message,
    content: toBase64(JSON.stringify(list, null, 1) + "\n"),
    branch: env.GITHUB_BRANCH || "main"
  };
  if (sha) { body.sha = sha; }
  const res = await fetch(repoUrl(env, `contents/${path}`), {
    method: "PUT",
    headers: { ...ghHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (res.ok) { return true; }
  if (res.status === 409 || res.status === 422) { return false; }
  throw httpError(502, `GitHub write failed (${res.status})`);
}

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(base64) {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) { bytes[i] = binary.charCodeAt(i); }
  return new TextDecoder().decode(bytes);
}

function allowedList(env) {
  return String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

function originAllowed(request, env) {
  const allowed = allowedList(env);
  if (allowed.length === 0) { return true; }
  return allowed.includes(request.headers.get("Origin") || "");
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = allowedList(env);
  return {
    "Access-Control-Allow-Origin": allowed.length === 0 ? "*" : (allowed.includes(origin) ? origin : allowed[0]),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, cors, cache) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache || "no-store" }
  });
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
