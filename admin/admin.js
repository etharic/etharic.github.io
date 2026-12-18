// etharic.com article editor.
// Articles are _articles/<id>.html files (front matter + HTML body) in the GitHub repo.
// This page edits them through the GitHub API with a fine-grained token that lives only in
// this browser; GitHub Pages rebuilds the site about a minute after each save.
"use strict";
if (window.top !== window.self) { document.documentElement.innerHTML = ""; throw new Error("framed"); }

const OWNER = "etharic", REPO = "etharic.github.io", BRANCH = "main";
const SITE = "https://etharic.com";
const RAW = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/`;
const TOKEN_KEY = "etharic.editor.token";
const BACKUP_KEY = id => `etharic.editor.backup.${id}`;
const MAX_VIDEO_MB = 40;

const $app = document.getElementById("app");
const $toast = document.getElementById("toast");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const slugify = t => String(t).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&[a-z]+;/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };
const fmtDate = iso => { if (!iso) return ""; const [y, m, d] = iso.split("-").map(Number); return `${d} ${["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"][m - 1]} ${y}`; };
let toastTimer;
function toast(msg, err = false, ms = 3200) {
  $toast.textContent = msg; $toast.className = err ? "err" : ""; $toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $toast.hidden = true; }, ms);
}

// ---------- key vault ----------
// The GitHub key is stored only encrypted (AES-GCM, key derived from your passphrase with
// PBKDF2-SHA256, 600k rounds). The readable key exists only in this tab's memory while unlocked;
// reloading, closing the tab or 15 idle minutes locks the editor again.
const VAULT_KEY = "etharic.editor.vault";
const MAX_TRIES = 5, IDLE_MS = 15 * 60 * 1000;
localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); // drop the older plain-text storage
let token = "";
const b64 = u8 => bytesToB64(u8), unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function sealToken(t, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await deriveKey(pass, salt), new TextEncoder().encode(t)));
  localStorage.setItem(VAULT_KEY, JSON.stringify({ v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct), tries: 0 }));
}
async function openVault(pass) {
  const v = JSON.parse(localStorage.getItem(VAULT_KEY));
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(v.iv) }, await deriveKey(pass, unb64(v.salt)), unb64(v.ct));
    v.tries = 0; localStorage.setItem(VAULT_KEY, JSON.stringify(v));
    return new TextDecoder().decode(pt);
  } catch (e) {
    v.tries = (v.tries || 0) + 1;
    if (v.tries >= MAX_TRIES) { localStorage.removeItem(VAULT_KEY); return null; }
    localStorage.setItem(VAULT_KEY, JSON.stringify(v));
    return false;
  }
}
const hasVault = () => !!localStorage.getItem(VAULT_KEY);
function saveToken(t) { token = t; if (!t) localStorage.removeItem(VAULT_KEY); }
function lock(msg) { token = ""; if (editor) { try { editor.destroy(); } catch (e) {} editor = null; } dirty = false; unlockView(msg); }
let idleTimer;
const bumpIdle = () => { clearTimeout(idleTimer); if (token) idleTimer = setTimeout(() => lock("Locked after 15 minutes without activity. Unsaved writing was kept on this device."), IDLE_MS); };
["pointerdown", "keydown", "scroll"].forEach(ev => addEventListener(ev, bumpIdle, { passive: true, capture: true }));

// ---------- GitHub API ----------
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...opts, cache: "no-store",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", ...(opts.body ? { "Content-Type": "application/json" } : {}) },
  });
  if (res.status === 401) { saveToken(""); signIn("Your GitHub key has expired or was revoked. Add a new one."); throw new Error("unauthorized"); }
  if (!res.ok) { const j = await res.json().catch(() => ({})); const e = new Error(j.message || res.statusText); e.status = res.status; throw e; }
  return res.status === 204 ? null : res.json();
}
const contentsPath = p => `/repos/${OWNER}/${REPO}/contents/${p.split("/").map(encodeURIComponent).join("/")}`;
const utf8ToB64 = s => bytesToB64(new TextEncoder().encode(s));
const b64ToUtf8 = b => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, "")), c => c.charCodeAt(0)));
function bytesToB64(bytes) { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
async function readFile(path) { const j = await gh(`${contentsPath(path)}?ref=${BRANCH}`); return { text: b64ToUtf8(j.content), sha: j.sha }; }
async function writeFile(path, b64, message, sha) {
  const j = await gh(contentsPath(path), { method: "PUT", body: JSON.stringify({ message, content: b64, branch: BRANCH, ...(sha ? { sha } : {}) }) });
  return j.content.sha;
}
async function deleteFile(path, message, sha) { await gh(contentsPath(path), { method: "DELETE", body: JSON.stringify({ message, sha, branch: BRANCH }) }); }

// ---------- front matter & sections YAML (the small subset these files use) ----------
function yamlValue(v) {
  v = v.trim();
  if (v.startsWith('"')) { try { return JSON.parse(v); } catch (e) { return v.slice(1, -1); } }
  if (v.startsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v === "true") return true; if (v === "false") return false; if (v === "null" || v === "~" || v === "") return "";
  return v;
}
function parseArticle(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {};
  if (m) m[1].split(/\r?\n/).forEach(line => { const k = line.match(/^([A-Za-z_]+):\s?(.*)$/); if (k) meta[k[1]] = yamlValue(k[2]); });
  return { meta, body: m ? m[2] : text };
}
const q = s => JSON.stringify(String(s ?? ""));
function articleFile(meta, body) {
  return `---\ntitle: ${q(meta.title)}\ndate: ${meta.date}\nsection: ${meta.section}\nimage: ${q(meta.image || "")}\ndraft: ${meta.draft ? "true" : "false"}\n---\n\n${body}\n`;
}
function parseSections(text) {
  const out = []; let cur = null;
  text.split(/\r?\n/).forEach(line => {
    const m = line.match(/^(-\s+|\s+)([A-Za-z_]+):\s?(.*)$/);
    if (!m) return;
    if (m[1].startsWith("-")) { cur = {}; out.push(cur); }
    if (cur) cur[m[2]] = yamlValue(m[3]);
  });
  return out;
}
const sectionsFile = list => "# Sections of the work page, in order. Edited in the editor at etharic.com/admin.\n" +
  list.map(s => `- key: ${s.key}\n  label: ${q(s.label)}\n  sticker: ${q(s.sticker || "")}\n  description: ${q(s.description || "")}`).join("\n") + "\n";

// ---------- media ----------
const blobs = new Map(); // repo path -> local preview URL, for files uploaded this session (before the site rebuilds)
function mediaSrc(p) {
  if (!p) return "";
  if (/^(https?:|data:|blob:)/.test(p)) return p;
  return blobs.get(p.replace(/^\//, "")) || "/" + p.replace(/^\//, "");
}
function fallbackToRaw(el, p) {
  el.addEventListener("error", () => { if (!/^https?:/.test(p) && !el.dataset.raw) { el.dataset.raw = 1; el.src = RAW + p.replace(/^\//, ""); } }, { once: false });
}
const IMG_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
const VID_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
async function shrinkImage(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const max = 2400, scale = Math.min(1, max / bmp.width);
  if (scale === 1 && file.size < 900 * 1024) return file;
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const out = await new Promise(r => c.toBlob(r, "image/webp", 0.86));
  return out && out.size < file.size ? new File([out], file.name.replace(/\.\w+$/, "") + ".webp", { type: "image/webp" }) : file;
}
const pending = new Set();
async function uploadMedia(file, kind) {
  const ok = kind === "video" ? VID_TYPES : IMG_TYPES;
  if (!ok.includes(file.type)) throw new Error(kind === "video" ? "Use an MP4, WebM or MOV video." : "Use a JPG, PNG, WebP, GIF or AVIF image.");
  if (kind === "image") file = await shrinkImage(file);
  if (kind === "video" && file.size > MAX_VIDEO_MB * 1024 * 1024) throw new Error(`That video is over ${MAX_VIDEO_MB} MB. Upload it to YouTube and paste the link instead.`);
  const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" })[file.type];
  const base = slugify(file.name.replace(/\.\w+$/, "")) || kind;
  const path = `images/${base}-${Date.now().toString(36)}.${ext}`;
  blobs.set(path, URL.createObjectURL(file));
  const job = (async () => {
    const b64 = bytesToB64(new Uint8Array(await file.arrayBuffer()));
    await writeFile(path, b64, `Upload ${kind}: ${path.slice(7)}`);
    return "/" + path;
  })();
  pending.add(job); job.finally(() => pending.delete(job)).catch(() => {});
  return { path: "/" + path, done: job };
}
function pickFile(accept) {
  return new Promise(resolve => {
    const i = document.createElement("input"); i.type = "file"; i.accept = accept;
    i.onchange = () => resolve(i.files[0] || null); i.click();
  });
}

// ---------- icons ----------
const svg = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  image: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>'),
  video: svg('<rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>'),
  left: svg('<rect x="3" y="5" width="8" height="8" rx="1"/><path d="M14 6h7M14 10h7M14 14h7M3 18h18"/>'),
  right: svg('<rect x="13" y="5" width="8" height="8" rx="1"/><path d="M3 6h7M3 10h7M3 14h7M3 18h18"/>'),
  center: svg('<rect x="6" y="4" width="12" height="10" rx="1"/><path d="M3 18h18"/>'),
  wide: svg('<rect x="2" y="6" width="20" height="10" rx="1"/><path d="M6 20h12"/>'),
  full: svg('<path d="M1 6h22v10H1z"/><path d="M6 20h12"/>'),
  alt: svg('<path d="M4 7V5h16v2M9 19h6M12 5v14"/>'),
  swap: svg('<path d="M4 9h13l-3-3M20 15H7l3 3"/>'),
  h2: svg('<path d="M4 6v12M12 6v12M4 12h8M16 10c0-1.5 1-2 2.2-2S20.5 9 20 10.5L16 18h5"/>'),
  h3: svg('<path d="M4 6v12M12 6v12M4 12h8M16 8.5c.5-.5 1.2-.8 2-.8 1.3 0 2 .8 2 1.8s-.9 1.8-2 1.8c1.3 0 2.2.8 2.2 2 0 1.2-1 2-2.3 2-.8 0-1.6-.3-2-.9"/>'),
};

// ---------- media blocks (Editor.js tools) ----------
// the media block you last tapped or clicked shows its layout toolbar (works on touch screens too)
document.addEventListener("pointerdown", e => {
  const mb = e.target.closest && e.target.closest(".mb");
  document.querySelectorAll(".mb.active").forEach(x => { if (x !== mb) x.classList.remove("active"); });
  if (mb) mb.classList.add("active");
}, true);
const ALIGNS = [["left", "Left, text wraps"], ["center", "Center"], ["right", "Right, text wraps"], ["wide", "Wide"], ["full", "Full width"]];
class MediaBlock {
  static get isReadOnlySupported() { return true; }
  constructor({ data, api, block }) {
    this.api = api; this.block = block;
    this.data = Object.assign({ caption: "", align: "center", size: "l" }, data || {});
    this.wrap = document.createElement("div"); this.wrap.className = "mb";
  }
  render() { this.draw(); return this.wrap; }
  changed() { this.block && this.block.dispatchChange(); }
  draw() {
    this.wrap.innerHTML = "";
    if (!this.hasMedia()) { this.wrap.appendChild(this.picker()); return; }
    const fig = document.createElement("figure");
    fig.className = `mb-fig align-${this.data.align} size-${this.data.size}`;
    fig.appendChild(this.mediaEl());
    if (this.busy) { const b = document.createElement("div"); b.className = "mb-busy"; b.textContent = "uploading…"; fig.appendChild(b); }
    const cap = document.createElement("figcaption");
    cap.contentEditable = "true"; cap.dataset.hint = "Add a caption (optional)"; cap.innerHTML = this.data.caption || "";
    cap.addEventListener("input", () => { this.data.caption = cap.innerHTML.replace(/<br>$/, ""); });
    cap.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); } });
    this.cap = cap;
    fig.appendChild(cap);
    fig.appendChild(this.tools());
    this.wrap.appendChild(fig);
  }
  tools() {
    const t = document.createElement("div"); t.className = "mb-tools";
    const add = (html, title, on, fn) => { const b = document.createElement("button"); b.type = "button"; b.innerHTML = html; b.title = title; b.setAttribute("aria-label", title); if (on) b.className = "on"; b.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); fn(); }); t.appendChild(b); };
    const sep = () => { const s = document.createElement("span"); s.className = "sep"; t.appendChild(s); };
    ALIGNS.forEach(([a, label]) => add(ICON[a], label, this.data.align === a, () => { this.data.align = a; if ((a === "left" || a === "right") && this.data.size === "l") this.data.size = "m"; this.draw(); this.changed(); }));
    if (["left", "right", "center"].includes(this.data.align)) {
      sep();
      [["s", "Small"], ["m", "Medium"], ["l", "Large"]].forEach(([s, label]) => add(s.toUpperCase(), label, this.data.size === s, () => { this.data.size = s; this.draw(); this.changed(); }));
    }
    sep();
    this.extraTools(add);
    add(ICON.swap, "Replace", false, () => { this.clear(); this.draw(); this.changed(); });
    return t;
  }
  extraTools() {}
  picker() {
    const box = document.createElement("div"); box.className = "mb-pick";
    box.innerHTML = this.pickerHTML();
    const err = document.createElement("div"); err.className = "err"; box.appendChild(err);
    const fail = e => { this.busy = false; this.clear(); this.draw(); const er = this.wrap.querySelector(".err"); if (er) er.textContent = e.message || "Upload failed."; };
    box.querySelector("[data-upload]").addEventListener("click", async e => { e.preventDefault(); const f = await pickFile(this.accept()); if (f) this.upload(f).catch(fail); });
    const url = box.querySelector("input[type=url]");
    url.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (!this.fromUrl(url.value.trim())) err.textContent = this.badUrl(); else { this.draw(); this.changed(); } } });
    url.addEventListener("paste", e => e.stopPropagation());
    box.addEventListener("dragover", e => { e.preventDefault(); e.stopPropagation(); box.classList.add("over"); });
    box.addEventListener("dragleave", () => box.classList.remove("over"));
    box.addEventListener("drop", e => { e.preventDefault(); e.stopPropagation(); box.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) this.upload(f).catch(fail); });
    return box;
  }
  async upload(file) {
    const { path, done } = await uploadMedia(file, this.kind);
    this.setFile(path); this.busy = true; this.draw(); this.changed();
    await done; this.busy = false; this.draw(); this.changed();
  }
  onPaste(event) {
    const fail = e => toast(e.message || "Upload failed.", true);
    if (event.type === "file") this.upload(event.detail.file).catch(e => { fail(e); this.clear(); this.draw(); });
    else if (event.type === "pattern") { this.fromUrl(event.detail.data); this.draw(); }
    else if (event.type === "tag") { this.fromTag(event.detail.data); this.draw(); }
  }
  validate(d) { return !!(d.url || d.id || d.src); }
  save() {
    const d = { ...this.data };
    if (this.cap) d.caption = this.cap.innerHTML.replace(/<br>$/, "").trim();
    return d;
  }
}
class ImageBlock extends MediaBlock {
  static get toolbox() { return { title: "Image", icon: ICON.image }; }
  static get pasteConfig() { return { tags: [{ img: { src: true, alt: true } }], files: { mimeTypes: IMG_TYPES }, patterns: { image: /^https?:\/\/\S+\.(?:png|jpe?g|gif|webp|avif)(?:\?\S*)?$/i } }; }
  get kind() { return "image"; }
  accept() { return IMG_TYPES.join(","); }
  hasMedia() { return !!this.data.url; }
  clear() { this.data.url = ""; }
  setFile(p) { this.data.url = p; }
  fromUrl(u) { if (!/^https?:\/\/\S+$/.test(u)) return false; this.data.url = u; return true; }
  fromTag(el) { this.data.url = el.getAttribute("src") || ""; this.data.alt = el.getAttribute("alt") || ""; }
  badUrl() { return "Paste a full image link that starts with https://"; }
  pickerHTML() { return `<button type="button" class="btn" data-upload>${ICON.image.replace("<svg", '<svg width="16" height="16"')} Upload image</button><div class="or">drop an image here, or paste a link and press enter</div><input type="url" placeholder="https://…" aria-label="Image link">`; }
  mediaEl() { const img = document.createElement("img"); img.src = mediaSrc(this.data.url); img.alt = this.data.alt || ""; fallbackToRaw(img, this.data.url); return img; }
  extraTools(add) {
    add(ICON.alt, this.data.alt ? `Alt text: ${this.data.alt}` : "Add alt text (describes the image for screen readers)", !!this.data.alt, () => {
      const v = prompt("Describe the image for people who can't see it:", this.data.alt || "");
      if (v !== null) { this.data.alt = v.trim(); this.draw(); this.changed(); }
    });
  }
}
function parseVideoUrl(u) {
  let m = u.match(/(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/);
  if (m) return { service: "youtube", id: m[1] };
  m = u.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (m) return { service: "vimeo", id: m[1] };
  return null;
}
const embedUrl = d => d.service === "youtube" ? `https://www.youtube-nocookie.com/embed/${d.id}` : `https://player.vimeo.com/video/${d.id}`;
class VideoBlock extends MediaBlock {
  static get toolbox() { return { title: "Video", icon: ICON.video }; }
  static get pasteConfig() { return { files: { mimeTypes: VID_TYPES }, patterns: { video: /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch|shorts|live|embed)\S*|youtu\.be\/\S+|vimeo\.com\/\S+)$/i } }; }
  constructor(o) { super(o); if (!this.data.size) this.data.size = "l"; }
  get kind() { return "video"; }
  accept() { return VID_TYPES.join(","); }
  hasMedia() { return !!(this.data.id || this.data.src); }
  clear() { delete this.data.id; delete this.data.src; delete this.data.service; }
  setFile(p) { this.data.service = "file"; this.data.src = p; delete this.data.id; }
  fromUrl(u) { const v = parseVideoUrl(u); if (!v) return false; Object.assign(this.data, v); delete this.data.src; return true; }
  fromTag() {}
  badUrl() { return "That doesn't look like a YouTube or Vimeo link."; }
  pickerHTML() { return `<button type="button" class="btn" data-upload>${ICON.video.replace("<svg", '<svg width="16" height="16"')} Upload video</button><div class="or">or paste a YouTube or Vimeo link and press enter (files up to ${MAX_VIDEO_MB} MB; use YouTube for longer videos)</div><input type="url" placeholder="https://youtube.com/watch?v=…" aria-label="Video link">`; }
  mediaEl() {
    if (this.data.service === "file") { const v = document.createElement("video"); v.src = mediaSrc(this.data.src); v.controls = true; v.playsInline = true; v.preload = "metadata"; fallbackToRaw(v, this.data.src); return v; }
    const f = document.createElement("div"); f.className = "video-frame";
    f.innerHTML = `<iframe src="${esc(embedUrl(this.data))}" title="video" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" allow="encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
    return f;
  }
}

// ---------- HTML <-> blocks ----------
const toEd = h => String(h || "").replace(/<(\/?)strong>/g, "<$1b>").replace(/<(\/?)em>/g, "<$1i>").replace(/<code>/g, '<code class="inline-code">').replace(/\s*\n\s*/g, " ").trim();
const fromEd = h => String(h || "").replace(/<(\/?)b>/g, "<$1strong>").replace(/<(\/?)i>/g, "<$1em>").replace(/<code class="inline-code">/g, "<code>").replace(/&nbsp;/g, " ").replace(/(<br\s*\/?>\s*)+$/, "").trim();
function listItems(listEl) {
  return [...listEl.children].filter(li => li.tagName === "LI").map(li => {
    const nested = [...li.children].find(c => c.tagName === "UL" || c.tagName === "OL");
    const c = li.cloneNode(true); [...c.children].forEach(x => { if (x.tagName === "UL" || x.tagName === "OL") x.remove(); });
    return { content: toEd(c.innerHTML.replace(/^\s*<p>([\s\S]*)<\/p>\s*$/, "$1")), meta: {}, items: nested ? listItems(nested) : [] };
  });
}
function figureToBlock(el) {
  const cls = el.className || "";
  const align = (cls.match(/align-(left|right|center|wide|full)/) || [])[1] || "center";
  const size = (cls.match(/size-([sml])/) || [])[1] || "l";
  const cap = el.querySelector("figcaption"); const caption = cap ? toEd(cap.innerHTML) : "";
  const iframe = el.querySelector("iframe"), video = el.querySelector("video"), img = el.querySelector("img");
  if (iframe) { const v = parseVideoUrl(iframe.getAttribute("src") || ""); if (v) return { type: "video", data: { ...v, caption, align, size } }; }
  if (video) return { type: "video", data: { service: "file", src: video.getAttribute("src") || (video.querySelector("source") || {}).src || "", caption, align, size } };
  if (img) return { type: "image", data: { url: img.getAttribute("src") || "", alt: img.getAttribute("alt") || "", caption, align, size } };
  return { type: "paragraph", data: { text: toEd(el.innerHTML) } };
}
function tableToBlock(t) {
  const rows = [...t.rows];
  return { type: "table", data: { withHeadings: !!t.tHead || (rows[0] && rows[0].cells[0] && rows[0].cells[0].tagName === "TH"), content: rows.map(r => [...r.cells].map(c => toEd(c.innerHTML))) } };
}
function htmlToBlocks(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const blocks = [];
  [...doc.body.children].forEach(el => {
    const t = el.tagName;
    if (t === "P") {
      const imgs = [...el.querySelectorAll("img")];
      if (imgs.length && !el.textContent.trim()) imgs.forEach(img => blocks.push({ type: "image", data: { url: img.getAttribute("src") || "", alt: img.getAttribute("alt") || "", caption: "", align: "center", size: "l" } }));
      else if (el.innerHTML.trim()) blocks.push({ type: "paragraph", data: { text: toEd(el.innerHTML) } });
    } else if (/^H[1-6]$/.test(t)) blocks.push({ type: "header", data: { text: toEd(el.innerHTML), level: t === "H1" || t === "H2" ? 2 : 3 } });
    else if (t === "UL" || t === "OL") blocks.push({ type: "list", data: { style: t === "OL" ? "ordered" : "unordered", meta: {}, items: listItems(el) } });
    else if (t === "FIGURE") blocks.push(figureToBlock(el));
    else if (t === "TABLE") blocks.push(tableToBlock(el));
    else if (el.querySelector && el.querySelector("table")) blocks.push(tableToBlock(el.querySelector("table")));
    else if (t === "BLOCKQUOTE") {
      const cite = el.querySelector("cite"); const caption = cite ? toEd(cite.innerHTML) : ""; if (cite) cite.remove();
      const ps = [...el.querySelectorAll("p")];
      blocks.push({ type: "quote", data: { text: toEd(ps.length ? ps.map(p => p.innerHTML).join("<br>") : el.innerHTML), caption, alignment: "left" } });
    } else if (t === "HR") blocks.push({ type: "delimiter", data: {} });
    else if (t === "IMG") blocks.push({ type: "image", data: { url: el.getAttribute("src") || "", alt: el.getAttribute("alt") || "", caption: "", align: "center", size: "l" } });
    else if (t === "IFRAME" || t === "VIDEO") { const f = document.createElement("figure"); f.appendChild(el.cloneNode(true)); blocks.push(figureToBlock(f)); }
    else if (el.textContent.trim()) blocks.push({ type: "paragraph", data: { text: toEd(el.innerHTML) } });
  });
  return blocks;
}
function listHtml(style, items) {
  const tag = style === "ordered" ? "ol" : "ul";
  return `<${tag}>` + items.map(it => typeof it === "string" ? `<li>${fromEd(it)}</li>` : `<li>${fromEd(it.content)}${it.items && it.items.length ? listHtml(style, it.items) : ""}</li>`).join("") + `</${tag}>`;
}
function figureHtml(d, inner) {
  const cls = ["article-figure", `align-${d.align || "center"}`];
  if (["left", "right", "center"].includes(d.align || "center") && d.size && d.size !== "l") cls.push(`size-${d.size}`);
  if ((d.align === "left" || d.align === "right") && d.size === "l") cls.push("size-l");
  const cap = fromEd(d.caption);
  return `<figure class="${cls.join(" ")}">${inner}${cap ? `<figcaption>${cap}</figcaption>` : ""}</figure>`;
}
function blocksToHtml(blocks) {
  return blocks.map(b => {
    const d = b.data || {};
    switch (b.type) {
      case "paragraph": { const t = fromEd(d.text); return t ? `<p>${t}</p>` : ""; }
      case "header": { const t = fromEd(d.text); const l = d.level === 3 ? 3 : 2; return t ? `<h${l}>${t}</h${l}>` : ""; }
      case "list": return d.items && d.items.length ? listHtml(d.style, d.items) : "";
      case "image": return d.url ? figureHtml(d, `<img src="${esc(d.url)}" alt="${esc(d.alt || "")}">`) : "";
      case "video":
        if (d.service === "file" && d.src) return figureHtml(d, `<video src="${esc(d.src)}" controls playsinline preload="metadata"></video>`);
        if (d.id) return figureHtml(d, `<div class="video-frame"><iframe src="${esc(embedUrl(d))}" title="video" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" allow="encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>`);
        return "";
      case "quote": { const t = fromEd(d.text); const c = fromEd(d.caption); return t ? `<blockquote><p>${t}</p>${c ? `<cite>${c}</cite>` : ""}</blockquote>` : ""; }
      case "delimiter": return "<hr>";
      case "table": {
        const rows = (d.content || []).filter(r => r.some(c => String(c).trim()));
        if (!rows.length) return "";
        const cell = (tag, c) => `<${tag}>${fromEd(c)}</${tag}>`;
        const head = d.withHeadings ? `<thead><tr>${rows[0].map(c => cell("th", c)).join("")}</tr></thead>` : "";
        const body = (d.withHeadings ? rows.slice(1) : rows).map(r => `<tr>${r.map(c => cell("td", c)).join("")}</tr>`).join("");
        return `<table>${head}<tbody>${body}</tbody></table>`;
      }
      default: return "";
    }
  }).filter(Boolean).join("\n\n")
    // keep Jekyll's template language from touching article text
    .replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
}

// ---------- app state ----------
let articles = [];   // {id, path, sha, meta}
let sections = [], sectionsSha = null;
let editor = null, current = null, dirty = false;
const leaveGuard = e => { if (dirty) { e.preventDefault(); e.returnValue = ""; } };
window.addEventListener("beforeunload", leaveGuard);
window.addEventListener("scroll", () => { const b = document.querySelector(".bar"); if (b) b.classList.toggle("scrolled", scrollY > 4); }, { passive: true });

async function loadAll() {
  const [list, sec] = await Promise.all([
    gh(`${contentsPath("_articles")}?ref=${BRANCH}`).catch(e => { if (e.status === 404) return []; throw e; }),
    readFile("_data/sections.yml").catch(() => ({ text: "", sha: null })),
  ]);
  sections = parseSections(sec.text); sectionsSha = sec.sha;
  const files = list.filter(f => f.type === "file" && /\.(html|md)$/.test(f.name));
  articles = await Promise.all(files.map(async f => {
    const { text, sha } = await readFile(f.path);
    const { meta, body } = parseArticle(text);
    return { id: f.name.replace(/\.(html|md)$/, ""), path: f.path, sha, meta, body };
  }));
  articles.sort((a, b) => String(b.meta.date).localeCompare(String(a.meta.date)));
}

// ---------- router ----------
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
let lastHash = location.hash;
window.addEventListener("hashchange", () => {
  if (dirty && !confirm("You have unsaved changes. Leave without saving?")) { history.replaceState(null, "", lastHash || "#"); return; }
  route();
});
async function route() {
  lastHash = location.hash;
  if (editor) { try { editor.destroy(); } catch (e) {} editor = null; }
  dirty = false; current = null;
  if (!token) return hasVault() ? unlockView() : signIn();
  bumpIdle();
  const h = location.hash.slice(1);
  if (h === "sections") return sectionsView();
  if (h === "new") return editView(null);
  if (h.startsWith("edit/")) return editView(decodeURIComponent(h.slice(5)));
  return libraryView();
}

// ---------- sign in ----------
function signIn(msg = "") {
  const newKey = "https://github.com/settings/personal-access-tokens/new?name=etharic.com%20editor&description=Edit%20articles%20on%20etharic.com&target_name=etharic&expires_in=90&contents=write";
  $app.innerHTML = `<div class="signin">
    <h1>Article editor</h1>
    <p class="muted">Connect a GitHub key that can edit only your website's files, then lock it with a passphrase. You do this once per device.</p>
    <ol>
      <li>Open <a href="${newKey}" target="_blank" rel="noopener"><b>GitHub → new fine-grained key</b></a>.</li>
      <li>Under <b>Repository access</b> choose <b>Only select repositories</b> → <b>${REPO}</b>.</li>
      <li>Under <b>Permissions → Contents</b> choose <b>Read and write</b>. Leave everything else off.</li>
      <li>Keep the <b>90-day</b> expiry, click <b>Generate token</b>, copy it and paste it here.</li>
    </ol>
    <div class="field"><label for="tok">GitHub key</label><input id="tok" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…"></div>
    <div class="field" style="margin-top:12px"><label for="pp">Passphrase for this device (at least 10 characters)</label><input id="pp" type="password" autocomplete="new-password"></div>
    <div class="field" style="margin-top:12px"><label for="pp2">Repeat passphrase</label><div class="row"><input id="pp2" type="password" autocomplete="new-password"><button class="btn primary" id="go">Connect</button></div></div>
    <div class="err" id="err">${esc(msg)}</div>
    <p class="note">The key is stored only encrypted with your passphrase, and is sent only to GitHub. It can't touch your other repositories or your account. The editor locks when you close the tab or after 15 idle minutes; ${MAX_TRIES} wrong passphrases erase the key from this device. To cut off every device at once, delete the key on GitHub.</p>
  </div>`;
  const go_ = async () => {
    const t = document.getElementById("tok").value.trim(); const err = document.getElementById("err");
    const pp = document.getElementById("pp").value, pp2 = document.getElementById("pp2").value;
    if (!t) return;
    if (!t.startsWith("github_pat_")) { err.textContent = "Use a fine-grained key (it starts with github_pat_). Classic keys can reach your whole account."; return; }
    if (pp.length < 10) { err.textContent = "Choose a passphrase of at least 10 characters."; return; }
    if (pp !== pp2) { err.textContent = "The two passphrases don't match."; return; }
    err.textContent = "Checking…";
    token = t;
    try {
      const r = await gh(`/repos/${OWNER}/${REPO}`);
      if (!r.permissions || !r.permissions.push) { token = ""; err.textContent = "That key can read the site but can't save. Give it Contents: Read and write."; return; }
      await sealToken(t, pp); token = t;
      go("#"); route();
    } catch (e) { token = ""; if (e.message !== "unauthorized") err.textContent = e.status === 404 ? `That key doesn't have access to ${REPO}.` : "GitHub didn't accept that key. Check you copied all of it."; else err.textContent = "GitHub didn't accept that key. Check you copied all of it."; }
  };
  document.getElementById("go").onclick = go_;
  document.getElementById("pp2").onkeydown = e => { if (e.key === "Enter") go_(); };
}
function unlockView(msg = "") {
  $app.innerHTML = `<div class="signin">
    <h1>Article editor</h1>
    <p class="muted">Enter your passphrase to unlock the editor on this device.</p>
    <div class="field"><label for="pp">Passphrase</label><div class="row"><input id="pp" type="password" autocomplete="current-password" autofocus><button class="btn primary" id="go">Unlock</button></div></div>
    <div class="err" id="err">${esc(msg)}</div>
    <p class="note"><a href="#" id="reset">Use a different key</a> (erases the saved key from this device).</p>
  </div>`;
  const pp = document.getElementById("pp"); pp.focus();
  const go_ = async () => {
    const err = document.getElementById("err"); if (!pp.value) return;
    err.textContent = "Unlocking…";
    const t = await openVault(pp.value);
    if (t === null) return signIn(`${MAX_TRIES} wrong passphrases: the key was erased from this device. Connect it again.`);
    if (t === false) { const v = JSON.parse(localStorage.getItem(VAULT_KEY)); err.textContent = `Wrong passphrase. ${MAX_TRIES - v.tries} tries left before the key is erased.`; pp.select(); return; }
    token = t; route();
  };
  document.getElementById("go").onclick = go_;
  pp.onkeydown = e => { if (e.key === "Enter") go_(); };
  document.getElementById("reset").onclick = e => { e.preventDefault(); if (confirm("Erase the saved key from this device?")) { saveToken(""); signIn(); } };
}

