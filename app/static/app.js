"use strict";

// --- helpers --------------------------------------------------------------
// localStorage = "stay logged in" (survives closing the tab); sessionStorage = just this session.
let adminAuth = sessionStorage.getItem("adminAuth") || localStorage.getItem("adminAuth") || null;
let myEntryId = localStorage.getItem("myEntryId") || "";  // viewer's chosen team

// Any entry id we've ever recorded -> that manager's current one. FPL Draft
// reissues entry ids at the season rollover and retires the old ones, so an id
// from a past season identifies nobody: it 404s on their site and it isn't what
// this season's data is keyed under. Everything that links to a manager goes
// through liveEntryId() so it lands on the right person either way.
let managerIndex = {};
const liveEntryId = (id) => (managerIndex[id] && managerIndex[id].id) || id;

// "player" (default) shows each manager's real name; "team" shows their FPL
// Draft team name instead. Older entries the site never re-saved may have no
// team name on record, so displayName() falls back to whatever name the
// caller already had rather than showing a blank.
let nameMode = localStorage.getItem("nameMode") || "player";

// Fixtures-only preference: hide every match but the viewer's own. Meaningless
// without a chosen team, so it's only ever shown/applied when myEntryId is set.
let myFixturesOnly = localStorage.getItem("myFixturesOnly") === "1";
function displayName(entryId, fallbackName) {
  const idx = managerIndex[entryId];
  if (nameMode === "team") return (idx && idx.team) || fallbackName;
  return (idx && idx.name) || fallbackName;
}

async function loadManagerIndex() {
  try {
    const d = await api("/api/custom/managers");
    managerIndex = (d && d.index) || {};
  } catch { managerIndex = {}; }   // fall back to raw ids rather than breaking the page
  // The viewer's saved "my team" is an entry id too, so it goes stale the same
  // way - left alone, a returning manager silently loses their highlighting.
  const mine = managerIndex[myEntryId];
  if (mine && String(mine.id) !== String(myEntryId)) {
    myEntryId = String(mine.id);
    localStorage.setItem("myEntryId", myEntryId);
  }
}
function storeAdminAuth(h, remember) {
  adminAuth = h;
  if (remember) { localStorage.setItem("adminAuth", h); sessionStorage.removeItem("adminAuth"); }
  else { sessionStorage.setItem("adminAuth", h); localStorage.removeItem("adminAuth"); }
}
function clearAdminAuth() {
  adminAuth = null; sessionStorage.removeItem("adminAuth"); localStorage.removeItem("adminAuth");
}

async function api(path, opts) {
  const headers = { "Content-Type": "application/json", ...(opts && opts.headers) };
  if (adminAuth) headers["Authorization"] = adminAuth;
  const res = await fetch(path, { ...opts, headers });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.detail) || res.statusText);
  return data;
}
const el = (id) => document.getElementById(id);
const app = () => el("app");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function toast(msg, isErr) {
  const t = el("toast");
  t.textContent = msg;
  t.className = "toast show" + (isErr ? " err" : "");
  setTimeout(() => (t.className = "toast"), 3200);
}
function help(title, bodyHtml) {
  return `<div class="help"><h4>ℹ️ ${esc(title)}</h4>${bodyHtml}</div>`;
}
function loadingHtml(label) {
  return `<div class="loading"><span class="spinner"></span> ${esc(label || "Loading…")}</div>`;
}
function errorHtml(msg) {
  return `<div class="error-box">⚠ ${esc(msg || "Something went wrong loading this.")}
    <span class="muted">Try refreshing, or check back in a moment.</span></div>`;
}
// Distinguishes "the app itself hit an error" from "Render's free tier spun this
// site down and it just needs a moment to wake back up" - /health reports how
// long the process has been running, so a very low number means it (almost
// certainly) just cold-started in response to this very visit. Being unable to
// reach /health at all points the same way - the container is still booting.
async function isLikelyColdStart() {
  try {
    const res = await fetch("/health", { cache: "no-store" });
    if (!res.ok) return true;
    const data = await res.json().catch(() => null);
    if (!data || typeof data.uptime_seconds !== "number") return true;
    return data.uptime_seconds < 90;
  } catch { return true; }
}
async function friendlyErrorHtml(genericMsg) {
  if (await isLikelyColdStart()) {
    return `<div class="error-box">💤 This site is hosted on Render's free tier, which spins down after a
      period of inactivity.
      <span class="muted">If it's been a while since your last visit, this page just needs a moment to
      wake up - refresh and try again.</span></div>`;
  }
  return errorHtml(genericMsg);
}
function timeAgo(iso) {
  if (!iso) return "not yet";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return d.toLocaleDateString();
}
// Ask the server to re-pull results if they're stale (server throttles this).
async function maybeRefresh() {
  try { const r = await api("/api/custom/refresh", { method: "POST" }); return !!r.synced; }
  catch { return false; }
}

// --- branding: league name drives the header AND the browser tab title ---
let leagueName = "Branksbowl";
function applyBranding(name) {
  leagueName = (name && name.trim()) || "Branksbowl";
  document.title = leagueName;                       // browser tab
  const b = document.querySelector(".brand");
  if (b) b.textContent = leagueName;                 // header top-left
}
async function loadBranding() {
  try { applyBranding((await api("/api/custom/settings")).league_name); }
  catch { /* keep the default already in the HTML */ }
}
// The header pencil (shown only on Setup when logged in) renames the league.
function initBrandEdit() {
  const be = el("brandEdit");
  if (!be) return;
  be.onclick = async () => {
    const name = prompt("League name:", leagueName);
    if (name === null) return;                     // cancelled
    if (!name.trim()) return toast("Name can't be empty", true);
    try { await api("/api/custom/settings", { method: "POST", body: JSON.stringify({ league_name: name.trim() }) }); }
    catch (e) { return toast(e.message, true); }
    applyBranding(name.trim());                    // updates header + tab at once
    toast("League name saved");
  };
}

// --- routing --------------------------------------------------------------
const views = {};
let selectedSeasonId = null;  // null = the current (active) season
let seasonsCache = [];
let managerProfileEntryId = null;   // set just before showing the profile "sub-page"
let previousViewBeforeProfile = "league";  // tab to return to via its Back button
// Bumped on every navigation. Async view/render functions capture the value
// current when they *started* and check it again right before touching the
// DOM - if it's changed, the user has since navigated elsewhere, so a slow
// response (a real-world issue on Render, where round-trips can lag) gets
// dropped instead of clobbering whatever's now on screen with stale content.
let renderToken = 0;
let leagueAdmin = false;  // true when the League view is being shown to a logged-in admin
function setView(name) {
  renderToken++;
  const _be = el("brandEdit"); if (_be) _be.style.display = "none";  // only shown on Setup
  document.querySelectorAll("#tabs button").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === name));
  // Setup only ever administers the current season - drop any archived selection.
  if (name === "setup" && selectedSeasonId !== null) {
    selectedSeasonId = null;
    const sel = el("seasonPicker"), cur = seasonsCache.find((s) => s.is_current);
    if (sel && cur) sel.value = String(cur.id);
  }
  if (views[name]) sessionStorage.setItem("activeView", name);
  (views[name] || (() => {}))();
}
document.querySelectorAll("#tabs button").forEach((b) =>
  b.addEventListener("click", () => setView(b.dataset.view)));

// While a gameweek's actually live, keep its scores moving without the user
// having to reload. Stops itself the moment the viewer navigates away
// (renderToken no longer matches), pauses entirely while the tab isn't
// visible (no point burning DB/API calls on a background tab nobody's
// looking at), and - since each tick decides for itself whether to keep
// going - naturally winds down once nothing's live any more instead of
// polling forever regardless of whether anything's actually happening.
let liveTickerTimer = null;
let activeTicker = null;  // { token, tick, intervalMs } while one's wanted

function armTicker() {
  if (liveTickerTimer) clearInterval(liveTickerTimer);
  if (!activeTicker) return;
  liveTickerTimer = setInterval(() => {
    if (!activeTicker || renderToken !== activeTicker.token) { stopLiveTicker(); return; }
    activeTicker.tick();
  }, activeTicker.intervalMs);
}

function startLiveTicker(token, tick, intervalMs = 60000) {
  activeTicker = { token, tick, intervalMs };
  if (document.visibilityState === "visible") armTicker();
}

function stopLiveTicker() {
  if (liveTickerTimer) { clearInterval(liveTickerTimer); liveTickerTimer = null; }
  activeTicker = null;
}

document.addEventListener("visibilitychange", () => {
  if (!activeTicker) return;
  if (document.visibilityState === "hidden") {
    if (liveTickerTimer) { clearInterval(liveTickerTimer); liveTickerTimer = null; }
  } else if (renderToken === activeTicker.token) {
    activeTicker.tick();  // catch up immediately on return, then resume ticking
    armTicker();
  } else {
    stopLiveTicker();
  }
});

// matchInPlay is the tight "a real match is being played right now" signal
// from the API - much narrower than "gameweek is current", which spans the
// whole multi-day round including the dead time between matches (e.g.
// Friday night to Saturday lunchtime). Keep polling while a match is live,
// plus a trailing hour after the *most recent* one - bonus points can land
// a while after full time - then go quiet again until the next match starts.
// This resets every time a match goes live, so a gameweek spread over
// several days still only polls during (and just after) each match, not
// for the whole multi-day span in between.
const LIVE_GRACE_MS = 60 * 60 * 1000;
let lastSeenLiveAt = null;

function shouldKeepPolling(matchInPlay) {
  if (matchInPlay) {
    lastSeenLiveAt = Date.now();
    return true;
  }
  return lastSeenLiveAt != null && (Date.now() - lastSeenLiveAt) < LIVE_GRACE_MS;
}

// A past (archived) season is picked by id; the current one is always "no param".
function seasonParam() { return selectedSeasonId ? `season_id=${selectedSeasonId}` : ""; }
function withSeason(path) {
  const qs = seasonParam();
  return qs ? path + (path.includes("?") ? "&" : "?") + qs : path;
}
function isArchivedSelected() { return selectedSeasonId !== null; }

async function populateSeasonPicker() {
  const sel = el("seasonPicker");
  if (!sel) return;
  try { seasonsCache = await api("/api/custom/seasons"); } catch { seasonsCache = []; }
  if (seasonsCache.length <= 1) { sel.style.display = "none"; return; }
  sel.style.display = "";
  sel.innerHTML = seasonsCache.map((s) =>
    `<option value="${s.id}">${esc(s.name)}${s.is_current ? "" : " (finished)"}</option>`).join("");
  const cur = seasonsCache.find((s) => s.is_current);
  sel.value = String(selectedSeasonId || (cur && cur.id) || seasonsCache[0].id);
  sel.onchange = () => {
    const chosen = seasonsCache.find((s) => String(s.id) === sel.value);
    selectedSeasonId = chosen && !chosen.is_current ? chosen.id : null;
    populateMePicker();  // refresh the team list for the newly-selected season
    const active = document.querySelector("#tabs button.active");
    if (active) setView(active.dataset.view);
  };
}

async function populateMePicker() {
  const sel = el("mePicker");
  if (!sel) return;
  let players = [];
  try {
    const st = await api(withSeason("/api/custom/status"));
    if (st.divisions) players = st.divisions.flatMap((d) => d.entries || []);
  } catch { /* leave empty */ }
  sel.innerHTML = '<option value="">Pick your team…</option>' +
    players.map((p) => `<option value="${p.entry_id}">${esc(displayName(p.entry_id, p.name))}</option>`).join("");
  if (myEntryId) sel.value = myEntryId;
  sel.onchange = () => {
    myEntryId = sel.value;
    if (myEntryId) localStorage.setItem("myEntryId", myEntryId);
    else localStorage.removeItem("myEntryId");
    const active = document.querySelector("#tabs button.active");
    if (active) setView(active.dataset.view);
  };
}

