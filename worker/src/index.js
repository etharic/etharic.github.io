// etharic.com editor backend (Cloudflare Worker on etharic.com/admin/api/*).
// Sign-in is a 6-digit code from an authenticator app (TOTP). The Worker keeps the GitHub key
// (encrypted in KV) and makes the GitHub calls itself, so the browser never holds the key.
//
// Secrets (wrangler secret put): TOTP_SECRET (base32), SESSION_SECRET (random string)
// KV binding: STATE  (keys: pat, fails, lastStep)

const OWNER = "etharic", REPO = "etharic.github.io";
const ORIGIN = "https://etharic.com";
const SESSION_HOURS = 8;
const MAX_FAILS = 5, LOCK_MINUTES = 15;
const COOKIE = "__Host-etharic_admin";
// Only these GitHub endpoints can be reached through the proxy.
const ALLOWED = new RegExp(`^/repos/${OWNER}/${REPO.replace(/\./g, "\\.")}(/contents(/[A-Za-z0-9._\\-/%]*)?)?$`);

const enc = new TextEncoder(), dec = new TextDecoder();
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ----------
function base32(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = "", out = [];
  for (const c of s.replace(/=+$/, "").toUpperCase().replace(/\s/g, "")) { const v = A.indexOf(c); if (v < 0) throw new Error("bad secret"); bits += v.toString(2).padStart(5, "0"); }
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return new Uint8Array(out);
}
async function totp(secret, step) {
  const key = await crypto.subtle.importKey("raw", base32(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new ArrayBuffer(8); new DataView(msg).setUint32(4, step);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1e6;
  return String(n).padStart(6, "0");
}
function safeEqual(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

// ---------- sessions: signed cookie ----------
async function hmacKey(env) { return crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]); }
async function makeSession(env) {
  const body = b64u(enc.encode(JSON.stringify({ exp: Date.now() + SESSION_HOURS * 3600e3, n: b64u(crypto.getRandomValues(new Uint8Array(9))) })));
  const sig = b64u(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  return `${body}.${sig}`;
}
async function validSession(req, env) {
  const m = (req.headers.get("Cookie") || "").match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [body, sig] = m[1].split(".");
  if (!body || !sig) return false;
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64u(sig), enc.encode(body)).catch(() => false);
  if (!ok) return false;
  try { return JSON.parse(dec.decode(unb64u(body))).exp > Date.now(); } catch { return false; }
}
const cookie = (v, maxAge) => `${COOKIE}=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

// ---------- GitHub key, encrypted at rest in KV ----------
async function patKey(env) { const raw = await crypto.subtle.digest("SHA-256", enc.encode(env.SESSION_SECRET + ":github-key")); return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]); }
async function storePat(env, pat) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await patKey(env), enc.encode(pat));
  await env.STATE.put("pat", JSON.stringify({ iv: b64u(iv), ct: b64u(ct) }));
}
async function loadPat(env) {
  const v = await env.STATE.get("pat", "json"); if (!v) return null;
  try { return dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(v.iv) }, await patKey(env), unb64u(v.ct))); } catch { return null; }
}
const ghFetch = (pat, path, init = {}) => fetch(`https://api.github.com${path}`, { ...init, headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${pat}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "etharic-editor", ...(init.body ? { "Content-Type": "application/json" } : {}) } });

// ---------- handler ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/admin\/api/, "");
    // Every state-changing call must come from the editor page itself.
    if (req.method !== "GET") {
      if (req.headers.get("Origin") !== (env.ORIGIN || ORIGIN) || req.headers.get("X-Admin") !== "1") return json({ error: "forbidden" }, 403);
    }

    if (path === "/login" && req.method === "POST") {
      const fails = (await env.STATE.get("fails", "json")) || { n: 0, until: 0 };
      if (fails.until > Date.now()) return json({ error: "locked", minutes: Math.ceil((fails.until - Date.now()) / 60e3) }, 429);
      const { code } = await req.json().catch(() => ({}));
      const clean = String(code || "").replace(/\D/g, "");
      const now = Math.floor(Date.now() / 30e3);
      const last = Number(await env.STATE.get("lastStep")) || 0;
      let matched = 0;
      if (clean.length === 6) for (const s of [now - 1, now, now + 1]) if (s > last && safeEqual(await totp(env.TOTP_SECRET, s), clean)) matched = s;
      if (!matched) {
        fails.n += 1;
        if (fails.n >= MAX_FAILS) { fails.n = 0; fails.until = Date.now() + LOCK_MINUTES * 60e3; }
        await env.STATE.put("fails", JSON.stringify(fails));
        return json({ error: fails.until > Date.now() ? "locked" : "wrong", left: MAX_FAILS - fails.n, minutes: LOCK_MINUTES }, 401);
      }
      await env.STATE.put("lastStep", String(matched)); // each code works once
      await env.STATE.put("fails", JSON.stringify({ n: 0, until: 0 }));
      return json({ ok: true, needsKey: !(await loadPat(env)) }, 200, { "Set-Cookie": cookie(await makeSession(env), SESSION_HOURS * 3600) });
    }

    if (!(await validSession(req, env))) return json({ error: "signed out" }, 401);

    if (path === "/logout" && req.method === "POST") return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });

    if (path === "/me") {
      const pat = await loadPat(env);
      if (!pat) return json({ ok: true, needsKey: true });
      const r = await ghFetch(pat, `/repos/${OWNER}/${REPO}`);
      return json({ ok: true, needsKey: r.status === 401, keyExpires: r.headers.get("github-authentication-token-expiration") || null });
    }

    if (path === "/key" && req.method === "POST") {
      const { key } = await req.json().catch(() => ({}));
      const pat = String(key || "").trim();
      if (!pat.startsWith("github_pat_")) return json({ error: "Use a fine-grained key (it starts with github_pat_)." }, 400);
      const r = await ghFetch(pat, `/repos/${OWNER}/${REPO}`);
      if (!r.ok) return json({ error: r.status === 404 ? `That key doesn't have access to ${REPO}.` : "GitHub didn't accept that key." }, 400);
      const repo = await r.json();
      if (!repo.permissions || !repo.permissions.push) return json({ error: "That key can't save. Give it Contents: Read and write." }, 400);
      await storePat(env, pat);
      return json({ ok: true });
    }

    if (path.startsWith("/gh/")) {
      const ghPath = path.slice(3);
      if (!ALLOWED.test(ghPath) || ghPath.includes("..") || !["GET", "PUT", "DELETE"].includes(req.method)) return json({ error: "not allowed" }, 403);
      const pat = await loadPat(env);
      if (!pat) return json({ error: "no key", needsKey: true }, 409);
      const r = await ghFetch(pat, ghPath + url.search, { method: req.method, body: req.method === "GET" ? undefined : await req.text() });
      if (r.status === 401) return json({ error: "GitHub key expired", needsKey: true }, 409);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    return json({ error: "not found" }, 404);
  },
};