// ---------- library ----------
const barHTML = (left, right = "") => `<header class="bar"><a class="brand" href="#">etharic <span>editor</span></a>${left}<span class="grow"></span>${right}</header>`;
let libFilter = "all", libQuery = "";
async function libraryView() {
  $app.innerHTML = barHTML("", "") + `<main class="lib"><p class="muted">Loading articles…</p></main>`;
  try { await loadAll(); } catch (e) { if (e.message !== "unauthorized") $app.querySelector(".lib").innerHTML = `<p class="muted">Couldn't load articles: ${esc(e.message)}. <a href="#" id="retry">Try again</a></p>`; const r = document.getElementById("retry"); if (r) r.onclick = ev => { ev.preventDefault(); route(); }; return; }
  const secLabel = k => (sections.find(s => s.key === k) || {}).label || k || "no section";
  const draw = () => {
    const ql = libQuery.toLowerCase();
    const shown = articles.filter(a => (libFilter === "all" || (libFilter === "drafts" ? a.meta.draft : a.meta.section === libFilter)) && (!ql || String(a.meta.title).toLowerCase().includes(ql)));
    $app.innerHTML = barHTML("", `<a class="btn quiet" href="#sections">Sections</a><button class="btn quiet" id="lock">Lock</button><button class="btn quiet" id="out">Sign out</button><a class="btn primary" href="#new">New article</a>`) +
      `<main class="lib"><div class="lib-head"><h1>Articles</h1><span class="muted" style="font-size:.85rem">${articles.length} total · ${articles.filter(a => a.meta.draft).length} drafts</span></div>
      <input class="search" type="search" placeholder="Search titles" value="${esc(libQuery)}" aria-label="Search titles">
      <div class="filters">${[["all", "All"], ["drafts", "Drafts"], ...sections.map(s => [s.key, s.label])].map(([k, l]) => `<button class="chip ${libFilter === k ? "on" : ""}" data-f="${esc(k)}">${esc(l)}</button>`).join("")}</div>
      <div class="rows">${shown.map(a => `<a class="row-a" href="#edit/${encodeURIComponent(a.id)}">${a.meta.image ? `<img src="${esc(mediaSrc(a.meta.image))}" alt="" loading="lazy">` : `<span class="noimg"></span>`}<div><div class="t">${esc(a.meta.title || a.id)}</div><div class="m">${esc(secLabel(a.meta.section))} · ${esc(fmtDate(a.meta.date))}</div></div>${a.meta.draft ? `<span class="pill">draft</span>` : `<span class="pill live">live</span>`}</a>`).join("") || `<div class="empty">No articles here yet.</div>`}</div></main>`;
    const s = $app.querySelector(".search");
    s.oninput = () => { libQuery = s.value; const pos = s.selectionStart; draw(); const n = $app.querySelector(".search"); n.focus(); n.setSelectionRange(pos, pos); };
    $app.querySelectorAll(".chip").forEach(c => c.onclick = () => { libFilter = c.dataset.f; draw(); });
    document.getElementById("lock").onclick = () => lock();
    document.getElementById("out").onclick = () => { if (confirm("Sign out and erase the saved key from this device?")) { saveToken(""); route(); } };
  };
  draw();
}