function initThemeToggle() {
  const btn = el("themeToggle");
  if (!btn) return;
  const sync = () => { btn.textContent = document.documentElement.getAttribute("data-theme") === "dark" ? "☀️" : "🌙"; };
  sync();
  btn.onclick = () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("theme", next);
    sync();
  };
}

function initNameToggle() {
  const btn = el("nameToggle");
  if (!btn) return;
  const sync = () => {
    btn.textContent = nameMode === "team" ? "🏷️" : "👤";
    btn.title = nameMode === "team" ? "Showing draft team names - click for player names"
                                     : "Showing player names - click for draft team names";
  };
  sync();
  btn.onclick = () => {
    nameMode = nameMode === "team" ? "player" : "team";
    localStorage.setItem("nameMode", nameMode);
    sync();
    populateMePicker();
    const active = document.querySelector("#tabs button.active");
    if (active) setView(active.dataset.view);
    else if (managerProfileEntryId != null) renderManagerProfile();
  };
}

// Setup is reached via the cog icon rather than a nav tab. Already-authenticated
// admins go straight to Setup; everyone else gets a popup login that then does.
function openLoginModal() {
  const modal = el("loginModal");
  modal.style.display = "flex";
  el("modal-user").value = ""; el("modal-pass").value = "";
  el("modal-user").focus();
}
function closeLoginModal() { el("loginModal").style.display = "none"; }

function initSetupCog() {
  const cog = el("setupCog");
  if (!cog) return;
  cog.onclick = async () => {
    if (await ensureAdmin()) setView("setup");
    else openLoginModal();
  };
  el("loginModalClose").onclick = closeLoginModal;
  el("loginModal").addEventListener("click", (e) => { if (e.target.id === "loginModal") closeLoginModal(); });
  const submit = async () => {
    const h = "Basic " + btoa(el("modal-user").value + ":" + el("modal-pass").value);
    try {
      const res = await fetch("/api/custom/auth-check", { headers: { Authorization: h } });
      if (!res.ok) throw 0;
    } catch { return toast("Invalid username or password", true); }
    const remember = el("modal-remember") && el("modal-remember").checked;
    storeAdminAuth(h, remember);
    closeLoginModal(); toast("Logged in"); refreshBadge(); setView("setup");
  };
  el("modal-login-btn").onclick = submit;
  el("modal-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
}

async function refreshBadge() {
  try {
    const st = await api("/api/custom/status");
    el("statusBadge").textContent = !st.has_season ? "Not set up"
      : st.fixtures_generated ? "🔒 Fixtures locked"
      : st.can_generate ? "Ready to generate"
      : st.both_filled ? `Awaiting ${st.teams_missing} more team${st.teams_missing === 1 ? "" : "s"}`
      : "Awaiting teams";
  } catch { el("statusBadge").textContent = ""; }
}

// ============================ SETUP =======================================
const ROSTER_ROWS = 7;

async function ensureAdmin() {
  if (!adminAuth) return false;
  try { await api("/api/custom/auth-check"); return true; }
  catch { clearAdminAuth(); return false; }
}

function renderLogin() {
  app().innerHTML = help("Admin login",
    "<p>The Setup page is admin-only. The <b>Fixtures</b> and <b>League</b> tabs are open to everyone.</p>") + `
    <div class="card" style="max-width:360px">
      <h3>Log in</h3>
      <label>Username</label><input id="lg-user" autocomplete="username">
      <label>Password</label><input id="lg-pass" type="password" autocomplete="current-password">
      <label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:13px">
        <input type="checkbox" id="lg-remember" style="width:auto"> Stay logged in</label>
      <div class="btns"><button class="btn" id="lg-btn">Log in</button></div>
    </div>`;
  const submit = async () => {
    const h = "Basic " + btoa(el("lg-user").value + ":" + el("lg-pass").value);
    try {
      const res = await fetch("/api/custom/auth-check", { headers: { Authorization: h } });
      if (!res.ok) throw 0;
    } catch { return toast("Invalid username or password", true); }
    storeAdminAuth(h, el("lg-remember") && el("lg-remember").checked);
    toast("Logged in"); refreshBadge(); views.setup();
  };
  el("lg-btn").onclick = submit;
  el("lg-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
}

views.setup = async function () {
  const token = renderToken;
  app().innerHTML = loadingHtml();
  const isAdmin = await ensureAdmin();
  if (token !== renderToken) return;
  if (!isAdmin) { renderLogin(); return; }
  const be = el("brandEdit"); if (be) be.style.display = "";  // reveal the rename pencil
  let st, seasons, mismatches;
  try {
    st = await api("/api/custom/status");
    seasons = await api("/api/custom/seasons").catch(() => []);
    mismatches = await api("/api/custom/score-mismatches").catch(() => []);
  } catch (e) {
    const msg = await friendlyErrorHtml("Couldn't load Setup - " + e.message);
    if (token === renderToken) app().innerHTML = msg;
    return;
  }
  if (token !== renderToken) return;
  const archivedSeasons = seasons.filter((sn) => !sn.is_current);
  const size = st.division_size || ROSTER_ROWS;
  const missing = (st.teams_missing != null) ? st.teams_missing : size * 2;
  const helpBox = help("Setup - enter teams, then generate",
    `<ol>
       <li><b>Team IDs</b> - ${size} per division (the number in a team's URL). Names are
         pulled from the site automatically; invalid ids are rejected on save.</li>
       <li><b>Save as you go</b> - you don't need every id at once. Save the ones you
         have and fill the blanks in later.</li>
       <li><b>Generate fixtures</b> - available once all ${size * 2} teams are in. Builds the
         random 36-gameweek schedule and <b>locks it</b> for the season (one time only).
         To redo it, start a new season instead.</li>
     </ol>`);

  const divs = st.divisions || [{ entries: [] }, { entries: [] }];
  const entriesA = (divs[0] && divs[0].entries) || [];
  const entriesB = (divs[1] && divs[1].entries) || [];
  const allPlayers = [...entriesA, ...entriesB];
  const locked = st.has_season && st.fixtures_generated;
  const rowCount = Math.max(size, entriesA.length, entriesB.length);

  const rows = (side, entries) => Array.from({ length: rowCount }, (_, i) => {
    const e = entries[i] || {};
    const iv = (e.entry_id != null) ? `value="${e.entry_id}"` : "";
    const nm = e.name ? esc(e.name) : "&mdash;";
    return `<div class="row" style="gap:8px;margin-bottom:6px;align-items:center">
        <div style="flex:1"><input id="${side}-id-${i}" placeholder="Team ID ${i + 1}" inputmode="numeric" ${iv} ${locked ? "disabled" : ""}></div>
        <div style="flex:2"><span class="muted" id="${side}-nm-${i}">${nm}</span></div>
      </div>`;
  }).join("");

  // Part-filled rosters are a normal, saveable state - say what's still missing
  // rather than warning about it.
  let sizeNote = "";
  if (!locked && !st.can_generate && st.has_season)
    sizeNote = `<p class="muted">Saved so far: Division A ${divs[0] ? divs[0].teams : 0}/${size},
      Division B ${divs[1] ? divs[1].teams : 0}/${size}. Blanks are fine - add the remaining
      ${missing} team ID${missing === 1 ? "" : "s"} whenever you get them.</p>`;

  // FPL Draft's own public API occasionally disagrees with its own website
  // about a finished gameweek's squad for a specific entry - nothing this
  // app can fix, so just flag it here rather than silently trusting a
  // number that might not match what managers see on the official site.
  const mismatchCard = (mismatches && mismatches.length) ? `<div class="card" style="margin-top:12px;border-color:var(--danger)">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <h3 style="margin:0">⚠️ Live score check</h3>
        ${mismatches.length > 1 ? `<button class="btn small" id="dismissAllMismatches">Dismiss all</button>` : ""}
      </div>
      <p class="muted">The site always shows FPL Draft's official score, so nothing here is wrong on the
        site. These are gameweeks where our live estimate (shown while matches are being played) worked
        out differently from the final official score - worth a look if the same thing keeps coming up.</p>
      <table><tbody>${mismatches.map((m) => `<tr>
          <td>${esc(m.manager_name)}</td>
          <td class="num">GW${m.gameweek}</td>
          <td class="num">live estimate: ${m.computed_points}</td>
          <td class="num">official: ${m.official_points}</td>
          <td class="num"><button class="btn small" data-dismiss-mismatch="${m.id}">Dismiss</button></td>
        </tr>`).join("")}</tbody></table>
    </div>` : "";

  app().innerHTML = helpBox + mismatchCard + `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
      <h2 style="margin:0">Setup</h2>
      <div style="display:flex;gap:8px">
        <button class="btn small" id="changePwBtn">Change password</button>
        <button class="btn small" id="logoutBtn">Log out</button>
      </div>
    </div>
    <div class="card" style="margin-top:12px">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <h3 style="margin:0">1. Your two divisions</h3>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${locked ? "" : '<button class="btn small" id="shuffleAcross" title="Shuffle teams across Division A and B">🔀 Shuffle across divisions</button>'}
          ${locked ? "" : '<button class="btn small" id="fillTest" title="Fill with random valid IDs for testing">🎲 Fill test IDs</button>'}
        </div>
      </div>
      <div class="two-col">
        <div><h4 style="color:var(--purple)">Division A ${locked ? "" : '<button class="btn small" id="shuffle-a" title="Randomise order">🔀</button>'}</h4>
          <div class="row" style="gap:8px"><div style="flex:1"><label>Team ID</label></div><div style="flex:2"><label>Player</label></div></div>
          ${rows("a", entriesA)}</div>
        <div><h4 style="color:var(--purple)">Division B ${locked ? "" : '<button class="btn small" id="shuffle-b" title="Randomise order">🔀</button>'}</h4>
          <div class="row" style="gap:8px"><div style="flex:1"><label>Team ID</label></div><div style="flex:2"><label>Player</label></div></div>
          ${rows("b", entriesB)}</div>
      </div>
      ${sizeNote}
      ${locked ? '<p class="muted">🔒 Teams locked for the season. Start a new season to change them.</p>'
               : '<div class="btns"><button class="btn" id="saveBtn">Save teams</button></div>'}
    </div>

    <div class="card" style="margin-top:18px">
      <h3>2. Generate the season</h3>
      ${locked
        ? "<p>🔒 <b>Fixtures generated and locked.</b> The schedule is fixed for the season.</p>"
        : st.can_generate
          ? `<p class="muted">All ${size * 2} teams are in - you're ready to generate.</p>`
          : `<p class="muted">Enabled once both divisions are full (${size} teams each) -
             ${missing} still to add.</p>`}
      <div class="btns">
        ${locked
          ? '<button class="btn green" id="syncBtn">Sync latest results</button>'
          : `<button class="btn green" id="genBtn" ${st.can_generate ? "" : "disabled"}>Generate fixtures (one time only)</button>`}
      </div>
    </div>

    ${locked ? `<div class="card" style="margin-top:18px">
      <h3>Swap a team</h3>
      <p class="muted">Replace one team with another - a wrong id, or a manager who's left. The
        schedule and results are kept, just re-pointed to the new team.</p>
      <div class="row">
        <div style="flex:2"><label>Team to replace</label>
          <select id="swapOld">${[...entriesA, ...entriesB].map((e) => `<option value="${e.entry_id}">${esc(e.name)}</option>`).join("")}</select></div>
        <div style="flex:1"><label>New team ID</label><input id="swapNew" inputmode="numeric" placeholder="e.g. 254949"></div>
        <div style="flex:0"><br><button class="btn pink" id="swapBtn">Swap</button></div>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <h3>Start a new season</h3>
      <p class="muted">Marks this season as finished - its table, fixtures and results stay viewable forever
        via the season picker in the top nav - and opens a blank Setup for a new one.</p>
      <label>New season name</label>
      <input id="newSeasonName" placeholder="e.g. Branksbowl 27/28">
      <div class="btns"><button class="btn" id="newSeasonBtn">Start new season</button></div>
    </div>` : ""}

    ${archivedSeasons.length ? `<div class="card" style="margin-top:18px">
      <h3>Finished seasons</h3>
      <p class="muted">Deleting a season removes its fixtures and results for good -
        there's no undo.</p>
      <table><tbody>${archivedSeasons.map((sn) => `<tr>
          <td>${esc(sn.name)}</td>
          <td class="muted" style="font-size:12px">finished ${timeAgo(sn.archived_at)}</td>
          <td class="num"><button class="btn small" data-rename-season="${sn.id}">Rename</button>
            <button class="btn small pink" data-del-season="${sn.id}" style="margin-left:6px">Delete</button></td>
        </tr>`).join("")}</tbody></table>
    </div>` : ""}

    <div class="card" style="margin-top:18px">
      <h3>Backup</h3>
      <p class="muted">Downloads every season's teams, fixtures and results as a JSON file - the
        part of this site that can't be regenerated if it ever breaks or needs re-hosting elsewhere. FPL
        reference data (players, teams, gameweeks) re-syncs on its own and doesn't need backing up.</p>
      <div class="btns"><button class="btn small" id="exportBtn">⬇️ Export data</button></div>

      <h4 style="margin-top:20px">Restore from a backup</h4>
      <p class="down" style="font-size:13px;margin:6px 0">⚠ Replaces <b>all</b> current league data (every
        season) with the file's contents. There's no undo - only do this to recover from data loss.</p>
      <label>Export file</label><input type="file" id="importFile" accept="application/json">
      <div class="btns"><button class="btn small pink" id="importBtn">⬆️ Import data</button></div>
    </div>`;

  el("logoutBtn").onclick = () => {
    clearAdminAuth();
    toast("Logged out"); refreshBadge(); views.setup();
  };
  if (el("dismissAllMismatches")) el("dismissAllMismatches").onclick = async () => {
    try { await api("/api/custom/score-mismatches/dismiss-all", { method: "POST" }); }
    catch (e) { return toast(e.message, true); }
    toast("All dismissed"); views.setup();
  };
  document.querySelectorAll("[data-dismiss-mismatch]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api(`/api/custom/score-mismatches/${btn.dataset.dismissMismatch}/dismiss`, { method: "POST" }); }
      catch (e) { return toast(e.message, true); }
      toast("Dismissed"); views.setup();
    };
  });
  if (el("swapBtn")) el("swapBtn").onclick = async () => {
    const oldId = el("swapOld").value;
    const newId = el("swapNew").value.trim();
    if (!/^\d+$/.test(newId)) return toast("Enter a numeric new team ID", true);
    const oldName = el("swapOld").options[el("swapOld").selectedIndex].text;
    if (!confirm(`Replace ${oldName} with team ${newId}? Fixtures and results stay, re-pointed to the new team.`)) return;
    const btn = el("swapBtn"); btn.disabled = true; btn.textContent = "Swapping…";
    try { await api("/api/custom/swap-team", { method: "POST", body: JSON.stringify({ old_entry_id: Number(oldId), new_entry_id: Number(newId) }) }); }
    catch (e) { btn.disabled = false; btn.textContent = "Swap"; return toast(e.message, true); }
    toast("Team swapped"); refreshBadge(); populateMePicker(); views.setup();
  };
  if (el("changePwBtn")) el("changePwBtn").onclick = async () => {
    const pw = prompt("New admin password (min 4 characters):");
    if (pw === null) return;
    if (pw.length < 4) return toast("Password must be at least 4 characters", true);
    try { await api("/api/custom/password", { method: "POST", body: JSON.stringify({ new_password: pw }) }); }
    catch (e) { return toast(e.message, true); }
    // Re-auth with the new password so the current session stays valid.
    const user = atob(adminAuth.slice(6)).split(":")[0];
    const remember = !!localStorage.getItem("adminAuth");
    storeAdminAuth("Basic " + btoa(user + ":" + pw), remember);
    toast("Password changed");
  };


  const collect = (side) => {
    const out = [];
    for (let i = 0; i < rowCount; i++) {
      const idv = el(`${side}-id-${i}`).value.trim();
      if (!idv) continue;
      if (!/^\d+$/.test(idv)) throw new Error(`Row ${i + 1}: team ID must be a number.`);
      out.push(Number(idv));
    }
    return out;
  };

  async function lookupName(side, i) {
    const inp = el(`${side}-id-${i}`), span = el(`${side}-nm-${i}`);
    if (!inp || !span) return;
    const v = inp.value.trim();
    if (!v) { span.textContent = "—"; span.className = "muted"; return; }
    if (!/^\d+$/.test(v)) { span.textContent = "must be a number"; span.className = "down"; return; }
    span.textContent = "looking up…"; span.className = "muted";
    try {
      const r = await api(`/api/custom/lookup?entry_id=${v}`);
      span.textContent = r.name; span.className = "";
    } catch { span.textContent = "not found"; span.className = "down"; }
  }
  if (!locked) ["a", "b"].forEach((side) => {
    for (let i = 0; i < rowCount; i++) {
      const inp = el(`${side}-id-${i}`);
      if (inp) inp.addEventListener("change", () => lookupName(side, i));
    }
  });

  // Shuffle a column's row order (id + resolved name move together).
  function shuffleColumn(side) {
    const vals = [];
    for (let i = 0; i < rowCount; i++) {
      const span = el(`${side}-nm-${i}`);
      vals.push({ id: el(`${side}-id-${i}`).value, nm: span.innerHTML, cls: span.className });
    }
    for (let i = vals.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1)); [vals[i], vals[j]] = [vals[j], vals[i]];
    }
    for (let i = 0; i < rowCount; i++) {
      el(`${side}-id-${i}`).value = vals[i].id;
      const span = el(`${side}-nm-${i}`); span.innerHTML = vals[i].nm; span.className = vals[i].cls;
    }
  }
  if (el("shuffle-a")) el("shuffle-a").onclick = () => shuffleColumn("a");
  if (el("shuffle-b")) el("shuffle-b").onclick = () => shuffleColumn("b");

  // Shuffle both columns together, so teams can move between Division A and B.
  function shuffleAcrossDivisions() {
    const vals = [];
    ["a", "b"].forEach((side) => {
      for (let i = 0; i < rowCount; i++) {
        const span = el(`${side}-nm-${i}`);
        vals.push({ id: el(`${side}-id-${i}`).value, nm: span.innerHTML, cls: span.className });
      }
    });
    for (let i = vals.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1)); [vals[i], vals[j]] = [vals[j], vals[i]];
    }
    let k = 0;
    ["a", "b"].forEach((side) => {
      for (let i = 0; i < rowCount; i++, k++) {
        el(`${side}-id-${i}`).value = vals[k].id;
        const span = el(`${side}-nm-${i}`); span.innerHTML = vals[k].nm; span.className = vals[k].cls;
      }
    });
  }
  if (el("shuffleAcross")) el("shuffleAcross").onclick = shuffleAcrossDivisions;

  if (el("fillTest")) el("fillTest").onclick = async () => {
    const btn = el("fillTest"); btn.disabled = true; btn.textContent = "Fetching…";
    let r;
    try { r = await api(`/api/custom/sample-ids?n=${rowCount * 2}`); }
    catch (e) { btn.disabled = false; btn.textContent = "🎲 Fill test IDs"; return toast(e.message, true); }
    r.ids.forEach((it, idx) => {
      const side = idx < rowCount ? "a" : "b", i = idx % rowCount;
      const inp = el(`${side}-id-${i}`), span = el(`${side}-nm-${i}`);
      if (inp) { inp.value = it.entry_id; span.textContent = it.name; span.className = ""; }
    });
    btn.disabled = false; btn.textContent = "🎲 Fill test IDs";
    toast(`Filled ${r.ids.length} test IDs - review and Save`);
  };

  if (el("saveBtn")) el("saveBtn").onclick = async () => {
    let a, b;
    try { a = collect("a"); b = collect("b"); }
    catch (e) { return toast(e.message, true); }
    const btn = el("saveBtn"); btn.disabled = true; btn.textContent = "Checking team IDs…";
    try {
      await api("/api/custom/teams", { method: "POST",
        body: JSON.stringify({ division_a: a, division_b: b }) });
    } catch (e) { btn.disabled = false; btn.textContent = "Save teams"; return toast(e.message, true); }
    toast(`Saved ${a.length} + ${b.length} teams`); refreshBadge(); views.setup();
  };

  if (el("genBtn")) el("genBtn").onclick = async () => {
    if (!confirm("Generate the fixture list? It's random and can only be done ONCE - it locks the schedule for the season.")) return;
    try {
      await api("/api/custom/generate", { method: "POST" });
      await api("/api/custom/sync-points", { method: "POST" });
    } catch (e) { return toast(e.message, true); }
    toast("Fixtures generated and results synced"); refreshBadge(); views.setup();
  };
  if (el("syncBtn")) el("syncBtn").onclick = async () => {
    try { const r = await api("/api/custom/sync-points", { method: "POST" });
      toast(`Synced ${r.teams} teams` + (r.failed && r.failed.length ? ` (${r.failed.length} failed)` : "")); }
    catch (e) { toast(e.message, true); }
  };
  if (el("newSeasonBtn")) el("newSeasonBtn").onclick = async () => {
    const name = el("newSeasonName").value.trim();
    if (!confirm(`Start a new season${name ? ` named "${name}"` : ""}? This marks the current `
      + "one as finished (its data stays viewable, read-only, via the season picker) and gives you a blank "
      + "Setup to draft a new one.")) return;
    try { await api("/api/custom/seasons/new", { method: "POST", body: JSON.stringify({ name }) }); }
    catch (e) { return toast(e.message, true); }
    toast("New season started - set up your teams"); refreshBadge(); populateSeasonPicker(); views.setup();
  };
  document.querySelectorAll("[data-del-season]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.delSeason;
      const name = (archivedSeasons.find((sn) => String(sn.id) === id) || {}).name || `season ${id}`;
      if (!confirm(`Permanently delete "${name}"? This removes its fixtures and results `
        + `for good - there's no undo.`)) return;
      try { await api(`/api/custom/seasons/${id}`, { method: "DELETE" }); }
      catch (e) { return toast(e.message, true); }
      toast("Season deleted"); populateSeasonPicker(); views.setup();
    };
  });
  document.querySelectorAll("[data-rename-season]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.renameSeason;
      const cur = (archivedSeasons.find((sn) => String(sn.id) === id) || {}).name || "";
      const name = prompt("Rename season:", cur);
      if (name === null) return;               // cancelled
      if (!name.trim()) return toast("Name can't be empty", true);
      try { await api(`/api/custom/seasons/${id}/rename`, { method: "POST", body: JSON.stringify({ name: name.trim() }) }); }
      catch (e) { return toast(e.message, true); }
      toast("Season renamed"); populateSeasonPicker(); views.setup();
    };
  });
  if (el("exportBtn")) el("exportBtn").onclick = async () => {
    let data;
    try { data = await api("/api/custom/export"); }
    catch (e) { return toast(e.message, true); }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `branksbowl-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    toast("Export downloaded");
  };
  if (el("importBtn")) el("importBtn").onclick = async () => {
    const file = el("importFile").files[0];
    if (!file) return toast("Choose an export file first", true);
    if (!confirm("This permanently replaces ALL current league data - every season, fixture and result "
      + "- with the contents of this file. There's no undo. Continue?")) return;
    let parsed;
    try { parsed = JSON.parse(await file.text()); }
    catch { return toast("That file isn't valid JSON.", true); }
    let result;
    try { result = await api("/api/custom/import", { method: "POST", body: JSON.stringify(parsed) }); }
    catch (e) { return toast(e.message, true); }
    toast(`Import complete - ${result.seasons} season(s) restored`);
    refreshBadge(); populateSeasonPicker(); views.setup();
  };
};

// ============================ FIXTURES ====================================
views.fixtures = async function () {
  const token = renderToken;
  let data = await renderFixtures();
  if (token !== renderToken) return;
  if (!isArchivedSelected() && await maybeRefresh()) {
    if (token !== renderToken) return;
    data = await renderFixtures(true);  // background: no loading flash, no re-scroll
  }
  if (token !== renderToken) return;
  if (!isArchivedSelected() && shouldKeepPolling(data && data.match_in_play)) {
    startLiveTicker(token, async () => {
      await maybeRefresh().catch(() => {});
      if (renderToken !== token) return;
      const fresh = await renderFixtures(true);
      if (!shouldKeepPolling(fresh && fresh.match_in_play)) stopLiveTicker();
    });
  }
};

// Shared wherever a manager's name is shown - links out to their public FPL
// Draft history page (no login needed: /entry/{id}/history). Always resolve the
// id first: FPL Draft issues a new entry id every season and retires the old
// one, so a name shown from a past season (a trophy, an all-time record) carries
// an id that 404s on their site.
function mgrLink(m) {
  return `<a class="mgr-link" href="https://draft.premierleague.com/entry/${liveEntryId(m.entry_id)}/history" `
    + `target="_blank" rel="noopener noreferrer">${esc(displayName(m.entry_id, m.name))}</a>`;
}
// Same, plus a small icon into this site's own manager profile page.
function mgrCell(m) {
  return `${mgrLink(m)} <button class="mini-link" title="View profile" `
    + `onclick="showManagerProfile(${liveEntryId(m.entry_id)})">📊</button>`;
}

// Shared by Fixtures' gameweek grid and League's "Live now" card.
function matchRowHtml(m, gw, gwStatus) {
  const me = String(myEntryId || "");
  const homeMine = me && String(m.home_id) === me;
  const awayMine = me && String(m.away_id) === me;
  const played = m.home_points != null && m.away_points != null;
  const homeWin = played && m.home_points > m.away_points;
  const awayWin = played && m.away_points > m.home_points;
  const clickable = gwStatus !== "upcoming";
  // Played-count only makes sense while the gameweek's actually live - a
  // finished gameweek's score is already the final official number, so
  // "how many have played" adds nothing there.
  const showPlayed = gwStatus === "current";
  const row = (name, pts, win, mine, playedCount, of) =>
    `<div class="mr${win ? " win" : ""}"><span class="nm-wrap"><span class="nm${mine ? " me" : ""}">${esc(name)}</span>${
      showPlayed && of != null ? `<span class="ply-count">(${playedCount}/${of})</span>` : ""
    }</span>` +
    `<span class="pt">${pts != null ? pts : ""}</span></div>`;
  const homeName = displayName(m.home_id, m.home), awayName = displayName(m.away_id, m.away);
  return `<div class="match${homeMine || awayMine ? " mine" : ""}${clickable ? " clickable" : ""}"
      data-gw="${gw}" data-home="${m.home_id}" data-away="${m.away_id}"
      data-home-name="${esc(homeName)}" data-away-name="${esc(awayName)}" data-clickable="${clickable}">
      ${row(homeName, m.home_points, homeWin, homeMine, m.home_played, m.home_of)}
      ${row(awayName, m.away_points, awayWin, awayMine, m.away_played, m.away_of)}
    </div>`;
}

// ============================ FIXTURE MATCH-UP MODAL ======================
function closeMatchupModal() { el("matchupModal").style.display = "none"; }

function initMatchupModal() {
  el("matchupModalClose").onclick = closeMatchupModal;
  el("matchupModal").addEventListener("click", (e) => { if (e.target.id === "matchupModal") closeMatchupModal(); });
}

function playerRowHtml(p) {
  const subArrow = p.subbed_out ? ' <span class="sub-arrow out">▼</span>'
    : p.subbed_in ? ' <span class="sub-arrow in">▲</span>' : "";
  return `<div class="lp${p.played ? " played" : ""}">
      <span class="lp-pos">${esc(p.position)}</span>
      <span class="lp-name">${esc(p.name)}${subArrow}</span>
      <span class="lp-pts">${p.played ? p.points : "-"}</span>
    </div>`;
}

function transfersHtml(transfers) {
  if (!transfers || !transfers.length) return "";
  const chip = (t) => `<span class="transfer-chip ${t.direction}">${t.direction === "in" ? "▲" : "▼"} ${esc(t.name)}</span>`;
  return `<div class="transfers">
      <div class="bench-label">Transfers this gameweek</div>
      ${transfers.map(chip).join(" ")}
    </div>`;
}

function squadColumnHtml(side, finished) {
  if (!side) {
    return `<div class="squad-col"><p class="empty">Lineup isn't published for this gameweek yet.</p></div>`;
  }
  const groups = ["GK", "DEF", "MID", "FWD"];
  const byPos = (list) => groups.map((g) => list.filter((p) => p.position === g).map(playerRowHtml).join("")).join("");
  const liveTag = finished ? "" : ' <span class="live-tag">live</span>';
  // Same link-out-plus-profile-icon treatment as the League table's manager
  // cell, but the profile icon also closes this modal first - otherwise the
  // profile page would render underneath it, hidden by the still-open overlay.
  const mgrHeader = `<span>${mgrLink({ entry_id: side.entry_id, name: side.manager })} `
    + `<button class="mini-link" title="View profile" `
    + `onclick="closeMatchupModal(); showManagerProfile(${liveEntryId(side.entry_id)})">📊</button></span>`;
  return `<div class="squad-col">
      <h4>${mgrHeader} <span class="lp-total">${side.points != null ? side.points : "-"}</span>${liveTag}</h4>
      <div class="starters">${byPos(side.starters)}</div>
      <div class="bench-label">Bench</div>
      <div class="bench">${side.bench.map(playerRowHtml).join("")}</div>
      ${transfersHtml(side.transfers)}
    </div>`;
}