// ---------- sections ----------
async function sectionsView() {
  $app.innerHTML = barHTML(`<a class="btn quiet" href="#">← Articles</a>`) + `<main class="lib"><p class="muted">Loading…</p></main>`;
  try { await loadAll(); } catch (e) { return; }
  let list = sections.map(s => ({ ...s, existing: true }));
  let changed = false;
  const used = k => articles.filter(a => a.meta.section === k).length;
  const draw = () => {
    $app.innerHTML = barHTML(`<a class="btn quiet" href="#" id="back">← Articles</a>`, `<span class="status">${changed ? "unsaved changes" : ""}</span><button class="btn primary" id="save" ${changed ? "" : "disabled"}>Save sections</button>`) +
      `<main class="lib"><div class="lib-head"><h1>Sections</h1><button class="btn" id="add">Add section</button></div>
      <p class="muted" style="font-size:.88rem;margin-top:-6px">The groups on your work page, in this order. Each has a sticker image and a one-line description.</p>
      ${list.map((s, i) => `<div class="sec-row" data-i="${i}">
        <button class="stk" data-stk title="Change sticker image">${s.sticker ? `<img src="${esc(mediaSrc(s.sticker))}" alt="">` : ""}</button>
        <div class="fields"><div class="field"><label>Name</label><input data-k="label" value="${esc(s.label)}"></div>
        <div class="field"><label>Description</label><textarea data-k="description" rows="2">${esc(s.description)}</textarea></div>
        <div class="key">${s.existing ? `${esc(s.key)} · ${used(s.key)} article${used(s.key) === 1 ? "" : "s"}` : "new"}</div></div>
        <div class="ctl"><button class="btn quiet" data-up ${i ? "" : "disabled"} title="Move up">↑</button><button class="btn quiet" data-down ${i < list.length - 1 ? "" : "disabled"} title="Move down">↓</button><button class="btn quiet danger" data-del title="Remove">✕</button></div>
      </div>`).join("")}</main>`;
    const mark = () => { changed = true; const b = document.getElementById("save"); b.disabled = false; $app.querySelector(".status").textContent = "unsaved changes"; };
    $app.querySelectorAll(".sec-row").forEach(row => {
      const i = +row.dataset.i, s = list[i];
      row.querySelectorAll("[data-k]").forEach(inp => inp.oninput = () => { s[inp.dataset.k] = inp.value; mark(); });
      row.querySelector("[data-up]").onclick = () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; changed = true; draw(); };
      row.querySelector("[data-down]").onclick = () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; changed = true; draw(); };
      row.querySelector("[data-del]").onclick = () => {
        if (s.existing && used(s.key)) return toast(`Move its ${used(s.key)} article(s) to another section first.`, true, 4500);
        list.splice(i, 1); changed = true; draw();
      };
      row.querySelector("[data-stk]").onclick = async () => {
        const f = await pickFile(IMG_TYPES.join(",")); if (!f) return;
        try { const { path, done } = await uploadMedia(f, "image"); s.sticker = path.slice(1); changed = true; draw(); toast("Uploading sticker…"); await done; toast("Sticker uploaded."); } catch (e) { toast(e.message, true); }
      };
    });
    document.getElementById("add").onclick = () => { list.push({ key: "", label: "", description: "", sticker: "" }); changed = true; draw(); const ins = $app.querySelectorAll('[data-k="label"]'); ins[ins.length - 1].focus(); };
    document.getElementById("back").onclick = e => { if (changed && !confirm("Leave without saving the sections?")) e.preventDefault(); };
    document.getElementById("save").onclick = async () => {
      const keys = new Set();
      for (const s of list) {
        s.label = (s.label || "").trim();
        if (!s.label) return toast("Every section needs a name.", true);
        if (!s.key) { let k = slugify(s.label) || "section", n = 2; while (keys.has(k) || list.some(o => o !== s && o.key === k)) k = `${slugify(s.label)}-${n++}`; s.key = k; }
        keys.add(s.key);
      }
      try {
        await Promise.all([...pending]);
        sectionsSha = await writeFile("_data/sections.yml", utf8ToB64(sectionsFile(list)), "Update sections", sectionsSha);
        list.forEach(s => s.existing = true); sections = list.map(({ existing, ...s }) => s); changed = false; draw();
        toast("Sections saved. The site updates in about a minute.");
      } catch (e) { toast(e.status === 409 ? "Sections changed elsewhere. Reload and try again." : `Couldn't save: ${e.message}`, true, 5000); }
    };
  };
  draw();
}