async function showMatchup(gw, home, away, homeName, awayName) {
  const modal = el("matchupModal");
  modal.style.display = "flex";
  el("matchupTitle").textContent = `Gameweek ${gw} · ${homeName} vs ${awayName}`;
  el("matchupBody").innerHTML = loadingHtml("Loading lineups…");
  try {
    const data = await api(withSeason(`/api/custom/fixture-lineups?gameweek=${gw}&home=${home}&away=${away}`));
    const updated = `<div class="muted" style="margin:10px 0 -4px;font-size:12px">Live as of ${timeAgo(data.fetched_at)}</div>`;
    el("matchupBody").innerHTML = updated + `<div class="matchup-grid">
        ${squadColumnHtml(data.home, data.finished)}${squadColumnHtml(data.away, data.finished)}
      </div>`;
  } catch (e) {
    el("matchupBody").innerHTML = errorHtml("Couldn't load this match-up - " + e.message);
  }
}

async function renderFixtures(background) {
  const token = renderToken;
  const rulesPanel = `<div class="rules">
      <div class="rule"><div class="rule-ic">🏟️</div><div><b>Two divisions</b>
        <p>14 managers in two divisions of 7, each drafted separately on FPL Draft.</p></div></div>
      <div class="rule"><div class="rule-ic">📅</div><div><b>36-game season</b>
        <p>One match a week: your division ×3, the other division ×2, 3 random extras and one balanced cross-division game.</p></div></div>
      <div class="rule"><div class="rule-ic">⚖️</div><div><b>Head-to-head scoring</b>
        <p>Win 3, draw 1. Ranked on points, then total FPL points (PF). Only finished gameweeks count.</p></div></div>
      <div class="rule"><div class="rule-ic">🏆</div><div><b>Playoffs · GW37-38</b>
        <p>Top 2 from each division. Cross-division semis on GW37, then the final on GW38.</p></div></div>
    </div>`;
  const archived = isArchivedSelected();
  const header = `<h2>Fixtures ${archived ? '<span class="pill">📁 Finished season</span>' : ""}</h2>` + rulesPanel;
  // A background (auto) refresh keeps whatever's already on screen showing
  // while it fetches, then swaps in the new numbers in one go - no flash to
  // a spinner just because a live score ticked over.
  if (!background) app().innerHTML = header + loadingHtml("Loading fixtures…");
  let data;
  try { data = await api(withSeason("/api/custom/fixtures")); }
  catch (e) {
    if (background) return null;  // keep showing the last good render rather than an error over it
    const msg = await friendlyErrorHtml("Couldn't load fixtures - " + e.message);
    if (token === renderToken) app().innerHTML = header + msg;
    return null;
  }
  if (token !== renderToken) return null;
  if (!data.gameweeks.length) {
    if (background) return data;
    app().innerHTML = header + '<p class="empty">No fixtures yet - generate them on the Setup tab.</p>';
    return data;
  }
  const fmt = (iso, withTime) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const opts = withTime
      ? { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }
      : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
    return d.toLocaleString(undefined, opts);
  };
  const lockbar = data.generated_at
    ? `<div class="lockbar">🔒 Fixtures locked in on <b>${fmt(data.generated_at, true)}</b></div>` : "";
  const updated = `<div class="muted" style="margin:-4px 0 14px">Results updated ${timeAgo(data.last_updated)}
      <button class="mini-link" id="refreshFixturesBtn" title="Refresh now">🔄</button></div>`;
  const me = String(myEntryId || "");
  const mineOnly = myFixturesOnly && !!me;
  const legend = `<div class="legend">
      <span><span class="dot" style="background:var(--accent)"></span> Current gameweek</span>
      <span><span class="dot" style="background:var(--accent-soft)"></span> Upcoming</span>
      <span><span class="dot" style="background:var(--muted-dot)"></span> Finished</span>
      ${me ? `<label class="mine-toggle"><input type="checkbox" id="myFixturesOnly" ${mineOnly ? "checked" : ""}> My fixtures only</label>` : ""}
    </div>`;
  const tagText = { finished: "Finished", current: "Live", upcoming: "Upcoming" };
  const rowsFor = (matches) => mineOnly
    ? matches.filter((m) => String(m.home_id) === me || String(m.away_id) === me)
    : matches;
  app().innerHTML = header + lockbar + updated + legend + `<div class="gw-grid">${
    data.gameweeks.map((w) => `<div class="gw-card gw-${w.status}" id="gwc-${w.gameweek}">
      <h4>Gameweek ${w.gameweek} <span class="gw-tag ${w.status}">${tagText[w.status] || ""}</span></h4>
      ${w.deadline ? `<div class="gw-deadline">deadline ${fmt(w.deadline, false)}</div>` : ""}${
      rowsFor(w.matches).map((m) => matchRowHtml(m, w.gameweek, w.status)).join("")
    }</div>`).join("")}</div>`;

  app().querySelectorAll(".match.clickable").forEach((div) => {
    div.onclick = () => showMatchup(
      Number(div.dataset.gw), Number(div.dataset.home), Number(div.dataset.away),
      div.dataset.homeName, div.dataset.awayName,
    );
  });

  el("refreshFixturesBtn").onclick = async () => {
    const ok = await maybeRefresh();
    if (token !== renderToken) return;
    toast(ok ? "Results updated" : "Already up to date");
    renderFixtures(true);
  };

  if (el("myFixturesOnly")) el("myFixturesOnly").onchange = (e) => {
    myFixturesOnly = e.target.checked;
    localStorage.setItem("myFixturesOnly", myFixturesOnly ? "1" : "0");
    renderFixtures(true);  // background: re-render without the loading flash or re-scroll
  };

  if (!background) {
    const target = data.gameweeks.find((w) => w.status === "current")
      || data.gameweeks.find((w) => w.status === "upcoming");
    if (target) { const n = el(`gwc-${target.gameweek}`); if (n) n.scrollIntoView({ behavior: "smooth", block: "center" }); }
  }
  return data;
};

// ============================ RULES =======================================
views.rules = async function () {
  const token = renderToken;
  app().innerHTML = loadingHtml();
  const st = await api("/api/custom/status").catch(() => ({ has_season: false }));
  if (token !== renderToken) return;
  const sizes = (st.divisions || []).map((d) => d.teams).filter((n) => n > 0);
  const k = sizes[0] || 7;                 // per-division size (falls back to the planned 7)
  const teams = k * 2;
  const divGames = (k - 1) * 3;
  const crossGames = k * 2;
  const extra = 3;
  const balanced = 1;                      // the evenly-drawn final cross-division week
  const totalGws = divGames + crossGames + extra + balanced;

  app().innerHTML = `
    <h2>Rules</h2>
    ${help(`How ${esc(leagueName)} works`,
      `<p>Drafting, transfers and weekly lineups all happen on the official <b>FPL Draft</b> site -
       nothing is drafted here. This site mirrors each manager's real gameweek points from FPL Draft
       and uses them to run our own custom <b>two-division head-to-head league</b>, complete with its
       own fixture list, standings, playoffs, past-season history and all-time records that FPL Draft
       itself doesn't offer.</p>`)}

    <div class="rules">
      <div class="rule"><div class="rule-ic">🏟️</div><div><b>${teams} managers, 2 divisions</b>
        <p>Division A and Division B, ${k} managers each - each is its own real FPL Draft mini-league, drafted separately.</p></div></div>
      <div class="rule"><div class="rule-ic">📅</div><div><b>${totalGws}-gameweek season</b>
        <p>A random schedule, generated once and locked for the rest of the season.</p></div></div>
      <div class="rule"><div class="rule-ic">⚖️</div><div><b>Head-to-head scoring</b>
        <p>Win = 3pts, draw = 1pt, loss = 0. Real FPL points decide who wins each match-up.</p></div></div>
      <div class="rule"><div class="rule-ic">🏆</div><div><b>Top-2-per-division playoff</b>
        <p>Each division's top 2 go into a cross-division knockout, GW37-38.</p></div></div>
      <div class="rule"><div class="rule-ic">🗂️</div><div><b>Past seasons</b>
        <p>Every finished season stays viewable, read-only, via the season picker in the nav.</p></div></div>
      <div class="rule"><div class="rule-ic">🥇</div><div><b>Hall of Fame</b>
        <p>Trophy cabinet of past champions, plus all-time records like highest gameweek score and longest streaks.</p></div></div>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>1. The format</h3>
      <ul>
        <li><b>${teams} managers</b> split into two divisions, <b>Division A</b> and <b>Division B</b>, of ${k} each.</li>
        <li>Each division is a genuine FPL Draft mini-league - drafting, waivers/free agents and each manager's
          weekly lineup are all managed on the official FPL Draft site, not here.</li>
        <li>This site links to both leagues by team ID, pulls each manager's real per-gameweek points, and builds
          the fixtures, tables and playoff bracket that FPL Draft itself doesn't offer.</li>
      </ul>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>2. The season - ${totalGws} gameweeks, one match a week</h3>
      <p class="muted">Every manager plays exactly one match every gameweek. Over the season each manager faces:</p>
      <table>
        <tbody>
          <tr><td>Each of the ${k - 1} others in their own division</td><td class="num">×3</td><td class="num">${divGames} games</td></tr>
          <tr><td>Each of the ${k} teams in the other division</td><td class="num">×2</td><td class="num">${crossGames} games</td></tr>
          <tr><td>Extra games, drawn at random</td><td class="num">-</td><td class="num">${extra} games</td></tr>
          <tr><td>One more cross-division game, evenly drawn</td><td class="num">-</td><td class="num">${balanced} game</td></tr>
          <tr><td><b>Total</b></td><td></td><td class="num"><b>${totalGws} games</b></td></tr>
        </tbody>
      </table>
      <p class="muted" style="margin-top:10px">The ${extra} extra games are drawn at random. The last game isn't:
        it pairs everyone with a team from the other division they've met the fewest times, so nobody gets a softer
        or harder draw out of it. The whole schedule is drawn once, randomly (no team is advantaged),
        then <b>locked</b> for the season - the only way to get a fresh schedule is to start a new season
        on Setup, which marks this one finished rather than wiping it.</p>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>3. Scoring &amp; standings</h3>
      <ul>
        <li>A manager's score for a gameweek is their real total FPL points for that week, pulled straight from
          the official FPL API via their FPL Draft team - the same score they see on FPL Draft.</li>
        <li>Match result: higher score wins. <b>Win = 3 points, draw = 1 point, loss = 0 points.</b></li>
        <li>Only <b>finished</b> gameweeks count towards the table - live/in-progress gameweeks aren't scored yet.</li>
        <li>Ranking order: <b>head-to-head points</b> first; ties are broken by <b>total FPL points scored all
          season (PF)</b>.</li>
        <li>Division A and Division B each get their own table, and everyone also appears in one <b>combined
          overall table</b> - it's the combined table that decides the playoffs.</li>
        <li><b>PF only totals the ${totalGws} regular-season gameweeks (GW1-${totalGws})</b> - GW37-38 feed the
          playoffs instead (see below), so PF won't match the season-long total shown on the official FPL Draft
          site until the playoffs are done too. Example: a manager sitting on 1543 PF after GW36 who then scores
          40 and 34 shows 1617 on FPL Draft's own site - the extra 74 points went into the playoff bracket, not
          the regular-season table.</li>
      </ul>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>4. Playoffs - gameweeks 37 and 38</h3>
      <ul>
        <li>The <b>top 2 from each division</b> qualify - not the top 4 of the combined table - so one strong
          division can never shut the other out of the playoffs entirely.</li>
        <li><b>Semi-finals are cross-division:</b> a division's #1 faces the <b>other</b> division's #2 (A1 v B2,
          B1 v A2), decided on <b>GW37 alone</b> - one gameweek, highest score goes through. The two division
          winners can only meet each other in the final.</li>
        <li><b>Final:</b> the two semi-final winners meet on <b>GW38</b> to decide the champion.</li>
        <li><b>Tie-break:</b> if a tie is level, whichever of the two actually finished higher in the
          <b>combined</b> regular-season table goes through - not just whoever's the better seed within their
          own division.</li>
        <li>Points scored in GW37-38 only ever count towards the playoff bracket - they never get added back into
          the regular-season table's PF, even for the two managers who reach the final.</li>
      </ul>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>5. Past seasons</h3>
      <ul>
        <li>Use the <b>season picker</b> in the top nav to browse any previous season - its table, fixtures and
          playoff bracket stay exactly as they finished, marked with a "📁 Finished season" badge.</li>
        <li>A finished season is permanently read-only: no more results sync, no editing - it's a historical
          record.</li>
        <li>The <b>Hall of Fame</b> tab (below) looks across every season, not just the current one.</li>
      </ul>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>6. Hall of Fame</h3>
      <ul>
        <li><b>Trophy cabinet:</b> the champion and runner-up from every finished season's playoffs.</li>
        <li><b>Records:</b> highest single-gameweek score, biggest win margin, longest win streak and longest
          unbeaten run - all computed across every season this site has tracked.</li>
        <li><b>Most/fewest points in a season</b> only compares <b>finished</b> seasons, so an
          early hot streak in a season that's still in progress can't claim a record against a full season.</li>
      </ul>
    </div>

    <div class="card" style="margin-top:18px">
      <h3>7. Setup &amp; admin rules</h3>
      <ul>
        <li>The <b>League</b>, <b>Fixtures</b>, <b>Hall of Fame</b> and <b>Rules</b> tabs are open to everyone;
          <b>Setup</b> is admin-only, reached via the ⚙️ icon next to the theme toggle rather than a tab.</li>
        <li>Each division's FPL Draft team IDs are entered on Setup - both divisions must be the <b>same size</b>,
          and every ID is checked against FPL Draft before it can be saved.</li>
        <li><b>Generating fixtures is random and one-time only</b> - once generated, the schedule is
          locked for the season. Before it's generated, teams can simply be re-saved to change them.</li>
        <li>Once a season's fixtures are locked, an admin can <b>start a new, named season</b>: the current one is
          marked finished (kept, read-only, forever) and a blank Setup opens for the next one. This is now the only way
          to redo a season's teams once fixtures are locked.</li>
        <li>Finished seasons can be <b>permanently deleted</b> from Setup if you want to clear out test data -
          this removes that season's fixtures and results for good and can't be undone. The current
          season can't be deleted this way - it has to be finished first.</li>
        <li>Results refresh automatically for anyone viewing the site once they're more than 30 minutes old - or
          every 3 minutes while a gameweek is actually live. An admin can also force an immediate sync from Setup
          or League.</li>
        <li>Setup has a <b>Backup</b> section to download every season's teams, fixtures and results
          as a JSON file - worth keeping a recent copy in case the site ever needs re-hosting. It can also
          <b>restore</b> from one of these files, but that replaces all current league data, so it's only
          meant for recovering from data loss, not everyday use.</li>
      </ul>
    </div>`;
};

// ============================ LEAGUE ======================================
views.league = async function () {
  const token = renderToken;
  app().innerHTML = loadingHtml();
  const isAdmin = await ensureAdmin();
  if (token !== renderToken) return;
  leagueAdmin = isAdmin;
  const archived = isArchivedSelected();
  const rulesPanel = `<div class="rules">
      <div class="rule"><div class="rule-ic">📊</div><div><b>Reading the table</b>
        <p>Head-to-head: win 3, draw 1. Ranked on points, then total FPL points (PF). Top 2 per division (highlighted) reach the playoffs.</p></div></div>
      <div class="rule"><div class="rule-ic">🏆</div><div><b>Playoffs · GW37-38</b>
        <p>Cross-division semis (A1 v B2, B1 v A2) on GW37, then the final on GW38.</p></div></div>
    </div>`;
  app().innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <h2 style="margin:0">League ${archived ? '<span class="pill">📁 Finished season</span>' : ""}</h2>
    </div>
    <div class="muted" id="lastUpd" style="margin:2px 0 10px"></div>` + rulesPanel + `
    <div id="liveNow"></div>
    <div id="tables">${loadingHtml("Loading table…")}</div>
    <h3 style="margin-top:26px">Playoffs (GW37-38)</h3>
    <div id="bracket">${loadingHtml("Loading playoffs…")}</div>`;
  let [, , live] = await Promise.all([renderTables(), renderBracket(), renderLiveNow()]);
  if (token !== renderToken) return;
  if (!archived && await maybeRefresh()) {
    if (token !== renderToken) return;
    renderTables(); renderBracket();
    live = await renderLiveNow();
  }
  if (token !== renderToken) return;
  if (!archived && shouldKeepPolling(live && live.matchInPlay)) {
    startLiveTicker(token, async () => {
      await maybeRefresh().catch(() => {});
      if (renderToken !== token) return;
      renderTables(); renderBracket();
      const fresh = await renderLiveNow();
      if (!shouldKeepPolling(fresh && fresh.matchInPlay)) stopLiveTicker();
    });
  }
};