// ---------- article editor ----------
async function editView(id) {
  $app.innerHTML = barHTML(`<a class="btn quiet" href="#">← Articles</a>`) + `<main class="ed"><p class="muted">Loading…</p></main>`;
  if (!articles.length || !sections.length) { try { await loadAll(); } catch (e) { return; } }
  let art = id ? articles.find(a => a.id === id) : null;
  if (id && !art) { $app.querySelector(".ed").innerHTML = `<p class="muted">That article doesn't exist. <a href="#">Back to articles</a></p>`; return; }
  if (art) { // always edit the latest saved copy
    try { const f = await readFile(art.path); const p = parseArticle(f.text); Object.assign(art, { sha: f.sha, meta: p.meta, body: p.body }); } catch (e) { if (e.message === "unauthorized") return; }
  }
  const isNew = !art;
  const meta = art ? { ...art.meta } : { title: "", date: todayISO(), section: (sections[0] || {}).key || "", image: "", draft: true };
  current = { art, meta, isNew };
  const backup = JSON.parse(localStorage.getItem(BACKUP_KEY(id || "new")) || "null");
  const canRestore = backup && (isNew || backup.sha === art.sha);

  $app.innerHTML = barHTML(`<a class="btn quiet" href="#">← Articles</a>`,
    `<span class="status" id="status"></span>
     <button class="btn" id="save2"></button><button class="btn primary" id="save1"></button>`) +
    `<main class="ed">
      ${canRestore ? `<div class="restore"><span>You have unsaved changes from ${new Date(backup.at).toLocaleString()}.</span><button class="btn" id="rs-yes">Restore them</button><button class="btn quiet" id="rs-no">Discard</button></div>` : ""}
      <div class="meta">
        <div class="cover"><div class="thumb" id="thumb">${meta.image ? "" : "no image"}</div><div class="txt"><b>Card image</b>Shown on the article's card on your homepage and work page.<div class="acts"><button class="btn" id="img-up">${meta.image ? "Change" : "Upload"}</button>${meta.image ? `<button class="btn quiet" id="img-rm">Remove</button>` : ""}</div></div></div>
        <div class="field"><label for="m-sec">Section</label><select id="m-sec">${sections.map(s => `<option value="${esc(s.key)}" ${s.key === meta.section ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select></div>
        <div class="field"><label for="m-date">Date</label><input id="m-date" type="date" value="${esc(meta.date)}"></div>
        <div class="field"><label>Web address</label><input id="m-slug" value="${esc(isNew ? "" : id)}" ${isNew ? 'placeholder="made from the title"' : "readonly"} title="${isNew ? "Set when you first save" : "Fixed once published, so links keep working"}"></div>
        ${isNew ? "" : `<div class="links">${meta.draft ? "" : `<a href="${SITE}/#work-post-${encodeURIComponent(id)}" target="_blank" rel="noopener">View on etharic.com ↗</a>`}<button type="button" id="del">Delete article</button></div>`}
      </div>
      <textarea class="title" id="m-title" rows="1" placeholder="Title">${esc(meta.title)}</textarea>
      <div class="sub" id="wc"></div>
      ${isNew ? `<p class="hint">Write below. Press <kbd>/</kbd> or the <kbd>+</kbd> on an empty line to add a chapter heading, image, video, list, quote, table or divider. Drag blocks by the <kbd>⋮⋮</kbd> handle to reorder. Hover an image or video to place it left, right, center, wide or full width.</p>` : ""}
      <div id="editor"></div>
    </main>
    <nav class="outline" aria-label="Chapters"><h4>Chapters</h4><div id="outline"></div></nav>`;

  const $ = s => document.getElementById(s);
  const status = t => { $("status").textContent = t; };
  const setButtons = () => {
    $("save1").textContent = meta.draft ? "Publish" : "Update";
    $("save2").textContent = meta.draft ? "Save draft" : "Unpublish";
  };
  setButtons();
  const thumb = () => { const t = $("thumb"); t.style.backgroundImage = meta.image ? `url("${mediaSrc(meta.image).replace(/"/g, "%22")}")` : ""; t.textContent = meta.image ? "" : "no image"; };
  thumb();
  // "unsaved" means: differs from the last saved copy (Editor.js also reports changes that aren't edits)
  let savedSnap = null;
  const snapshot = async () => { const data = await editor.save(); return { data, snap: JSON.stringify(readMeta()) + blocksToHtml(data.blocks) }; };
  const markDirty = () => { scheduleBackup(); };
  let bTimer;
  const scheduleBackup = () => { clearTimeout(bTimer); bTimer = setTimeout(async () => {
    if (!editor) return;
    try {
      const { data, snap } = await snapshot();
      if (savedSnap === null) savedSnap = snap;
      dirty = snap !== savedSnap;
      if (dirty) { status("unsaved changes"); localStorage.setItem(BACKUP_KEY(id || "new"), JSON.stringify({ sha: art && art.sha, at: Date.now(), meta: readMeta(), blocks: data.blocks })); }
      else { status(meta.draft ? (art ? "draft" : "new draft") : "live"); localStorage.removeItem(BACKUP_KEY(id || "new")); }
    } catch (e) {}
    updateOutline(); }, 400); };
  const readMeta = () => ({ ...meta, title: $("m-title").value.trim(), section: $("m-sec").value, date: $("m-date").value || todayISO() });

  const title = $("m-title");
  const fit = () => { title.style.height = "auto"; title.style.height = title.scrollHeight + "px"; };
  fit(); title.oninput = () => { fit(); markDirty(); };
  title.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); editor && editor.focus(); } };
  ["m-sec", "m-date", "m-slug"].forEach(k => $(k).oninput = markDirty);
  $("img-up").onclick = async () => {
    const f = await pickFile(IMG_TYPES.join(",")); if (!f) return;
    try { const { path, done } = await uploadMedia(f, "image"); meta.image = path; thumb(); markDirty(); status("uploading image…"); await done; status("unsaved changes"); }
    catch (e) { toast(e.message, true); }
  };
  if ($("img-rm")) $("img-rm").onclick = () => { meta.image = ""; thumb(); markDirty(); };

  let blocks = art ? htmlToBlocks(art.body) : [];
  if (canRestore) {
    $("rs-yes").onclick = async () => { Object.assign(meta, backup.meta); title.value = meta.title; fit(); $("m-sec").value = meta.section; $("m-date").value = meta.date; thumb(); setButtons(); await editor.render({ blocks: backup.blocks }); document.querySelector(".restore").remove(); markDirty(); updateOutline(); };
    $("rs-no").onclick = () => { localStorage.removeItem(BACKUP_KEY(id || "new")); document.querySelector(".restore").remove(); };
  }

  editor = new EditorJS({
    holder: "editor",
    data: { blocks },
    placeholder: "Write, or press / for headings, images, video…",
    minHeight: 120,
    inlineToolbar: ["bold", "italic", "link", "inlineCode"],
    tools: {
      header: { class: Header, config: { levels: [2, 3], defaultLevel: 2, placeholder: "Heading" }, toolbox: [{ title: "Chapter heading", icon: ICON.h2, data: { level: 2 } }, { title: "Subheading", icon: ICON.h3, data: { level: 3 } }] },
      image: { class: ImageBlock },
      video: { class: VideoBlock },
      list: { class: EditorjsList, inlineToolbar: true, config: { defaultStyle: "unordered", maxLevel: 3 }, toolbox: [{ title: "Bulleted list", data: { style: "unordered" } }, { title: "Numbered list", data: { style: "ordered" } }] },
      quote: { class: Quote, inlineToolbar: true, config: { quotePlaceholder: "Quote", captionPlaceholder: "Who said it (optional)" } },
      table: { class: Table, inlineToolbar: true, config: { rows: 3, cols: 2, withHeadings: true } },
      delimiter: { class: Delimiter, toolbox: { title: "Divider" } },
      inlineCode: { class: InlineCode },
    },
    onChange: () => markDirty(),
    onReady: async () => { try { new DragDrop(editor); } catch (e) {} if (!isNew) savedSnap = (await snapshot()).snap; updateOutline(); updateWords(); },
  });

  const updateWords = async () => {
    if (!editor) return;
    const txt = [...document.querySelectorAll("#editor .ce-block")].map(b => b.innerText).join(" ");
    const n = (txt.match(/\S+/g) || []).length;
    $("wc").textContent = `${fmtDate($("m-date").value)} · ${n} words` + (n ? ` · ${Math.max(1, Math.round(n / 220))} min read` : "");
  };
  const updateOutline = () => {
    updateWords();
    const hs = [...document.querySelectorAll("#editor .ce-header")];
    $("outline").innerHTML = hs.length ? "" : `<p class="none">Add a chapter heading to split the article into chapters.</p>`;
    hs.forEach(h => { const b = document.createElement("button"); b.className = h.tagName === "H3" ? "h3" : ""; b.textContent = h.textContent.trim() || "(empty heading)"; b.onclick = () => h.scrollIntoView({ behavior: "smooth", block: "center" }); $("outline").appendChild(b); });
  };

  async function save(publish) {
    const m = readMeta(); m.draft = !publish;
    if (!m.title) { toast("Give the article a title first.", true); title.focus(); return; }
    if (!m.section) { toast("Pick a section first.", true); return; }
    ["save1", "save2"].forEach(b => $(b).disabled = true);
    status(pending.size ? "finishing uploads…" : "saving…");
    try {
      await Promise.all([...pending]);
      const data = await editor.save();
      const body = blocksToHtml(data.blocks);
      let sid = id;
      if (isNew && !current.savedId) {
        const want = slugify($("m-slug").value || m.title) || "article";
        sid = want; let n = 2; while (articles.some(a => a.id === sid)) sid = `${want}-${n++}`;
      } else if (isNew) sid = current.savedId;
      const path = art ? art.path : `_articles/${sid}.html`;
      const sha = await writeFile(path, utf8ToB64(articleFile(m, body)), `${art ? (publish && meta.draft ? "Publish" : "Update") : "Add"} article: ${m.title}`, art && art.sha);
      Object.assign(meta, m);
      const rec = art || { id: sid, path };
      Object.assign(rec, { sha, meta: { ...m }, body });
      if (!art) { articles.unshift(rec); art = rec; current.savedId = sid; }
      current.art = art;
      localStorage.removeItem(BACKUP_KEY(id || "new"));
      savedSnap = JSON.stringify(readMeta()) + body; dirty = false; setButtons();
      status(publish ? "published · live in about a minute" : "saved as draft");
      toast(publish ? "Published. It will be live on etharic.com in about a minute." : "Saved. Drafts stay hidden from the site.");
      if (isNew) { history.replaceState(null, "", `#edit/${encodeURIComponent(sid)}`); lastHash = location.hash; }
    } catch (e) {
      status("not saved");
      toast(e.status === 409 || e.status === 422 ? "This article was changed elsewhere. Copy your text, reload, and try again." : `Couldn't save: ${e.message}`, true, 6000);
    } finally { ["save1", "save2"].forEach(b => $(b).disabled = false); }
  }
  $("save1").onclick = () => save(true);
  $("save2").onclick = () => save(false);
  document.onkeydown = e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && editor) { e.preventDefault(); save(!meta.draft); } };
  if ($("del")) $("del").onclick = async () => {
    if (!confirm(`Delete "${meta.title}"? It disappears from the site. (You can still recover it from the repository's history.)`)) return;
    try { await deleteFile(art.path, `Delete article: ${meta.title}`, art.sha); articles = articles.filter(a => a !== art); localStorage.removeItem(BACKUP_KEY(id)); dirty = false; toast("Deleted."); go("#"); }
    catch (e) { toast(`Couldn't delete: ${e.message}`, true); }
  };
  status(isNew ? "new draft" : meta.draft ? "draft" : "live");
}

route();