async function renderLiveNow() {
  const token = renderToken;
  const box = el("liveNow");
  if (!box) return null;
  if (isArchivedSelected()) { box.innerHTML = ""; return null; }
  let data;
  try { data = await api(withSeason("/api/custom/fixtures")); }
  catch { if (token === renderToken) box.innerHTML = ""; return null; }  // not critical - fail quiet
  if (token !== renderToken) return null;
  const live = data.gameweeks.find((w) => w.status === "current");
  box.innerHTML = !live ? "" : `<div class="card" style="margin-bottom:18px;border-color:var(--accent)">
      <h3 style="margin-top:0">⚡ Live - Gameweek ${live.gameweek}
        <span class="muted" style="font-weight:400;font-size:12px">(provisional, not final)</span></h3>
      ${live.matches.map((m) => matchRowHtml(m, live.gameweek, live.status)).join("")}
    </div>`;
  if (live) {
    box.querySelectorAll(".match.clickable").forEach((div) => {
      div.onclick = () => showMatchup(
        Number(div.dataset.gw), Number(div.dataset.home), Number(div.dataset.away),
        div.dataset.homeName, div.dataset.awayName,
      );
    });
  }
  // The card itself stays for the whole gameweek (above); matchInPlay is
  // only for the caller to decide whether the auto-refresh ticker should run.
  return { matchInPlay: data.match_in_play };
}

async function renderTables() {
  const token = renderToken;
  let data;
  try { data = await api(withSeason("/api/custom/table")); }
  catch (e) {
    const msg = await friendlyErrorHtml("Couldn't load the table - " + e.message);
    if (token === renderToken) el("tables").innerHTML = msg;
    return;
  }
  if (token !== renderToken) return;
  const lu = el("lastUpd");
  if (lu) {
    lu.innerHTML = (data.last_updated ? `Results updated ${timeAgo(data.last_updated)}` : "No results synced yet")
      + ' <button class="mini-link" id="refreshLeagueBtn" title="Refresh now">🔄</button>';
    el("refreshLeagueBtn").onclick = async () => {
      const ok = await maybeRefresh();
      if (renderToken !== token) return;
      toast(ok ? "Results updated" : "Already up to date");
      renderTables(); renderBracket(); renderLiveNow();
    };
  }
  if (!data.combined || !data.combined.length) {
    el("tables").innerHTML = '<p class="empty">No table yet - generate fixtures and sync results first.</p>';
    return;
  }
  // Top 2 from each division qualify for the playoffs, not the top 4 combined.
  const qualified = new Set([...data.division_a.slice(0, 2), ...data.division_b.slice(0, 2)]
    .map((r) => r.entry_id));
  const me = String(myEntryId || "");
  // Rename pencil next to the division name - only for a logged-in admin, and not on archived seasons.
  const editPencil = (divId, name) => (leagueAdmin && !isArchivedSelected() && divId)
    ? ` <button class="mini-link" data-rename-div="${divId}" data-cur="${esc(name)}" title="Rename division">✏️</button>`
    : "";
  const tbl = (title, rows, divId) => `<div class="card"><h3>${esc(title)}${editPencil(divId, title)}</h3>
    <table><thead><tr><th>#</th><th>Manager</th><th class="num">P</th><th class="num">W</th>
      <th class="num">D</th><th class="num">L</th><th class="num">PF</th><th class="num">Pts</th></tr></thead>
    <tbody>${rows.map((r) => `<tr class="${qualified.has(r.entry_id) ? "qualified" : ""}${String(r.entry_id) === me ? " mine" : ""}">
      <td>${r.rank}</td><td>${mgrCell({ entry_id: r.entry_id, name: r.manager })}${qualified.has(r.entry_id) ? '<span class="qtag">PO</span>' : ""}</td>
      <td class="num">${r.played}</td><td class="num">${r.won}</td><td class="num">${r.drawn}</td>
      <td class="num">${r.lost}</td><td class="num">${r.points_for}</td>
      <td class="num"><b>${r.h2h_points}</b></td></tr>`).join("")}</tbody></table></div>`;
  const aName = data.division_a_name || "Division A", bName = data.division_b_name || "Division B";
  el("tables").innerHTML = `<div class="two-col">
    ${tbl(aName, data.division_a, data.division_a_id)}${tbl(bName, data.division_b, data.division_b_id)}</div>`;
  el("tables").querySelectorAll("[data-rename-div]").forEach((btn) => btn.onclick = async () => {
    const name = prompt("Division name:", btn.dataset.cur);
    if (name === null) return;
    if (!name.trim()) return toast("Name can't be empty", true);
    try { await api(`/api/custom/divisions/${btn.dataset.renameDiv}/name`, { method: "POST", body: JSON.stringify({ name: name.trim() }) }); }
    catch (e) { return toast(e.message, true); }
    toast("Division renamed"); renderTables();
  });
}

async function renderBracket() {
  const token = renderToken;
  let po;
  try { po = await api(withSeason("/api/custom/playoffs")); }
  catch (e) {
    const msg = await friendlyErrorHtml("Couldn't load the playoff bracket - " + e.message);
    if (token === renderToken) el("bracket").innerHTML = msg;
    return;
  }
  if (token !== renderToken) return;
  if (!po.ready) {
    el("bracket").innerHTML = `<p class="empty">${esc(po.reason || "Playoffs not available yet.")}</p>`;
    return;
  }
  const line = (team, pts, isWin, seedTxt) => team
    ? `<div class="competitor ${isWin ? "win" : ""}"><span><span class="seed">${seedTxt || ""}</span>${esc(displayName(team.entry_id, team.manager))}</span><span>${pts ?? ""}</span></div>`
    : `<div class="competitor pending">TBD</div>`;

  const semiHtml = (sf) => {
    const w = sf.winner;
    const hiWin = w && w.entry_id === sf.high_seed.entry_id;
    const loWin = w && w.entry_id === sf.low_seed.entry_id;
    const gws = (sf.gameweeks || []).map((g) => "GW" + g).join(" + ");
    return `<div><div class="round-title">${esc(sf.name)}${gws ? " · " + gws : ""}</div><div class="tie">
      ${line(sf.high_seed, sf.high_points, hiWin, sf.high_seed.seed_label)}
      ${line(sf.low_seed, sf.low_points, loWin, sf.low_seed.seed_label)}
    </div>${sf.status === "pending" ? '<div class="muted" style="font-size:12px;margin-top:4px">in progress</div>' : ""}</div>`;
  };

  const f = po.final;
  const fa = f.team_a, fb = f.team_b, w = f.winner;
  const finalHtml = `<div><div class="round-title">Final · GW38</div><div class="tie">
      ${line(fa, f.a_points, w && fa && w.entry_id === fa.entry_id, fa ? fa.seed_label : "")}
      ${line(fb, f.b_points, w && fb && w.entry_id === fb.entry_id, fb ? fb.seed_label : "")}
    </div></div>`;

  const champHtml = po.champion
    ? `<div class="champ-box">🏆 Champion<br>${esc(displayName(po.champion.entry_id, po.champion.manager))}</div>`
    : `<div class="champ-pending">🏆<br>Champion<br>TBD</div>`;

  el("bracket").innerHTML = `<div class="bracket">
      <div class="round">${semiHtml(po.semis[0])}${semiHtml(po.semis[1])}</div>
      <div class="round">${finalHtml}</div>
      <div class="round">${champHtml}</div>
    </div>`;
}

// ============================ HALL OF FAME ================================
// ================================ RACE =====================================
// The table replayed gameweek by gameweek (bump chart), the Division A v B
// battle from cross-division fixtures, and an all-play-all table across all
// teams. Everything comes from /api/custom/race - nothing is computed here
// beyond drawing.
let raceTab = sessionStorage.getItem("raceTab") || "race";
let raceScope = localStorage.getItem("raceScope") || "";   // "A" | "B" | "combined"
let raceUpto = null;      // index into gameweeks the chart is drawn up to (null = latest)
let raceTimer = null;
let raceHover = null;     // entry id under the pointer

function stopRaceReplay() { if (raceTimer) { clearInterval(raceTimer); raceTimer = null; } }

const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");

views.race = async function () {
  const token = renderToken;
  stopRaceReplay();
  app().innerHTML = "<h2>Race</h2>" + loadingHtml();
  let data;
  try { data = await api(withSeason("/api/custom/race")); }
  catch (e) {
    const msg = await friendlyErrorHtml("Couldn't load the race - " + e.message);
    if (token === renderToken) app().innerHTML = "<h2>Race</h2>" + msg;
    return;
  }
  if (token !== renderToken) return;
  const aName = data.division_a_name || "Division A", bName = data.division_b_name || "Division B";
  if (!data.gameweeks || !data.gameweeks.length) {
    app().innerHTML = '<h2>Race</h2><p class="empty">No finished gameweeks yet - the race starts once the first results are in.</p>';
    return;
  }
  if (!raceScope) {
    const mine = data.managers.find((m) => String(m.entry_id) === String(myEntryId));
    raceScope = mine ? mine.division : "A";
  }
  const tabBtn = (key, label) => `<button class="seg-btn${raceTab === key ? " active" : ""}" data-race-tab="${key}">${label}</button>`;
  app().innerHTML = help("Race", `<p><b>League race</b> replays the table after every finished gameweek - press ▶ to watch it unfold, or drag the slider.</p>
      <p><b>${esc(aName)} v ${esc(bName)}</b> keeps score of every cross-division game, plus which division averaged more each week.</p>
      <p><b>All-play-all</b> imagines everyone playing everyone every week. It strips out fixture luck: <i>Luck</i> is your real H2H points minus what an average opponent each week would have given you.</p>`) + `
    <h2>Race</h2>
    <div class="seg">${tabBtn("race", "🏁 League race")}${tabBtn("battle", `⚔️ ${esc(aName)} v ${esc(bName)}`)}${tabBtn("allplay", "🌐 All-play-all")}</div>
    <div id="raceBody"></div>`;
  app().querySelectorAll("[data-race-tab]").forEach((b) => b.onclick = () => {
    raceTab = b.dataset.raceTab; sessionStorage.setItem("raceTab", raceTab);
    stopRaceReplay(); views.race();
  });
  const body = el("raceBody");
  if (raceTab === "battle") return renderBattle(body, data, aName, bName);
  if (raceTab === "allplay") return renderAllPlay(body, data, aName, bName);
  renderLeagueRace(body, data, aName, bName, token);
};

function renderLeagueRace(body, data, aName, bName, token) {
  const gws = data.gameweeks;
  if (raceUpto === null || raceUpto >= gws.length) raceUpto = gws.length - 1;
  const scopeBtn = (key, label) => `<button class="seg-btn${raceScope === key ? " active" : ""}" data-scope="${key}">${esc(label)}</button>`;
  body.innerHTML = `
    <div class="race-controls">
      <div class="seg seg-sm">${scopeBtn("A", aName)}${scopeBtn("B", bName)}${scopeBtn("combined", "Combined")}</div>
      <button class="btn race-play" id="racePlay">▶ Replay</button>
      <input type="range" id="raceSlider" min="0" max="${gws.length - 1}" value="${raceUpto}" aria-label="Gameweek">
      <span class="race-gw" id="raceGw"></span>
    </div>
    <div class="card race-card"><div id="raceChart" class="race-chart"></div><div id="raceTip" class="race-tip"></div></div>
    <div class="card" id="raceTable"></div>`;
  body.querySelectorAll("[data-scope]").forEach((b) => b.onclick = () => {
    raceScope = b.dataset.scope; localStorage.setItem("raceScope", raceScope);
    stopRaceReplay(); renderLeagueRace(body, data, aName, bName, token);
  });
  const slider = el("raceSlider");
  slider.oninput = () => { stopRaceReplay(); el("racePlay").textContent = "▶ Replay"; raceUpto = Number(slider.value); draw(); };
  el("racePlay").onclick = () => {
    if (raceTimer) { stopRaceReplay(); el("racePlay").textContent = "▶ Replay"; return; }
    raceUpto = raceUpto >= gws.length - 1 ? 0 : raceUpto;
    el("racePlay").textContent = "⏸ Pause";
    draw();
    raceTimer = setInterval(() => {
      if (token !== renderToken || !el("raceChart")) return stopRaceReplay();
      if (raceUpto >= gws.length - 1) { stopRaceReplay(); el("racePlay").textContent = "▶ Replay"; return; }
      raceUpto++; slider.value = raceUpto; draw();
    }, 450);
  };

  const combined = raceScope === "combined";
  const mgrs = data.managers.filter((m) => combined || m.division === raceScope);
  const rankOf = (m) => combined ? m.rank_combined : m.rank_division;
  // Colour follows the entity, never its rank: slot by stable entry-id order.
  const slot = {};
  if (combined) mgrs.forEach((m) => slot[m.entry_id] = m.division === "A" ? 1 : 2);
  else mgrs.forEach((m, i) => slot[m.entry_id] = (i % 8) + 1);
  const me = String(myEntryId || "");

  function draw() {
    const n = mgrs.length, k = raceUpto;
    el("raceGw").textContent = `GW${gws[k]}`;
    // Draw at the container's real width so text stays legible on a phone
    // instead of a desktop-sized SVG shrunk to fit.
    const W = Math.max(300, Math.round(el("raceChart").clientWidth || 760));
    const narrow = W < 560;
    const rowH = combined ? (narrow ? 20 : 24) : (narrow ? 28 : 34), padT = 14, padB = 26, padL = 26, padR = narrow ? 104 : 170;
    const maxLabel = narrow ? 11 : 20;
    const short = (t) => t.length > maxLabel ? t.slice(0, maxLabel - 1).trimEnd() + "…" : t;
    const H = padT + rowH * (n - 1) + padB;
    const x = (i) => padL + (gws.length === 1 ? 0 : i * (W - padL - padR) / (gws.length - 1));
    const y = (r) => padT + (r - 1) * rowH;
    const focus = raceHover != null ? String(raceHover) : null;
    let svg = `<svg viewBox="0 0 ${W} ${H}" class="race-svg" role="img" aria-label="Table position by gameweek">`;
    // recessive grid: one line per rank, gameweek ticks along the bottom
    for (let r = 1; r <= n; r++) {
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y(r)}" y2="${y(r)}" class="race-grid"/>`
        + `<text x="${padL - 8}" y="${y(r) + 4}" class="race-axis" text-anchor="end">${r}</text>`;
    }
    const tickEvery = Math.ceil(gws.length / 12);
    gws.forEach((g, i) => {
      if (i % tickEvery === 0 || i === gws.length - 1)
        svg += `<text x="${x(i)}" y="${H - 6}" class="race-axis" text-anchor="middle">${g}</text>`;
    });
    svg += `<line x1="${x(k)}" x2="${x(k)}" y1="${padT - 8}" y2="${H - padB + 6}" class="race-now"/>`;
    // draw the focused / own line last so it sits on top
    const order = [...mgrs].sort((a, b) => {
      const w = (m) => (String(m.entry_id) === focus ? 2 : String(m.entry_id) === me ? 1 : 0);
      return w(a) - w(b);
    });
    for (const m of order) {
      const ranks = rankOf(m).slice(0, k + 1);
      if (!ranks.length) continue;
      const id = String(m.entry_id);
      const cls = ["race-line", `s${slot[m.entry_id]}`];
      if (id === me) cls.push("me");
      if (focus && id !== focus) cls.push("dim");
      if (focus === id) cls.push("focus");
      const pts = ranks.map((r, i) => `${x(i).toFixed(1)},${y(r).toFixed(1)}`).join(" ");
      const end = ranks[ranks.length - 1];
      svg += `<g class="${cls.join(" ")}" data-id="${id}">
        <polyline points="${pts}" class="race-hit"/>
        <polyline points="${pts}"/>
        <circle cx="${x(ranks.length - 1)}" cy="${y(end)}" r="4.5"/>
        <text x="${x(ranks.length - 1) + 10}" y="${y(end) + 4}" class="race-label">${esc(short(displayName(m.entry_id, m.manager)))}
          <tspan class="race-pts">${m.h2h_points[k]}</tspan></text></g>`;
    }
    svg += `<rect x="${padL - 10}" y="0" width="${W - padL - padR + 20}" height="${H}" fill="transparent" class="race-overlay"/></svg>`;
    el("raceChart").innerHTML = svg;

    // hover: nearest gameweek column + nearest rank row -> that manager
    const svgEl = el("raceChart").querySelector("svg"), tip = el("raceTip");
    const pick = (ev) => {
      const pt = svgEl.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
      const p = pt.matrixTransform(svgEl.getScreenCTM().inverse());
      const i = Math.max(0, Math.min(k, Math.round((p.x - padL) / ((W - padL - padR) / Math.max(1, gws.length - 1)))));
      const r = Math.max(1, Math.min(n, Math.round((p.y - padT) / rowH) + 1));
      const m = mgrs.find((mm) => rankOf(mm)[i] === r);
      return { i, m, p };
    };
    svgEl.onpointermove = (ev) => {
      const { i, m } = pick(ev);
      if (!m) return;
      if (raceHover !== m.entry_id) { raceHover = m.entry_id; draw(); return; }
      const ranks = rankOf(m), prev = i > 0 ? ranks[i - 1] : null, mv = prev ? prev - ranks[i] : 0;
      tip.innerHTML = `<b>${esc(displayName(m.entry_id, m.manager))}</b><br>GW${gws[i]} · ${ordinal(ranks[i])} · ${m.h2h_points[i]} pts`
        + (mv ? ` · ${mv > 0 ? "▲" : "▼"}${Math.abs(mv)}` : "");
      const box = el("raceChart").getBoundingClientRect();
      tip.style.left = Math.min(ev.clientX - box.left + 14, box.width - 180) + "px";
      tip.style.top = (ev.clientY - box.top + 14) + "px";
      tip.style.display = "block";
    };
    svgEl.onpointerleave = () => { tip.style.display = "none"; if (raceHover != null) { raceHover = null; draw(); } };
    renderRaceTable(k);
  }

  // the accessible twin of the chart: the table as it stood at the slider's gameweek
  function renderRaceTable(k) {
    const rows = mgrs.map((m) => {
      const r = rankOf(m)[k], prev = k > 0 ? rankOf(m)[k - 1] : r;
      return { m, r, mv: prev - r, pts: m.h2h_points[k] };
    }).sort((a, b) => a.r - b.r);
    const label = combined ? "Combined" : raceScope === "A" ? aName : bName;
    el("raceTable").innerHTML = `<h3>${esc(label)} after GW${gws[k]}</h3>
      <table><thead><tr><th>#</th><th>Manager</th>${combined ? "<th>Div</th>" : ""}<th class="num">Move</th><th class="num">Pts</th></tr></thead>
      <tbody>${rows.map(({ m, r, mv, pts }) => `<tr class="${String(m.entry_id) === me ? "mine" : ""}">
        <td>${r}</td><td><span class="race-key s${slot[m.entry_id]}"></span>${mgrCell({ entry_id: m.entry_id, name: m.manager })}</td>
        ${combined ? `<td>${m.division}</td>` : ""}
        <td class="num">${mv > 0 ? `<span class="up">▲${mv}</span>` : mv < 0 ? `<span class="down">▼${-mv}</span>` : '<span class="muted">-</span>'}</td>
        <td class="num"><b>${pts}</b></td></tr>`).join("")}</tbody></table>`;
  }
  draw();
  let resizeT = null;
  window.onresize = () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (token === renderToken && el("raceChart")) draw(); }, 150);
  };
}

function renderBattle(body, data, aName, bName) {
  const b = data.battle, t = b.totals, weeks = b.weeks;
  const lead = t.a_wins === t.b_wins ? "All square" : `${esc(t.a_wins > t.b_wins ? aName : bName)} lead`;
  const tile = (title, a, bb, sub) => `<div class="card battle-tile"><div class="muted">${title}</div>
      <div class="battle-score"><span><i class="race-key s1"></i>${a}</span><span class="muted">-</span><span>${bb}<i class="race-key s2"></i></span></div>
      ${sub ? `<div class="muted">${sub}</div>` : ""}</div>`;
  // cumulative cross-division wins: two series, one axis
  const W = Math.max(300, (body.clientWidth || 800) - 42), H = 220, padL = 34, padR = 16, padT = 14, padB = 26;
  // every week on the x-axis (a week with no cross games just carries the total on)
  const crossWeeks = weeks.some((w) => w.matches.length) ? weeks : [];
  let chart = '<p class="empty">No cross-division games played yet.</p>';
  if (crossWeeks.length) {
    const max = Math.max(1, ...crossWeeks.map((w) => Math.max(w.cum_a_wins, w.cum_b_wins)));
    const x = (i) => padL + (crossWeeks.length === 1 ? 0 : i * (W - padL - padR) / (crossWeeks.length - 1));
    const y = (v) => padT + (H - padT - padB) * (1 - v / max);
    const line = (key, s) => `<g class="race-line s${s}"><polyline points="${crossWeeks.map((w, i) => `${x(i)},${y(w[key])}`).join(" ")}"/>
        ${crossWeeks.map((w, i) => `<circle cx="${x(i)}" cy="${y(w[key])}" r="4"/>`).join("")}</g>`;
    const step = Math.max(1, Math.ceil(max / 5));
    let grid = "";
    for (let v = 0; v <= max; v += step)
      grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" class="race-grid"/><text x="${padL - 8}" y="${y(v) + 4}" class="race-axis" text-anchor="end">${v}</text>`;
    const tickEvery = Math.ceil(crossWeeks.length / 12);
    const ticks = crossWeeks.map((w, i) => (i % tickEvery === 0 || i === crossWeeks.length - 1)
      ? `<text x="${x(i)}" y="${H - 6}" class="race-axis" text-anchor="middle">${w.gameweek}</text>` : "").join("");
    chart = `<div class="battle-legend"><span><i class="race-key s1"></i>${esc(aName)}</span><span><i class="race-key s2"></i>${esc(bName)}</span></div>
      <div id="battleChart" class="race-chart"><svg viewBox="0 0 ${W} ${H}" class="race-svg" role="img" aria-label="Cross-division wins, running total">
      ${grid}${ticks}<line id="battleCross" class="race-now" y1="${padT}" y2="${H - padB}" style="display:none"/>
      ${line("cum_a_wins", 1)}${line("cum_b_wins", 2)}
      <rect x="0" y="0" width="${W}" height="${H}" fill="transparent"/></svg></div><div id="battleTip" class="race-tip"></div>`;
    setTimeout(() => {
      const svgEl = el("battleChart") && el("battleChart").querySelector("svg");
      if (!svgEl) return;
      const tip = el("battleTip"), cross = el("battleCross");
      svgEl.onpointermove = (ev) => {
        const pt = svgEl.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
        const p = pt.matrixTransform(svgEl.getScreenCTM().inverse());
        const i = Math.max(0, Math.min(crossWeeks.length - 1, Math.round((p.x - padL) / ((W - padL - padR) / Math.max(1, crossWeeks.length - 1)))));
        const w = crossWeeks[i];
        cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.style.display = "";
        tip.innerHTML = `<b>GW${w.gameweek}</b> · this week ${w.a_wins}-${w.b_wins}${w.draws ? ` (${w.draws}D)` : ""}<br>
          ${esc(aName)} ${w.cum_a_wins} · ${esc(bName)} ${w.cum_b_wins}`;
        const box = el("battleChart").getBoundingClientRect();
        tip.style.left = Math.min(ev.clientX - box.left + 14, box.width - 200) + "px";
        tip.style.top = (ev.clientY - box.top + 14) + "px";
        tip.style.display = "block";
      };
      svgEl.onpointerleave = () => { tip.style.display = "none"; cross.style.display = "none"; };
    });
  }
  const me = String(myEntryId || "");
  const nm = (id) => { const m = data.managers.find((mm) => mm.entry_id === id); return displayName(id, m ? m.manager : ""); };
  const rows = [...weeks].reverse().map((w) => {
    const res = w.matches.map((m) => {
      const mine = String(m.a_entry) === me || String(m.b_entry) === me;
      const aw = m.a_points > m.b_points, bw = m.b_points > m.a_points;
      return `<div class="battle-match${mine ? " mine" : ""}"><span class="${aw ? "win" : ""}">${esc(nm(m.a_entry))} ${m.a_points}</span>
        <span class="muted">v</span><span class="${bw ? "win" : ""}">${m.b_points} ${esc(nm(m.b_entry))}</span></div>`;
    }).join("");
    const avgWin = w.a_avg > w.b_avg ? "a" : w.b_avg > w.a_avg ? "b" : "";
    return `<tr><td>GW${w.gameweek}</td>
      <td class="num${avgWin === "a" ? " win" : ""}">${w.a_avg ?? "-"}</td><td class="num${avgWin === "b" ? " win" : ""}">${w.b_avg ?? "-"}</td>
      <td>${res || '<span class="muted">No cross games</span>'}</td></tr>`;
  }).join("");
  body.innerHTML = `
    <div class="battle-head"><h3 style="margin:0">${lead}</h3></div>
    <div class="battle-tiles">
      ${tile("Cross-division games won", t.a_wins, t.b_wins, t.draws ? `${t.draws} drawn` : "")}
      ${tile("Points scored in those games", t.a_points, t.b_points, "")}
      ${tile("Weeks with the higher average", b.average_weeks.a, b.average_weeks.b, b.average_weeks.draw ? `${b.average_weeks.draw} level` : "")}
    </div>
    <div class="card race-card"><h3>Cross-division wins, running total</h3>${chart}</div>
    <div class="card"><h3>Week by week</h3>
      <table><thead><tr><th>GW</th><th class="num">${esc(aName)} avg</th><th class="num">${esc(bName)} avg</th><th>Cross-division games</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
}

function renderAllPlay(body, data, aName, bName) {
  const me = String(myEntryId || "");
  const luck = (v) => v > 0 ? `<span class="up">+${v}</span>` : v < 0 ? `<span class="down">${v}</span>` : '<span class="muted">0</span>';
  body.innerHTML = `<div class="card"><h3>All-play-all · both divisions</h3>
    <p class="muted" style="margin-top:0">Every team against every other team, every week. Ranked on win %, then total FPL points.</p>
    <table><thead><tr><th>#</th><th>Manager</th><th>Div</th><th class="num">W</th><th class="num">D</th><th class="num">L</th>
      <th class="num">Win %</th><th class="num">PF</th><th class="num" title="H2H points an average opponent each week would have given you">Exp</th>
      <th class="num">Actual</th><th class="num" title="Actual minus expected H2H points">Luck</th></tr></thead>
    <tbody>${data.all_play.map((r) => `<tr class="${String(r.entry_id) === me ? "mine" : ""}">
      <td>${r.rank}</td><td>${mgrCell({ entry_id: r.entry_id, name: r.manager })}</td>
      <td title="${esc(r.division === "A" ? aName : bName)}">${r.division}</td>
      <td class="num">${r.won}</td><td class="num">${r.drawn}</td><td class="num">${r.lost}</td>
      <td class="num"><b>${r.win_pct}</b></td><td class="num">${r.points_for}</td>
      <td class="num">${r.expected_points}</td><td class="num">${r.actual_points}</td><td class="num">${luck(r.luck)}</td></tr>`).join("")}
    </tbody></table></div>`;
}

views.records = async function () {
  const token = renderToken;
  app().innerHTML = "<h2>Hall of Fame</h2>" + loadingHtml();
  let trophies = [], recs = {}, hadError = false;
  try {
    [trophies, recs] = await Promise.all([api("/api/custom/trophies"), api("/api/custom/records")]);
  } catch { hadError = true; }
  if (token !== renderToken) return;
  if (hadError) {
    const msg = await friendlyErrorHtml("Couldn't load Hall of Fame data.");
    if (token === renderToken) app().innerHTML = "<h2>Hall of Fame</h2>" + msg;
    return;
  }

  const trophyHtml = !trophies.length
    ? '<p class="empty">No finished seasons yet - champions appear here once a season\'s playoffs finish.</p>'
    : `<table><thead><tr><th>Season</th><th>Champion</th><th>Runner-up</th></tr></thead>
       <tbody>${trophies.map((t) => `<tr>
           <td>${esc(t.season_name)}</td>
           <td>🏆 ${mgrCell(t.champion)}</td>
           <td>${t.runner_up ? mgrCell(t.runner_up) : "-"}</td>
         </tr>`).join("")}</tbody></table>`;

  const card = (icon, title, body) =>
    `<div class="rule"><div class="rule-ic">${icon}</div><div><b>${title}</b><p>${body}</p></div></div>`;
  const r = recs || {};
  const cards = [
    r.highest_gameweek && card("🚀", "Highest gameweek score",
      `${mgrCell(r.highest_gameweek)} - <b>${r.highest_gameweek.points}</b> pts `
      + `(GW${r.highest_gameweek.gameweek}, ${esc(r.highest_gameweek.season_name)})`),
    r.biggest_margin && card("💥", "Biggest win margin",
      `${mgrCell({ entry_id: r.biggest_margin.winner_id, name: r.biggest_margin.winner })} `
      + `${r.biggest_margin.winner_points}-${r.biggest_margin.loser_points} `
      + `${mgrCell({ entry_id: r.biggest_margin.loser_id, name: r.biggest_margin.loser })} `
      + `(GW${r.biggest_margin.gameweek}, ${esc(r.biggest_margin.season_name)})`),
    r.best_win_streak && card("🔥", "Longest win streak",
      `${mgrCell(r.best_win_streak)} - <b>${r.best_win_streak.length}</b> wins in a row`),
    r.best_unbeaten_streak && card("🛡️", "Longest unbeaten run",
      `${mgrCell(r.best_unbeaten_streak)} - <b>${r.best_unbeaten_streak.length}</b> games unbeaten`),
    r.most_points_season && card("📈", "Most points in a season",
      `${mgrCell(r.most_points_season)} - <b>${r.most_points_season.total}</b> pts (${esc(r.most_points_season.season_name)})`),
    r.fewest_points_season && card("📉", "Fewest points in a season",
      `${mgrCell(r.fewest_points_season)} - <b>${r.fewest_points_season.total}</b> pts (${esc(r.fewest_points_season.season_name)})`),
  ].filter(Boolean);

  app().innerHTML = help("Hall of Fame",
    "<p>Champions and record-breakers across every season this site has tracked.</p>") + `
    <h2>Hall of Fame</h2>
    <h3 style="margin-top:0">Trophy cabinet</h3>
    <div class="card">${trophyHtml}</div>
    <h3>Records</h3>
    ${cards.length ? `<div class="rules">${cards.join("")}</div>`
      : '<p class="empty">No finished gameweeks yet - records appear once results start coming in.</p>'}`;
};

// ============================ MANAGER PROFILE ==============================
// Not a nav tab - a "sub-page" opened via the 📊 icon next to a manager's name
// anywhere on the site. Bypasses setView() entirely (no tab should show
// "active"), so a refresh while viewing one just falls back to whichever real
// tab was open beforehand rather than trying to restore the exact manager.
function showManagerProfile(entryId) {
  const active = document.querySelector("#tabs button.active");
  previousViewBeforeProfile = active ? active.dataset.view : "league";
  managerProfileEntryId = entryId;
  renderToken++;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.remove("active"));
  renderManagerProfile();
}

async function renderManagerProfile() {
  const token = renderToken;
  const entryId = managerProfileEntryId;
  app().innerHTML = loadingHtml("Loading profile…");
  let profile;
  try { profile = await api(`/api/custom/manager/${entryId}`); }
  catch (e) {
    const msg = await friendlyErrorHtml("Couldn't load this manager's profile - " + e.message);
    if (token === renderToken) app().innerHTML = msg;
    return;
  }
  if (token !== renderToken) return;

  const formBadge = (g) => `<span class="form-badge form-${g.result.toLowerCase()}">${g.result}</span>`;
  const formStrip = (log) => {
    const last5 = log.slice(-5);
    return last5.length ? last5.map(formBadge).join("") : '<span class="muted">No results yet</span>';
  };
  const career = profile.career;
  const season = profile.season;
  app().innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <h2 style="margin:0">${esc(displayName(profile.entry_id, profile.name))}</h2>
      <button class="btn small" id="profileBack">← Back</button>
    </div>
    <div class="rules" style="margin-top:14px">
      <div class="rule"><div class="rule-ic">🎽</div><div><b>Career</b>
        <p>${career.seasons_played} season${career.seasons_played === 1 ? "" : "s"} played -
        ${career.wins}-${career.draws}-${career.losses} W-D-L, ${career.points_for} pts total</p></div></div>
      <div class="rule"><div class="rule-ic">📈</div><div><b>Current form</b>
        <p>${season ? formStrip(season.log) : '<span class="muted">Hasn\'t played yet</span>'}</p></div></div>
    </div>
    ${!season ? '<p class="empty">This manager hasn\'t played in any season yet.</p>' : `
    <div class="card" style="margin-top:18px">
      <h3 style="margin-top:0">${esc(season.season_name)}${season.division ? ` - Division ${season.division}` : ""}</h3>
      ${!season.log.length ? '<p class="empty">No finished gameweeks yet this season.</p>' : `
      <table><thead><tr><th class="num">GW</th><th>Opponent</th>
          <th class="num">For</th><th class="num">Against</th><th>Result</th></tr></thead>
        <tbody>${season.log.map((g) => `<tr>
            <td class="num">${g.gameweek}</td><td>${esc(displayName(g.opponent_id, g.opponent))}</td>
            <td class="num">${g.own_points}</td><td class="num">${g.opp_points}</td>
            <td>${formBadge(g)}</td>
          </tr>`).join("")}</tbody></table>`}
    </div>`}`;

  el("profileBack").onclick = () => setView(previousViewBeforeProfile);
}

function initToTop() {
  const btn = el("toTop");
  if (!btn) return;
  const onScroll = () => btn.classList.toggle("show", window.scrollY > 400);
  window.addEventListener("scroll", onScroll, { passive: true });
  btn.onclick = () => window.scrollTo({ top: 0, behavior: "smooth" });
  onScroll();
}

// --- boot -----------------------------------------------------------------
(async function boot() {
  loadBranding();
  initBrandEdit();
  initToTop();
  initThemeToggle();
  initNameToggle();
  initSetupCog();
  initMatchupModal();
  // Before anything renders: manager links and the viewer's saved team both key
  // off entry ids, which go stale every season rollover. Show the spinner first
  // so a cold start on Render doesn't sit on an empty page while this lands.
  app().innerHTML = loadingHtml();
  await loadManagerIndex();
  populateMePicker();
  populateSeasonPicker();
  refreshBadge();
  // Return to whatever tab was open if this is a refresh, not a fresh visit.
  const savedView = sessionStorage.getItem("activeView");
  setView(views[savedView] ? savedView : "league");
})();
