import { loadLeague, setTransport, fetchPlayerNews, PRO_ABBR, SLOT, STAT_NAMES } from './api.js';
import { makeDemo } from './demo.js';
import * as A from './analysis.js';

const isExt = typeof chrome !== 'undefined' && !!chrome.storage?.local;
const store = {
  async get(k) {
    if (isExt) return (await chrome.storage.local.get(k))[k];
    try { return JSON.parse(localStorage.getItem(k)); } catch { return null; }
  },
  async set(k, v) {
    if (isExt) return chrome.storage.local.set({ [k]: v });
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ }
  },
};

const full = new URLSearchParams(location.search).has('full') || !isExt;
document.body.classList.toggle('full', full);

const defaultSeason = () => { const d = new Date(); return d.getMonth() >= 7 ? d.getFullYear() + 1 : d.getFullYear(); };
const CACHE_MS = 60 * 1000;
const LOGS_MS = 3 * 3600 * 1000; // short: live scores and lineup changes on ESPN show up quickly
const TABS = [['overview', 'Overview'], ['roster', 'Roster'], ['matchups', 'Matchups'], ['slate', 'Slate'], ['waivers', 'Waivers'], ['players', 'Players'], ['trade', 'Trade'], ['injuries', 'Injuries'], ['playoffs', 'Playoffs'], ['league', 'League'], ['fun', 'Fun'], ['watchlist', 'Watchlist'], ['settings', 'Settings']];

const state = {
  settings: { leagueId: '', season: defaultSeason(), teamId: null, basis: 'smart', demo: false, starred: {} },
  model: null, an: null, tab: 'overview', loading: false, error: null, signedIn: null,
  viewId: null,      // team whose perspective we're showing
  pnotes: {},        // { playerId: { star: bool, note: string } } for this league
  index: new Map(),  // playerId -> { p, ownerId }
  openPlayer: null,
  trade: { partner: null, give: [], get: [] },
  oddsCache: null,
  calc: {},          // memoized season-long results, keyed by data + settings
  scan: null,        // trade-ideas scan: { key, status, done, total, ideas, targets }
  news: new Map(),   // playerId -> { status: 'loading' | 'ok' | 'error', items, at }
  wv: { pos: 'ALL', sort: 'score', showInjured: false },
};

// ---------- helpers
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f0 = n => (Number.isFinite(+n) && n != null ? Math.round(n).toLocaleString() : '–');
const f1 = n => (Number.isFinite(+n) && n != null ? (+n).toFixed(1) : '–');
const val = p => A.value(p, state.settings.basis);
// Actual fantasy points per game this season, scored with the league's settings (matches ESPN).
const avgOf = p => p.stats?.season?.avg ?? null;
const abbr = p => state.model.proTeams[p.proTeamId]?.abbrev || PRO_ABBR[p.proTeamId] || 'FA';
const teamName = id => state.model.teams.find(t => t.id === id)?.name || `Team ${id}`;
const leagueKey = () => (state.settings.demo ? 'demo' : `${state.settings.leagueId}:${state.settings.season}`);
const starredTeam = () => state.settings.starred?.[leagueKey()] ?? null;
const isStar = id => !!state.pnotes[id]?.star;
// Banned = never suggested for you to acquire, anywhere (waivers, streaming, trade
// fill-ins, trade ideas, the finder, targets). Formerly "hidden" (waivers only).
const isBanned = id => !!state.pnotes[id]?.ban;
const bannedSet = () => new Set(Object.keys(state.pnotes).filter(id => state.pnotes[id].ban).map(Number));
const isLocked = id => !!state.pnotes[id]?.lock;
const xBtn = id => `<button class="xbtn" data-act="ban" data-id="${id}" title="Never suggest this player (waivers, trades, everything)" aria-label="Never suggest this player">✕</button>`;
const noteOf = id => state.pnotes[id]?.note || '';
// Bumped on every star / note / lock / ban change so cached results recompute.
const injCalls = () => Object.fromEntries(Object.entries(state.pnotes).filter(([, n]) => n.inj?.mode).map(([id, n]) => [id, n.inj]));
const savePNotes = () => { state.pv = (state.pv || 0) + 1; return store.set(`pnotes:${leagueKey()}`, state.pnotes); };
const pct = x => (Number.isFinite(x) ? `${Math.min(99, Math.max(1, Math.round(x * 100)))}%` : '–');
// For simulated odds: 0% and 100% only when it's certain (`no` / `yes`), else "<1%" and ">99%".
const podds = (x, no = false, yes = false) => (!Number.isFinite(x) ? '–' : x <= 0 && no ? '0%' : x < 0.01 ? '<1%' : x >= 1 && yes ? '100%' : x > 0.99 ? '>99%' : `${Math.round(x * 100)}%`);
// One team's odds as text: make the playoffs, reach the final, win it all.
const teamOdds = (odds, id) => {
  const o = odds.teams[id], s = odds.sure;
  return { playoff: podds(o.playoff, s.playoff, s.playoff), final: podds(o.final, s.bracket, s.final), title: podds(o.title, s.title || (s.bracket && !o.final), s.title) };
};
const STAR = '<span class="star" title="Starred">★</span>';
const FRESH_NEWS_MS = 24 * 3600e3;
const hasFreshNews = p => p.newsAt && Date.now() - p.newsAt < FRESH_NEWS_MS;
function ago(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
const signed = (n, digits = 0) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${digits ? Math.abs(n).toFixed(digits) : Math.round(Math.abs(n)).toLocaleString()}`;
function toast(text) {
  document.querySelector('.toast')?.remove();
  const el = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}
// Memoize expensive season-long calculations until the data, projection basis or
// viewed team changes.
function memo(name, fn) {
  const key = `${state.model.fetchedAt || 'demo'}:${state.settings.basis}:${state.viewId}:${adjustOn()}:${playoffsOn()}:${focusList().join('.')}:${state.pv || 0}`;
  const hit = state.calc[name];
  if (hit?.key === key) return hit.v;
  const v = fn();
  state.calc[name] = { key, v };
  return v;
}
const getNeeds = () => memo('needs', () => A.teamNeeds(state.model, state.settings.basis));
const getCtx = () => memo('ctx', () => {
  const ctx = A.seasonContext(state.model, state.settings.basis);
  return { ...ctx, myBase: ctx.S(state.an.my.roster, state.an.my) };
});

function badge(p) {
  const map = { OUT: ['O', 'b-out'], INJURY_RESERVE: ['IR', 'b-out'], SUSPENSION: ['SSPD', 'b-out'], DAY_TO_DAY: ['DTD', 'b-dtd'], QUESTIONABLE: ['Q', 'b-dtd'] };
  const b = map[p.injury];
  const tip = [p.injuryType, A.returnLabel(p)].filter(Boolean).join(' · ');
  const call = p.injCall ? `<span class="badge b-call" title="Your injury call (overrides ESPN): ${esc(callText(p))}">✎</span>` : '';
  return (b ? `<span class="badge ${b[1]}" ${tip ? `title="${esc(tip)}"` : ''}>${b[0]}</span>` : '') + call;
}
const fmtISO = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
function callText(p) {
  const c = p.injCall;
  if (!c) return '';
  return c.mode === 'healthy' ? 'healthy, playing' : c.mode === 'ofs' ? 'out for the season' : c.back ? `out, back ${fmtISO(c.back)}` : 'out indefinitely';
}
function espnText(p) {
  const e = p.espnInj || p;
  if (e.injury === 'ACTIVE' || !e.injury) return 'healthy';
  if (e.injury === 'DAY_TO_DAY' || e.injury === 'QUESTIONABLE') return 'day-to-day';
  return e.outForSeason ? 'out for the season' : e.returnDate ? `out, back ${fmtISO(e.returnDate)}` : 'out, no return date';
}
// Player panel: set your own injury timeline when you know more than ESPN.
function vInjCall(p) {
  const c = p.injCall;
  const today = A.spDate(state.model, state.model.currentSP).toLocaleDateString('en-CA');
  const chip = (v, label) => `<button class="chip ${c?.mode === v && (v !== 'out' || !c.back) ? 'on' : ''}" data-act="injset" data-v="${v}">${label}</button>`;
  return `<div class="injcall"><div class="rk-label">Injury timeline <span class="muted">ESPN: ${esc(espnText(p))}</span></div>
    <div class="chips" style="margin:0 0 6px">
      <label class="injdate">Back on <input type="date" data-act="injdate" min="${today}" value="${c?.mode === 'out' && c.back ? c.back : ''}"></label>
      ${chip('out', 'Out indefinitely')}${chip('ofs', 'Out for season')}${chip('healthy', 'Healthy')}
      ${c ? '<button class="link" data-act="injset" data-v="">Use ESPN’s</button>' : ''}
    </div>
    <p class="small ${c ? 'up' : 'muted'}" style="margin:0">${c ? `Your call: ${esc(callText(p))}. Used everywhere instead of ESPN's: lineups, projections, trades, waivers and teammates' usage.` : 'Know more than ESPN? Set when he’s back (or that he’s healthy) and every projection uses your call.'}</p></div>`;
}
function pCell(p, extra = '') {
  const pos = p.eligible?.length ? p.eligible.join('/') : p.pos;
  const marks = (isStar(p.id) ? STAR : '') + (isLocked(p.id) ? '<span class="lockmark" title="Untouchable: never offered in trades">🔒</span>' : '') + (isBanned(p.id) ? '<span class="lockmark" title="Never suggested to you">🚫</span>' : '') + (noteOf(p.id) ? '<span class="has-note" title="Has notes">✎</span>' : '');
  const news = hasFreshNews(p) ? `<span class="newsdot" title="News ${ago(p.newsAt)}: open for details"></span>` : '';
  return `<div class="pl"><span class="pn" data-player="${p.id}" title="Notes, news & details">${esc(p.name)}${marks}${news}${badge(p)}${extra}</span><span class="pm">${esc(abbr(p))} · ${esc(pos)}</span></div>`;
}
const trendCell = t => (t == null ? '<td class="num muted">–</td>' : `<td class="num ${t >= 1.5 ? 'up' : t <= -1.5 ? 'down' : 'muted'}">${t > 0 ? '+' : ''}${t.toFixed(1)}</td>`);

// ---------- data
// Reads ESPN's login cookies straight from Chrome (any espn.com subdomain).
// Searches every cookie store (normal + incognito) and partitioned cookies; manual values win.
async function espnCookie(name) {
  const manual = name === 'espn_s2' ? state.settings.espnS2 : name === 'SWID' ? state.settings.swid : null;
  if (manual) return manual.trim();
  if (!isExt || !chrome.cookies) return null;
  const isEspn = c => c.value && /(^|\.)espn\.com$/.test(c.domain.replace(/^\./, ''));
  const queries = [{ name }, { name, partitionKey: {} }];
  try {
    for (const store of await chrome.cookies.getAllCookieStores()) {
      for (const q of queries) {
        try {
          const hit = (await chrome.cookies.getAll({ ...q, storeId: store.id })).find(isEspn);
          if (hit) return hit.value;
        } catch { /* partitionKey unsupported on older Chrome */ }
      }
    }
  } catch { /* ignore */ }
  return null;
}
const swid = () => espnCookie('SWID');
async function checkSignedIn() {
  if (!isExt || !chrome.cookies) return null;
  return !!(await espnCookie('espn_s2'));
}
// Chrome often won't attach espn.com cookies to an extension's requests (third-party
// cookie rules), so we attach them ourselves to calls to ESPN's fantasy API.
async function attachEspnAuth() {
  const [s2, sw] = await Promise.all([espnCookie('espn_s2'), espnCookie('SWID')]);
  state.authDiag = { s2: !!s2, swid: !!sw, rules: !!(isExt && chrome.declarativeNetRequest) };
  if (!isExt || !chrome.declarativeNetRequest) return false;
  const rule = s2 && sw && {
    id: 1, priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value: `espn_s2=${s2}; SWID=${sw}` }] },
    condition: { urlFilter: '||lm-api-reads.fantasy.espn.com/apis/', resourceTypes: ['xmlhttprequest'] },
  };
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: rule ? [rule] : [] });
  return !!rule;
}
// Preferred path: run ESPN requests inside a fantasy.espn.com tab. To ESPN that looks
// like its own site asking, so the user's login just works with zero setup.
async function getEspnTab() {
  const tabs = await chrome.tabs.query({ url: 'https://fantasy.espn.com/*' });
  const tab = tabs.find(t => !t.discarded && t.status === 'complete') || tabs.find(t => !t.discarded);
  if (tab) return { id: tab.id, opened: false };
  const t = await chrome.tabs.create({ url: 'https://fantasy.espn.com/basketball/', active: false });
  await new Promise(done => {
    const timer = setTimeout(finish, 15000);
    function finish() { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpd); done(); }
    function onUpd(id, info) { if (id === t.id && info.status === 'complete') finish(); }
    chrome.tabs.onUpdated.addListener(onUpd);
  });
  return { id: t.id, opened: true };
}
const tabTransport = tabId => async (url, headers) => {
  const [inj] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (u, h) => {
      const r = await fetch(u, { credentials: 'include', headers: h });
      return { status: r.status, text: await r.text() };
    },
    args: [url, headers],
  });
  if (!inj?.result) throw new Error('ESPN tab did not respond');
  return inj.result;
};

async function detectFromTab() {
  if (!isExt || !chrome.tabs) return null;
  try {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    const u = new URL(t?.url || '');
    if (!u.hostname.endsWith('espn.com') || !u.pathname.includes('basketball')) return null;
    const leagueId = u.searchParams.get('leagueId');
    if (!leagueId) return null;
    return { leagueId, season: u.searchParams.get('seasonId'), teamId: u.searchParams.get('teamId') };
  } catch { return null; }
}

async function load(force = false) {
  const s = state.settings;
  if (!s.demo && !s.leagueId) { state.tab = 'settings'; render(); return; }
  state.loading = true; state.error = null; render();
  try {
    let model;
    if (s.demo) model = makeDemo();
    else {
      const key = `cache:v13:${s.leagueId}:${s.season}`; // bump when the parser changes
      const c = force ? null : await store.get(key);
      if (c && Date.now() - c.at < CACHE_MS) model = c.model;
      else {
        let espnTab = null;
        if (isExt && chrome.scripting && !s.espnS2) {
          try { espnTab = await getEspnTab(); } catch (e) { console.warn('No ESPN tab', e); }
        }
        // Game logs only change once a day: reuse them for 3 hours.
        const logKey = `logs:v2:${s.leagueId}:${s.season}`, histKey = `trades:v1:${s.leagueId}:${s.season}`;
        const lc = await store.get(logKey);
        const opts = { logs: lc && Date.now() - lc.at < LOGS_MS ? lc : null, tradeHist: await store.get(histKey) };
        try {
          if (espnTab) {
            setTransport(tabTransport(espnTab.id));
            try {
              model = await loadLeague(s, opts);
            } catch (e) {
              if (e.kind === 'auth') {
                e.message = "ESPN says you're not signed in, or this account isn't in the league. Sign in on fantasy.espn.com with the account that's in the league, then refresh.";
                throw e;
              }
              if (e.kind === 'notfound') throw e;
              console.warn('Tab route failed, trying direct', e);
            }
          }
        } finally {
          setTransport(null);
          if (espnTab?.opened) chrome.tabs.remove(espnTab.id).catch(() => {});
        }
        const authed = model ? true : await attachEspnAuth();
        if (!model) try {
          model = await loadLeague(s, opts);
        } catch (e) {
          if (e.kind === 'auth' && !authed) {
            const d = state.authDiag || {};
            e.message = `Private league, and the extension couldn't read your ESPN login (espn_s2 ${d.s2 ? 'found' : 'missing'}, SWID ${d.swid ? 'found' : 'missing'}${d.rules ? '' : ', header permission missing — reload the extension'}). Paste them in Settings → Private league login.`;
          }
          else if (e.kind === 'auth') e.message = 'Found your ESPN login, but ESPN still refused. Make sure the account you signed in with is in this league, or sign out and back in at espn.com to refresh it.';
          throw e;
        }
        model.fetchedAt = Date.now();
        if (model.gameLogs?.fresh) await store.set(logKey, { at: model.gameLogs.at, logs: model.gameLogs.logs, start: model.gameLogs.start, trades: model.gameLogs.trades });
        delete model.gameLogs;
        if (model.tradeHist) await store.set(histKey, model.tradeHist);
        delete model.tradeHist;
        await store.set(key, { at: Date.now(), model });
      }
    }
    // Last games of the week are over: move on to the next matchup (ESPN only rolls over overnight).
    A.rollWeek(model);
    // Main team: the one you starred, else your ESPN login's team, else the first team.
    const has = id => id != null && model.teams.some(t => t.id === +id);
    let tid = starredTeam() ?? (s.demo ? model.myTeamId : s.teamId);
    if (!has(tid)) {
      const sw = (await swid())?.toLowerCase();
      tid = (sw && model.teams.find(t => t.owners?.some(o => String(o).toLowerCase() === sw))?.id) ?? model.teams[0]?.id;
    }
    if (!has(state.viewId) || state.loadedKey !== leagueKey()) state.viewId = +tid;
    state.loadedKey = leagueKey();
    state.pnotes = (await store.get(`pnotes:${leagueKey()}`)) || {};
    // Players hidden from waivers in older versions become banned (never suggested).
    let migrated = false;
    for (const [id, n] of Object.entries(state.pnotes)) if (n.hidden) { state.pnotes[id] = { ...n, ban: true }; delete state.pnotes[id].hidden; migrated = true; }
    if (migrated) await savePNotes();
    state.model = model;
    // Fit the smart blend to this league's own game logs (keeps the defaults without them).
    // The fit only changes when the logs do, so it's saved and reused until then.
    const logPlayers = new Set([...model.teams.flatMap(t => t.roster), ...model.freeAgents].filter(p => p.log?.length).map(p => p.id)).size;
    const tuneKey = `${model.logStart}:${model.currentSP}:${logPlayers}`;
    const saved = s.demo ? null : await store.get(`tune:${leagueKey()}`);
    state.tune = saved?.key === tuneKey ? saved.tune : A.tuneSmart(model);
    if (!s.demo && saved?.key !== tuneKey) await store.set(`tune:${leagueKey()}`, { key: tuneKey, tune: state.tune });
    A.setSmartParams(state.tune?.params);
    reanalyze();
    if (state.tab === 'settings' && !state.stayOnSettings) state.tab = 'overview';
  } catch (e) {
    console.error(e);
    state.error = e.message || String(e);
    state.model = null;
  }
  state.stayOnSettings = false;
  state.loading = false;
  render();
}
const adjustOn = () => state.settings.adjust !== false;
const playoffsOn = () => state.settings.playoffs !== false;
// Focus matchups: the weeks you've chosen to play for, saved per league and team.
const focusKey = () => `${leagueKey()}:${state.viewId}`;
const focusList = () => (state.settings.focus?.[focusKey()] || []).map(Number);
// The focus weeks still to play for the team you're viewing, or null.
const focusLeft = () => (state.model && state.an ? A.focusPeriods(state.model, state.an.my.id) : null);
const poss = name => (/s$/i.test(name) ? `${name}’` : `${name}’s`);
const wkName = id => (id > state.model.regularPeriods ? `Playoffs Rd ${A.playoffPeriods(state.model).indexOf(id) + 1}` : `Wk ${id}`);
// Who the team you're viewing plays in a week (null for a bye or an undrawn playoff round).
function oppIn(id) {
  const m = state.model, me = state.an.my.id;
  const g = m.matchups.find(x => x.period === id && x.home && x.away && (x.home.teamId === me || x.away.teamId === me));
  return g ? m.teams.find(t => t.id === (g.home.teamId === me ? g.away.teamId : g.home.teamId)) : null;
}
// What season-long numbers cover, for labels.
const horizon = () => {
  const f = focusLeft();
  if (f) return `focus matchups only (${f.map(wkName).join(', ')})`;
  return playoffsOn() ? 'rest of the season + playoffs' : 'rest of the regular season';
};
function reanalyze() {
  const m = state.model;
  if (!m) { state.an = null; return; }
  m.myTeamId = state.viewId;
  A.setAdjustments({ usage: adjustOn(), rest: adjustOn(), opp: adjustOn(), playoffs: playoffsOn() });
  A.setFocus(state.viewId, focusList());
  // Players you've X'd out never show up in waiver suggestions, streaming plans or stash
  // lists (but still count as teammates for usage and as trade fill-ins).
  m.banned = bannedSet();
  // Your injury calls override ESPN's status everywhere.
  A.applyInjuryCalls(m, injCalls());
  state.an = A.analyze({ ...m, freeAgents: m.freeAgents.filter(p => !m.banned.has(p.id)), poolFAs: m.freeAgents }, state.settings.basis);
  state.index = new Map();
  for (const t of m.teams) for (const p of t.roster) state.index.set(p.id, { p, ownerId: t.id });
  for (const p of [...m.freeAgents, ...(m.tradePlayers || [])]) if (!state.index.has(p.id)) state.index.set(p.id, { p, ownerId: null });
}
async function setInjCall(id, call) {
  const { inj, ...rest } = state.pnotes[id] || {};
  state.pnotes[id] = call ? { ...rest, inj: call } : rest;
  const name = state.index.get(id)?.p.name || 'Player';
  await afterInjCall(call ? `${name}: ${call.mode === 'healthy' ? 'healthy' : call.mode === 'ofs' ? 'out for the season' : call.back ? `back ${fmtISO(call.back)}` : 'out indefinitely'} (your call)` : `${name}: back to ESPN's injury info`);
}
async function afterInjCall(msg) {
  await savePNotes();
  // A fresh model object drops calculations cached on the old one (teammates' usage etc.).
  state.model = { ...state.model };
  reanalyze(); state.keepScroll = true; render(); toast(msg);
}
async function saveSettings() { await store.set('settings', state.settings); }
async function setFocusList(list, msg = '') {
  const m = state.model;
  const clean = [...new Set(list.map(Number))].filter(id => id >= m.currentPeriod).sort((a, b) => a - b);
  state.settings.focus ||= {};
  if (clean.length) state.settings.focus[focusKey()] = clean; else delete state.settings.focus[focusKey()];
  await saveSettings(); reanalyze(); state.keepScroll = true; render();
  toast(msg || (clean.length ? `Focusing on ${clean.map(wkName).join(', ')}` : 'Focus off: every week counts again'));
}

// ---------- views
function vHeader() {
  const m = state.model;
  const opts = Object.entries(A.BASIS).map(([k, v]) => `<option value="${k}" ${k === state.settings.basis ? 'selected' : ''}>${v}</option>`).join('');
  return `<header>
    <div class="brand"><span class="mark" aria-hidden="true"></span><span class="wm">LinedUp<em>Better</em></span></div>
    ${m ? vTeamPicker() : ''}
    <div class="spacer"></div>
    ${m ? `<label class="basis" title="How projected points per game (Proj/G) are calculated. Avg is always the real season average."><span>Proj</span><select data-act="basis">${opts}</select></label>` : ''}
    ${m?.fetchedAt ? `<span class="upd" title="Last loaded from ESPN">${ago(m.fetchedAt)}</span>` : ''}
    ${m ? `<button class="ghost" data-act="search" title="Search players, teams and pages (⌘K, Ctrl+K or /)" aria-label="Search">${ICON.search}</button>` : ''}
    <button class="ghost" data-act="refresh" title="Refresh from ESPN (R)" aria-label="Refresh">${ICON.refresh}</button>
    ${isExt && !full ? `<button class="ghost" data-act="expand" title="Open in a full tab" aria-label="Open full view">${ICON.expand}</button>` : ''}
  </header>
  <nav>${TABS.map(([k, v]) => `<button data-tab="${k}" class="${state.tab === k ? 'on' : ''}">${v}</button>`).join('')}</nav>`;
}

function vTeamPicker() {
  const m = state.model;
  const main = starredTeam() ?? null;
  const viewing = state.viewId;
  const isMain = main === viewing;
  const opts = m.teams.map(t => `<option value="${t.id}" ${t.id === viewing ? 'selected' : ''}>${t.id === main ? '★ ' : ''}${esc(t.name)}</option>`).join('');
  return `<div class="ctx">
    <button class="starbtn ${isMain ? 'on' : ''}" data-act="star-team" title="${isMain ? 'This is your main team (opens first)' : 'Make this your main team (opens first)'}" aria-label="Star team">${isMain ? '★' : '☆'}</button>
    <select class="teamsel" data-act="view" title="See the league from any team's point of view">${opts}</select>
    ${main != null && !isMain ? '<button class="pill ghostpill" data-act="home" title="Back to your starred team">My team</button>' : ''}
    <span class="sep">/</span><span class="muted lgname">${esc(m.name)}</span>
    ${m.demo ? '<span class="pill" data-tab="settings" title="Connect your league in Settings">Sample data</span>' : ''}
  </div>`;
}

const ICON = {
  search: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  expand: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M10 20H4v-6"/><path d="M20 4l-7 7"/><path d="M4 20l7-7"/></svg>',
};

function vOverview() {
  const { an, model: m } = state;
  const my = an.my;
  const x = an.matchup;
  const sorted = standings();
  const rank = sorted.findIndex(t => t.id === my.id) + 1;
  const gp = my.wins + my.losses + my.ties;
  const odds = getOdds(), o = teamOdds(odds, my.id);
  const strip = `<div class="strip">
    <div><span class="k">Record</span><span class="v">${my.wins}-${my.losses}${my.ties ? '-' + my.ties : ''}</span></div>
    <div><span class="k">Standing</span><span class="v">${rank}<small>/${m.teams.length}</small></span></div>
    <div><span class="k">Avg / week</span><span class="v">${gp ? f0(my.pf / gp) : '–'}</span></div>
    <div><span class="k">__GLABEL__</span><span class="v">__GVAL__</span></div>
    ${odds.hasTitle ? `<div class="go" data-tab="playoffs" title="Chance to win the league: ${o.playoff} to make the playoffs, ${o.final} to reach the final. Click for the bracket."><span class="k">Title odds</span><span class="v">${o.title}</span></div>` : ''}
  </div>`;
  return vBoard(strip) + vOverviewBody();
}

// Scoreboard with ‹ › to step through the viewed team's matchups: live week, final
// results for past weeks, predicted scores for future ones.
function vBoard(strip) {
  const { an, model: m } = state;
  const my = an.my;
  const sched = A.teamSchedule(m, my.id, state.settings.basis);
  const periods = sched.map(x => x.period);
  let period = state.boardPeriod ?? m.currentPeriod;
  if (periods.length && !periods.includes(period)) period = periods.reduce((a, b) => (Math.abs(b - m.currentPeriod) < Math.abs(a - m.currentPeriod) ? b : a));
  const i = periods.indexOf(period);
  const prev = periods[i - 1], next = periods[i + 1];
  const live = period === m.currentPeriod;
  const g = sched[i];
  const label = period > m.regularPeriods ? `Playoffs · ${A.periodRange(m, period)}` : A.periodRange(m, period);
  const nav = `<div class="board-top">
      <div class="wknav">
        <button class="arrow" data-act="wk" data-p="${prev ?? ''}" ${prev == null ? 'disabled' : ''} aria-label="Previous week">‹</button>
        <span>Week ${period}</span>
        <button class="arrow" data-act="wk" data-p="${next ?? ''}" ${next == null ? 'disabled' : ''} aria-label="Next week">›</button>
        ${!live ? `<button class="wkback" data-act="wk" data-p="${m.currentPeriod}">This week</button>` : ''}
      </div>
      <span>${label}</span></div>`;
  const fillStrip = (label, v) => strip.replace('__GLABEL__', label).replace('__GVAL__', v);
  if (!g || !g.opp) return `<section class="board">${nav}<p class="muted" style="margin:18px 0">${g ? 'Bye week.' : 'No matchup scheduled.'}</p>${fillStrip('Games left', live ? an.base.games : '–')}</section>`;

  // Live week uses the main analysis (lineup-aware); other weeks use the schedule projection.
  const x = live && an.matchup && !an.matchup.bye ? an.matchup
    : { opp: g.opp, myPts: g.myPts, oppPts: g.oppPts, myProj: g.myProj, oppProj: g.oppProj, myGames: g.myGames, oppGames: g.oppGames, winProb: g.winProb };
  const future = period > m.currentPeriod;
  const done = period < m.currentPeriod;
  const big = (pts, proj) => (future ? proj : pts);
  const sub = (proj, games) => (done ? 'final' : future ? `projected · ${games} games` : `proj <b>${f0(proj)}</b> · ${games} games left`);
  const wp = Math.min(99, Math.max(1, Math.round((x.winProb ?? 0.5) * 100)));
  const result = done ? `<div class="odds"><span class="a">${g.won ? 'WIN' : g.tie ? 'TIE' : 'LOSS'}</span><div class="bar"><i style="width:${g.won ? 100 : g.tie ? 50 : 0}%"></i></div><span class="b">${f0(Math.abs(g.myPts - g.oppPts))} pt margin</span></div>`
    : `<div class="odds"><span class="a">${wp}%</span><div class="bar"><i style="width:${wp}%"></i></div><span class="b">${100 - wp}%</span></div>`;
  return `<section class="board ${future ? 'future' : ''}">${nav}
      <div class="score">
        <div class="side me"><div class="tn">${esc(my.name)}</div><div class="pts">${f0(big(x.myPts, x.myProj))}</div><div class="proj">${sub(x.myProj, x.myGames)}</div></div>
        <div class="vs">vs</div>
        <div class="side them"><div class="tn"><button class="tlink" data-view="${x.opp.id}" title="View as this team">${esc(x.opp.name)}</button></div><div class="pts">${f0(big(x.oppPts, x.oppProj))}</div><div class="proj">${sub(x.oppProj, x.oppGames)}</div></div>
      </div>
      ${result}
      ${done ? fillStrip('Week ' + period, 'Final') : fillStrip(future ? `Wk ${period} games` : 'Games left', x.myGames)}
    </section>`;
}

function vOverviewBody() {
  const { an } = state;
  let h = '';

  const picks = an.waivers.filter(w => !A.isOut(w.p)).sort((a, b) => b.weekGain - a.weekGain).slice(0, 6);
  h += `<div class="grid2">
    <section class="card"><h3>The rundown</h3><ul class="notes">
      ${an.feedback.map(n => `<li class="note t-${n.type}"><span class="tag">${esc(n.tag)}</span><div><b>${esc(n.title)}</b>${n.detail ? `<span>${esc(n.detail)}</span>` : ''}</div></li>`).join('')}
    </ul></section>
    <section class="card"><h3>Pickups this week <span class="r">${an.drop ? `for ${esc(an.drop.name)}` : ''}</span></h3>
      ${picks.map((w, i) => `<div class="pick"><span class="rk">${String(i + 1).padStart(2, '0')}</span>${pCell(w.p)}<div class="meta">${f1(avgOf(w.p))}<small> avg</small> · ${f1(w.v)}<small> proj</small><br>${w.gl}<small> games</small></div><div class="gain">${w.weekGain > 0 ? '+' : ''}${f0(w.weekGain)}</div>${xBtn(w.p.id)}</div>`).join('') || '<p class="muted">No free agents loaded.</p>'}
      <button class="link" data-tab="waivers">Full waiver wire →</button>
    </section>
  </div>`;
  return h + vWeekOdds() + vDayByDay() + vRosterNews();
}

// How this week could go: the spread of final margins (shaded = you win), the win chance
// day by day so far, and the players whose hot or cold week moves it most.
function vWeekOdds() {
  const { an, model: m } = state;
  if (!an.matchup || an.matchup.bye) return '';
  const w = memo('week', () => A.weekOutlook(m, an.my.id, state.settings.basis));
  if (!w || (!w.mine.length && !w.theirs.length)) return '';
  const by = x => `${x >= 0 ? 'win' : 'lose'} by ${f0(Math.abs(x))}`, bying = x => `${x >= 0 ? 'winning' : 'losing'} by ${f0(Math.abs(x))}`;

  // Margin curve: a bell around the projected margin; the area right of zero = win chance.
  const W = 400, H = 118, base = 96;
  const lo = Math.min(-w.sd * 0.5, w.margin - 2.8 * w.sd), hi = Math.max(w.sd * 0.5, w.margin + 2.8 * w.sd);
  const X = v => (v - lo) / (hi - lo) * W, Y = v => base - 80 * Math.exp(-0.5 * ((v - w.margin) / w.sd) ** 2);
  const area = (a, b) => {
    if (b <= a) return '';
    const pts = Array.from({ length: 41 }, (_, i) => a + (b - a) * i / 40);
    return `M${X(a).toFixed(1)} ${base}` + pts.map(v => `L${X(v).toFixed(1)} ${Y(v).toFixed(1)}`).join('') + `L${X(b).toFixed(1)} ${base}Z`;
  };
  const anchor = x => (x < 70 ? 'start' : x > W - 70 ? 'end' : 'middle');
  const zx = X(0), mx = X(w.margin);
  const curve = `<svg class="wk-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Projected final margin: most likely you ${by(w.margin)}; ${pct(w.wp)} chance you win">
      <path class="lose" d="${area(lo, 0)}"/><path class="win" d="${area(0, hi)}"/>
      <line class="zero" x1="${zx.toFixed(1)}" x2="${zx.toFixed(1)}" y1="8" y2="${base}"/>
      <line class="mean" x1="${mx.toFixed(1)}" x2="${mx.toFixed(1)}" y1="${Y(w.margin).toFixed(1)}" y2="${base}"/>
      ${Math.abs(zx - mx) > 58 ? `<text x="${zx.toFixed(1)}" y="${H - 6}" text-anchor="${anchor(zx)}">even</text>` : ''}
      <text class="b" x="${mx.toFixed(1)}" y="${H - 6}" text-anchor="${anchor(mx)}">${by(w.margin)}</text></svg>`;

  // Win chance at the start of each day so far, then now.
  const P = w.path, n = P.length, PW = 400, pb = 92, pt = 14;
  const px = i => (n < 2 ? PW / 2 : 22 + (PW - 44) * i / (n - 1)), py = v => pb - (pb - pt) * v;
  const line = P.map((d, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)} ${py(d.wp).toFixed(1)}`).join('');
  const path = n < 2 ? '<p class="muted small">ESPN hasn’t sent daily scores for this matchup, so there’s no history to draw yet.</p>'
    : `<svg class="wk-svg" viewBox="0 0 ${PW} ${H}" role="img" aria-label="Win chance so far: ${P.map(d => pct(d.wp)).join(', ')}">
      <line class="half" x1="0" x2="${PW}" y1="${py(0.5)}" y2="${py(0.5)}"/>
      <path class="fill" d="${line}L${px(n - 1).toFixed(1)} ${pb}L${px(0).toFixed(1)} ${pb}Z"/><path class="line" d="${line}"/>
      ${P.map((d, i) => `<g><title>${d.now ? 'Now' : `Going into ${A.fmtDow(A.spDate(m, d.sp))}`}: ${pct(d.wp)} (${f0(d.my)}–${f0(d.opp)})</title>
        <circle class="${d.now ? 'now' : ''}" cx="${px(i).toFixed(1)}" cy="${py(d.wp).toFixed(1)}" r="${d.now ? 5 : 3}"/>
        <text class="${d.now ? 'b' : ''}" x="${px(i).toFixed(1)}" y="${(py(d.wp) + (d.wp > 0.82 ? 17 : -9)).toFixed(1)}" text-anchor="middle">${pct(d.wp)}</text>
        <text x="${px(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${d.now ? 'now' : A.fmtDow(A.spDate(m, d.sp))}</text></g>`).join('')}</svg>`;

  const row = x => `<div class="swp">${pCell(x.p)}<span class="small muted">${x.games} game${x.games === 1 ? '' : 's'}</span>
      <span class="sw-r" title="Your win chance if their week runs cold or hot (one standard deviation, from their own game-to-game swings)"><small>cold</small> ${pct(x.cold)} <small>hot</small> <b class="${x.hot >= x.cold ? 'up' : 'down'}">${pct(x.hot)}</b></span></div>`;
  const pc = w.pace;
  const pace = !pc ? '' : pc.need <= 0 ? `You’ve already passed what ${esc(w.opp.name)} is projected to finish with.`
    : w.margin < 0 ? `To catch them you need <b>${f1(pc.need)}</b> points per game over your ${pc.games} games left. You’re projected for ${f1(pc.proj)}.`
    : `You need <b>${f1(pc.need)}</b> points per game over your ${pc.games} games left to finish level with them. You’re projected for ${f1(pc.proj)}.`;
  return `<section class="card" id="weekodds"><h3>How this week could go <span class="r muted small">vs ${esc(w.opp.name)}</span></h3>
    <div class="grid2 wk-grid">
      <div><div class="rk-label">Final margin · highlighted = you win (${pct(w.wp)})</div>${curve}</div>
      <div><div class="rk-label">Your win chance, day by day · dashed = 50%</div>${path}</div>
    </div>
    <p class="wk-say">8 times in 10 you end up somewhere between <b>${bying(w.lo)}</b> and <b>${bying(w.hi)}</b>. ${pace}</p>
    <div class="grid2 wk-grid">
      <div><div class="rk-label">Your swing players</div>${w.mine.map(row).join('') || '<p class="muted small">No games left.</p>'}</div>
      <div><div class="rk-label">Their swing players</div>${w.theirs.map(row).join('') || '<p class="muted small">No games left.</p>'}</div>
    </div>
    <p class="muted small" style="margin-bottom:0">Swing players: your win chance if that player’s remaining games run cold or hot. Earlier days are rebuilt from the scores then plus today’s rosters.</p></section>`;
}

// Remaining days of the live matchup: your projected points and games vs theirs.
function vDayByDay() {
  const { an, model: m } = state;
  const x = an.matchup;
  if (!x || x.bye || !x.myDays?.length) return '';
  const max = Math.max(1, ...x.myDays.map(d => d.pts), ...x.oppDays.map(d => d.pts));
  const rows = x.myDays.map((d, i) => {
    const o = x.oppDays[i] || { pts: 0, starters: [] };
    const date = A.spDate(m, d.sp);
    const edge = d.pts - o.pts;
    return `<div class="dd ${d.sp === m.currentSP ? 'today' : ''}">
      <span class="dl">${A.fmtDow(date)} <small>${date.getDate()}</small></span>
      <div class="dbars"><div class="db me" style="width:${(d.pts / max * 100).toFixed(1)}%"></div><div class="db them" style="width:${(o.pts / max * 100).toFixed(1)}%"></div></div>
      <span class="dv"><b>${f0(d.pts)}</b> – ${f0(o.pts)}</span>
      <span class="dg" title="Games started, you vs them">${d.starters.length} v ${o.starters.length} g</span>
      <span class="de ${edge >= 0 ? 'up' : 'down'}">${signed(edge)}</span>
      ${d.open ? `<span class="dopen" data-tab="waivers" title="Empty lineup slots this day: stream someone who plays">${d.open} open</span>` : '<span></span>'}
    </div>`;
  }).join('');
  return `<section class="card"><h3>Day by day vs ${esc(x.opp.name)} <span class="r muted small"><i class="lg me"></i>you <i class="lg them"></i>them · projected, rest of this matchup</span></h3><div class="ddlist">${rows}</div></section>`;
}

// ---- News
function newsHtml(id, mode) {
  if (state.model?.demo) return '<p class="muted small">News shows up for real ESPN leagues.</p>';
  const n = state.news.get(id);
  if (!n || n.status === 'loading') return '<p class="muted small">Loading news…</p>';
  if (n.status === 'error') return '<p class="muted small">Couldn\'t load news right now.</p>';
  if (!n.items.length) return '<p class="muted small">No news in the last 30 days.</p>';
  const items = mode === 'one' ? n.items.slice(0, 1) : n.items;
  return items.map(x => `<div class="newsitem">
      <div class="nh">${esc(x.headline)}</div>
      ${mode === 'one' || !x.story || x.story === x.headline ? '' : `<div class="ns">${esc(x.story.length > 420 ? x.story.slice(0, 420) + '…' : x.story)}</div>`}
      <div class="nm">${x.published ? ago(Date.parse(x.published)) : ''}${x.type === 'Rotowire' ? ' · RotoWire' : x.type ? ' · ' + esc(x.type) : ''}${x.link && mode !== 'one' ? ` · <a href="${esc(x.link)}" target="_blank" rel="noopener">ESPN ↗</a>` : ''}</div>
    </div>`).join('');
}
// Fetch news once per player per 10 minutes; fill any visible news boxes in place
// (no full re-render, so typing in notes is never interrupted).
function ensureNews(id) {
  if (state.model?.demo) return;
  const n = state.news.get(id);
  if (n && (n.status === 'loading' || Date.now() - n.at < 10 * 60e3)) return;
  state.news.set(id, { status: 'loading', items: [], at: Date.now() });
  fetchPlayerNews(id)
    .then(items => state.news.set(id, { status: 'ok', items, at: Date.now() }))
    .catch(() => state.news.set(id, { status: 'error', items: [], at: Date.now() }))
    .finally(() => document.querySelectorAll(`[data-news="${id}"]`).forEach(el => { el.innerHTML = newsHtml(id, el.dataset.mode); }));
}

function vRosterNews() {
  const { an, model: m } = state;
  if (m.demo) return '';
  const recent = an.my.roster.filter(p => p.newsAt && Date.now() - p.newsAt < 4 * 24 * 3600e3).sort((a, b) => b.newsAt - a.newsAt).slice(0, 6);
  if (!recent.length) return '';
  setTimeout(() => recent.forEach(p => ensureNews(p.id)), 0);
  return `<section class="card"><h3>Latest on ${esc(an.my.name)} <span class="r muted small">ESPN fantasy news · click a name for more</span></h3>
    ${recent.map(p => `<div class="newsrow">${pCell(p)}<div class="newsbox" data-news="${p.id}" data-mode="one">${newsHtml(p.id, 'one')}</div></div>`).join('')}</section>`;
}

// Days to show in schedule grids. Long matchups (opening week, All-Star, playoffs)
// span two weeks, so show the Mon–Sun week that contains today.
function weekWindow(m) {
  const all = m.periods[m.currentPeriod] || [];
  const monday = sp => { const d = A.spDate(m, sp); return sp - ((d.getDay() + 6) % 7); };
  const today = Math.min(Math.max(m.currentSP, all[0] ?? 1), all[all.length - 1] ?? 1);
  return { all, sps: all.length > 7 ? all.filter(sp => monday(sp) === monday(today)) : all };
}

function vRoster() {
  const { an, model: m } = state;
  const { all, sps } = weekWindow(m);
  const order = s => (s === 13 ? 99 : s === 12 ? 50 : s ?? 40);
  const roster = an.my.roster.slice().sort((a, b) => order(a.slot) - order(b.slot) || val(b) - val(a));
  const dayHead = sps.map(sp => {
    const d = A.spDate(m, sp);
    const cls = sp === m.currentSP ? 'today' : sp < m.currentSP ? 'past' : '';
    return `<th class="day ${cls}">${A.fmtDow(d)}<br>${d.getDate()}</th>`;
  }).join('');
  // Best-lineup plan for each remaining day: who starts, who sits, who's out.
  const plan = Object.fromEntries(an.base.days.map(d => [d.sp, new Set(d.starters)]));
  const rows = roster.map(p => {
    const s = p.stats;
    const cells = sps.map(sp => {
      const g = A.gameOn(m, p, sp);
      const cls = sp < m.currentSP ? 'past' : '';
      if (!g) return `<td class="day ${cls}"></td>`;
      const b2b = A.isB2B(m, p, sp);
      let st = '', tip = `${g.home ? 'vs' : '@'} ${m.proTeams[g.opp]?.abbrev || PRO_ABBR[g.opp] || ''}`;
      if (plan[sp] && A.gameLeft(m, p, sp)) {
        if (!A.availableOn(m, p, sp)) { st = 'inj'; tip += ` · out (${A.returnLabel(p)})`; }
        else if (plan[sp].has(p)) { st = 'st'; tip += ' · starts in your best lineup'; }
        else { st = 'bn'; tip += ' · bench: lineup is full that day'; }
      }
      if (b2b) tip += ' · back-to-back';
      return `<td class="day ${cls}"><span class="gm ${g.home ? 'home' : ''} ${b2b ? 'b2b' : ''} ${st}" title="${esc(tip)}">${g.home ? '' : '@'}${esc(m.proTeams[g.opp]?.abbrev || PRO_ABBR[g.opp] || '')}</span></td>`;
    }).join('');
    return `<tr class="${p.slot === 13 ? 'ir' : ''}">
      <td class="slot">${SLOT[p.slot] ?? ''}</td><td>${pCell(p)}</td>
      <td class="num"><b>${f1(val(p))}</b></td><td class="num">${f1(s.season?.avg)}</td><td class="num">${f1(s.l15?.avg)}</td>
      ${trendCell(s.l15 && s.season && s.season.gp >= 8 ? s.l15.avg - s.season.avg : null)}
      <td class="num">${A.gamesIn(m, p, an.rem)}</td>${cells}</tr>`;
  }).join('');
  const dayIdx = Object.fromEntries(an.base.days.map(d => [d.sp, d]));
  const foot = sps.map(sp => {
    const d = dayIdx[sp];
    if (!d) return '<td class="day"></td>';
    const cls = d.open ? 'under' : d.benched ? 'over' : '';
    return `<td class="day"><span class="cnt ${cls}" title="${d.playing} playing / ${m.starters} slots">${d.playing}/${m.starters}</span></td>`;
  }).join('');
  return vLineupCard() + `<section class="card"><h3>${esc(an.my.name)} · week ${m.currentPeriod} <span class="r muted small">${A.periodRange(m, m.currentPeriod)}${all.length > 7 ? ` · showing ${A.fmtMD(A.spDate(m, sps[0]))} – ${A.fmtMD(A.spDate(m, sps[sps.length - 1]))}` : ''}</span></h3>
    <div class="scrollx"><table>
      <thead><tr><th>Slot</th><th>Player</th><th class="num" title="Projected FP per game (${A.BASIS[state.settings.basis]}) — what projections use">Proj/G</th><th class="num" title="Actual season average (matches ESPN)">Avg</th><th class="num">L15</th><th class="num">Δ</th><th class="num" title="Games left in this matchup">GL</th>${dayHead}</tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="7" class="num">Healthy players with a game / starting slots →</td>${foot}</tr>
        <tr><td colspan="7" class="num">Projected points →</td>${sps.map(sp => `<td class="day"><span class="dpts">${dayIdx[sp] ? f0(dayIdx[sp].pts) : ''}</span></td>`).join('')}</tr></tfoot>
    </table></div>
    <p class="muted small">Games left: <span class="key st">outlined</span> = starts in your best lineup, <span class="key bn">faded</span> = sits (lineup full), <span class="key inj">red</span> = injured. Red counts = empty slots (stream someone); amber = more players than slots. “@” = road game. Dot = back-to-back.</p>
  </section>`;
}

// What if: your team with other players swapped in for players you pick: free agents, or
// players on other teams (their team loses them, which matters when you play them).
// Rest-of-season and this-week points, then every upcoming week's projected score, win
// chance, games started and empty slots before -> after, and a day grid (shared with the
// trade analyzer).
function vWhatIf() {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const w = state.whatif ||= { team: an.my.id, drop: [], add: [], q: '', src: 'fa' };
  if (w.team !== an.my.id) Object.assign(w, { team: an.my.id, drop: [], add: [], q: '' });
  w.src ||= 'fa';
  const teamOf = id => m.teams.find(t => t.id === id) || null;
  // Anyone not on your team: free agents and other teams' players.
  const look = id => { const x = state.index.get(id); return x && x.ownerId !== an.my.id ? { p: x.p, owner: x.ownerId != null ? teamOf(x.ownerId) : null } : null; };
  w.drop = w.drop.filter(id => an.my.roster.some(p => p.id === id));
  w.add = w.add.filter(id => look(id));
  const drops = an.my.roster.filter(p => w.drop.includes(p.id));
  const addsX = w.add.map(look);
  const adds = addsX.map(x => x.p);
  const order = s => (s === 13 ? 99 : s === 12 ? 50 : s ?? 40);
  const dropChips = an.my.roster.slice().sort((p, q) => order(p.slot) - order(q.slot) || val(q) - val(p))
    .map(p => `<button class="chip wchip ${w.drop.includes(p.id) ? 'on' : ''}" data-act="widrop" data-id="${p.id}" title="${w.drop.includes(p.id) ? 'Keep' : 'Drop'} ${esc(p.name)}">${esc(p.name)}${badge(p)} <span>${f1(val(p))}</span></button>`).join('');
  // Who to add: free agents (best rest-of-season adds for your roster first), other teams'
  // players (best Proj/G first), or everyone; a name search looks through the chosen group.
  const q = w.q.trim().toLowerCase();
  const gain = new Map(an.waivers.map(x => [x.p.id, x.rosFP]));
  const others = m.teams.filter(t => t.id !== an.my.id).flatMap(t => t.roster.map(p => ({ p, owner: t })));
  const fas = m.freeAgents.map(p => ({ p, owner: null }));
  const group = w.src === 'teams' ? others : w.src === 'all' ? [...fas, ...others] : fas;
  let list = q ? group.filter(x => x.p.name.toLowerCase().includes(q)).sort((x, y) => val(y.p) - val(x.p))
    : w.src === 'fa' ? an.waivers.slice().sort((x, y) => (y.rosFP ?? -1e9) - (x.rosFP ?? -1e9)).map(x => ({ p: x.p, owner: null }))
    : group.slice().sort((x, y) => val(y.p) - val(x.p));
  list = list.filter(x => !w.add.includes(x.p.id) && !(x.owner == null && isBanned(x.p.id))).slice(0, 8);
  const faRows = list.map(({ p, owner }) => `<div class="pick">${pCell(p, owner ? '' : p.status === 'WAIVERS' ? '<span class="badge b-wv">W</span>' : '')}<div class="meta">${f1(val(p))}<small> proj/G</small><br>${owner
      ? `<small class="muted">on <button class="tlink" data-view="${owner.id}">${esc(owner.name)}</button></small>`
      : gain.get(p.id) != null ? `<small class="${gain.get(p.id) > 0 ? 'up' : 'muted'}">${signed(gain.get(p.id))} rest of season over your weakest player</small>` : '<small class="muted">free agent</small>'}</div><button class="btn mini" data-act="wiadd" data-id="${p.id}">Add</button></div>`).join('')
    || `<p class="muted small">${q ? 'Nobody matches that name here.' : 'Nobody to show.'}</p>`;
  const addChips = addsX.map(({ p, owner }) => `<button class="chip wchip on add" data-act="wiunadd" data-id="${p.id}" title="Remove ${esc(p.name)}${owner ? ` (from ${esc(owner.name)})` : ''}">+ ${esc(p.name)} <span>${f1(val(p))}${owner ? ` · ${esc(owner.abbrev || owner.name)}` : ''}</span> ✕</button>`).join('');
  const srcChips = [['fa', 'Free agents'], ['teams', 'Other teams'], ['all', 'Everyone']]
    .map(([v, t]) => `<button class="chip ${w.src === v ? 'on' : ''}" data-act="wisrc" data-v="${v}">${t}</button>`).join('');
  let result = `<p class="muted small" style="margin:10px 0 0">Pick players to drop and players to add (free agents or anyone on another team) to see your team's projections and odds with that roster.</p>`;
  if (drops.length || adds.length) {
    const after = [...an.my.roster.filter(p => !w.drop.includes(p.id)), ...adds.map(p => ({ ...p, slot: 12 }))];
    const cap = A.rosterSpots(m), count = after.filter(p => p.slot !== 13).length;
    const S = A.exactScorer(m, b);
    const ros = S(after, an.my) - S(an.my.roster, an.my);
    const wk = A.projectDays(m, after, an.rem, b).total - an.base.total;
    const left = A.addsLeft(m, an.my);
    const faAdds = addsX.filter(x => !x.owner).length;
    // Players taken from other teams leave those rosters too (it shows when you play them).
    const otherRosters = {};
    for (const { p, owner } of addsX) if (owner) otherRosters[owner.id] = (otherRosters[owner.id] || owner.roster).filter(q => q.id !== p.id);
    const fromTeams = [...new Set(addsX.filter(x => x.owner).map(x => x.owner.name))];
    const notes = [
      count > cap ? `<p class="warnline">That's ${count - cap} more player${count - cap > 1 ? 's' : ''} than your ${cap} roster spots: drop ${count - cap} more.</p>` : '',
      m.acqLimit > 0 && faAdds > left ? `<p class="warnline">${faAdds} free-agent adds, but you have ${left} left this week: the rest would wait for next week.</p>` : '',
      fromTeams.length ? `<p class="muted small" style="margin:6px 0 0">Players from ${fromTeams.map(esc).join(' and ')} would take a trade; this shows only your side, and their team without them. For a full trade (what you'd give, and whether they'd say yes), use the Trade tab.</p>` : '',
    ].join('');
    result = `${notes}<p class="verdict ${ros > 0.5 ? 'up' : ros < -0.5 ? 'down' : ''}" style="margin-top:12px">${signed(ros)} projected points, ${horizon()} · this week ${signed(wk)}</p>
      ${vTradeLineup(after, new Set(adds.map(p => p.id)), drops, otherRosters)}`;
  }
  return `<section class="card" id="whatif"><h3>What if: swap in players <span class="r muted small">${drops.length || adds.length ? '<button class="link" data-act="wiclear">Clear</button>' : 'try a roster before you make the moves'}</span></h3>
    <div class="grid2 wigrid">
      <div><div class="rk-label">Drop <span class="muted">(click to toggle)</span></div><div class="chips">${dropChips}</div></div>
      <div><div class="rk-label">Add</div>${addChips ? `<div class="chips">${addChips}</div>` : ''}
        <div class="chips" style="margin:0 0 4px"><span class="muted small">From</span>${srcChips}</div>
        <input id="wiq" data-act="wisearch" placeholder="${w.src === 'fa' ? 'Search free agents…' : w.src === 'teams' ? 'Search players on other teams…' : 'Search any player…'}" value="${esc(w.q)}" autocomplete="off">
        <div class="wilist">${faRows}</div></div>
    </div>
    ${result}
  </section>`;
}

function vWaivers() {
  const { an, model: m } = state;
  const w = state.wv;
  const { sps } = weekWindow(m);
  const openOn = Object.fromEntries(an.base.days.map(d => [d.sp, d.open]));
  if (w.day != null && !sps.includes(w.day)) w.day = null;
  let list = an.waivers.filter(x => (w.showInjured || !A.isOut(x.p)) && (w.pos === 'ALL' || x.p.eligible.includes(w.pos) || x.p.pos === w.pos)
    && (w.day == null || A.gameOn(m, x.p, w.day)));
  const key = { score: x => x.score, avg: x => avgOf(x.p) ?? -1, v: x => x.v, week: x => x.weekGain, ros: x => x.rosFP ?? -1e9, next: x => x.nextG, gl: x => x.gl, po: x => x.poGames, trend: x => x.trend ?? -99, own: x => x.p.ownedChange ?? -99 }[w.sort];
  list = list.sort((a, b) => key(b) - key(a)).slice(0, 60);
  const th = (k, label, title = '') => `<th class="num sort ${w.sort === k ? 'on' : ''}" data-sort="${k}" title="${title}">${label}</th>`;
  const rows = list.map(x => {
    const up = an.drop && x.rosGain >= 1 ? '<span class="badge b-up">UPGRADE</span>' : '';
    const wv = x.p.status === 'WAIVERS' ? '<span class="badge b-wv">W</span>' : '';
    const oc = x.p.ownedChange;
    return `<tr><td>${pCell(x.p, up + wv)}</td>
      <td class="num"><b>${f1(x.score)}</b></td><td class="num">${f1(avgOf(x.p))}</td><td class="num">${f1(x.v)}</td>
      <td class="num">${x.gl}</td><td class="num ${x.weekGain > 0 ? 'up' : 'muted'}">${x.weekGain > 0 ? '+' : ''}${f0(x.weekGain)}</td>
      <td class="num ${x.rosFP > 0 ? 'up' : 'muted'}">${x.rosFP == null ? '–' : signed(x.rosFP)}</td><td class="num">${x.nextG}</td>
      ${trendCell(x.trend)}<td class="num">${x.poGames}</td>
      <td class="num">${x.p.owned != null ? x.p.owned.toFixed(0) + '%' : '–'} <span class="small ${oc > 0 ? 'up' : oc < 0 ? 'down' : 'muted'}">${oc ? (oc > 0 ? '+' : '') + oc.toFixed(1) : ''}</span></td>
      ${sps.map(sp => {
        const g = A.gameOn(m, x.p, sp);
        const past = sp < m.currentSP;
        const fills = g && !past && openOn[sp] > 0;
        const opp = g ? (m.proTeams[g.opp]?.abbrev || PRO_ABBR[g.opp] || '') : '';
        const tip = g ? `${g.home ? 'vs' : '@'} ${opp}${fills ? ' · fills one of your open slots' : ''}${A.isB2B(m, x.p, sp) ? ' · back-to-back' : ''}` : '';
        return `<td class="day ${past ? 'past' : ''} ${w.day === sp ? 'sel' : ''}">${g ? `<span class="gm ${g.home ? 'home' : ''} ${fills ? 'fill' : ''} ${A.isB2B(m, x.p, sp) ? 'b2b' : ''}" title="${esc(tip)}">${g.home ? '' : '@'}${esc(opp)}</span>` : ''}</td>`;
      }).join('')}
      <td class="xcell">${xBtn(x.p.id)}</td></tr>`;
  }).join('');
  return vPlanCard() + vWhatIf() + `<section class="card">
    <h3>Waiver wire <span class="r muted small">${an.drop ? `Drop candidate: <b>${esc(an.drop.name)}</b> (${f1(an.dropV)} proj/G, ${A.gamesIn(m, an.drop, an.rem)} GL)` : ''}</span></h3>
    <div class="chips">
      ${['ALL', 'PG', 'SG', 'SF', 'PF', 'C'].map(p => `<button class="chip ${w.pos === p ? 'on' : ''}" data-pos="${p}">${p}</button>`).join('')}
      ${w.day != null ? `<button class="chip on" data-day="${w.day}" title="Clear day filter">Plays ${A.fmtDow(A.spDate(m, w.day))} ✕</button>` : ''}
      <label><input type="checkbox" data-act="inj" ${w.showInjured ? 'checked' : ''}> Show injured</label>
    </div>
    <div class="scrollx"><table>
      <thead><tr><th>Player</th>
        ${th('score', 'Score', 'Proj/G adjusted for games left this week and injury')}
        ${th('avg', 'Avg', 'Actual season average (matches ESPN)')}
        ${th('v', 'Proj/G', 'Projected FP per game: ' + A.BASIS[state.settings.basis])}
        ${th('gl', 'GL', 'Games left this week')}
        ${th('week', 'Wk +FP', an.skip ? 'This week isn’t one of your focus matchups, so nothing counts' : 'Projected points gained this week if you swap in for your drop candidate (accounts for open lineup slots)')}
        ${th('ros', focusLeft() ? 'Focus +' : 'ROS +', 'Projected points gained over the ' + horizon() + ' (bye weeks don\'t count) if swapped in for your drop candidate')}
        ${th('next', 'Next G', 'Games next matchup')}
        ${th('trend', 'Δ L15', 'Last 15 days avg minus season avg')}
        ${th('po', 'PO G', playoffsOn() ? 'Games during fantasy playoffs that count for you (a likely first-round bye counts for little)' : 'Fantasy playoffs are switched off in Settings')}
        ${th('own', '% Own', 'Rostered % and change — sort to find trending adds')}
        ${sps.map(sp => {
          const d = A.spDate(m, sp);
          const cls = sp === m.currentSP ? 'today' : sp < m.currentSP ? 'past' : '';
          const open = sp >= m.currentSP ? openOn[sp] || 0 : 0;
          return `<th class="day sort ${cls} ${w.day === sp ? 'on' : ''}" data-day="${sp}" title="Click to show only players with a game ${A.fmtDow(d)}${open ? ` · you have ${open} open slot${open > 1 ? 's' : ''}` : ''}">${A.fmtDow(d)}<br>${d.getDate()}${open ? `<span class="openmark">${open}</span>` : ''}</th>`;
        }).join('')}<th></th>
      </tr></thead><tbody>${rows || `<tr><td colspan="${12 + sps.length}" class="muted">No players match.</td></tr>`}</tbody>
    </table></div>
    <p class="muted small">Avg = real season average (same as ESPN). Proj/G = what projections use, blending the average with ESPN's projection early in the season. Wk +FP / ROS + = projected points gained this matchup / rest of season if they replace your drop candidate. UPGRADE = better Proj/G than your drop candidate. W = on waivers (claim, not instant add). ✕ = never suggest this player anywhere (waivers, trade fill-ins, trade ideas). Click a column to sort; click a day to see who plays then. Highlighted games land on days you have open lineup slots (number under the day). Dot = back-to-back.</p>
    ${vHidden()}
  </section>
  ${vTrends()}`;
}

// ---- Fun: awards, schedule luck (so far / full season), what-if schedules, trades, pickups
const getFun = () => memo('fun', () => A.funStats(state.model, state.settings.basis));
function vFun() {
  const { an, model: m } = state;
  const F = getFun();
  const me = an.my.id;
  const team = id => m.teams.find(t => t.id === id);
  const tb = t => `<button class="tlink" data-view="${t.id}">${esc(t.name)}</button>`;
  const pb = p => `<span class="pn" data-player="${p.id}" title="Notes, news & details">${esc(p.name)}</span>`;
  const names = ps => ps.map(x => esc(x.p.name)).join(' + ') || 'nothing';
  const day = t => A.fmtMD(new Date(t));
  const top = (arr, f) => arr.reduce((a, b) => (a == null || f(b) > f(a) ? b : a), null);
  const rec = r => `${r.w}-${r.l}${r.t ? '-' + r.t : ''}`;
  const lk = x => (Math.abs(x) < 0.05 ? '0.0' : signed(x, 1));
  const recR = r => `${Math.round(r.w)}-${Math.round(r.l)}${r.t ? '-' + r.t : ''}`;
  const rows = F.rows.filter(r => r.games);
  const g = F.games;
  const vs = x => `week ${x.period} vs ${esc(team(x.opp)?.name || '?')}`;

  // ---- Awards, grouped. Cards about the team you're viewing are outlined.
  const groups = [];
  let cur = null;
  const group = title => groups.push(cur = { title, cards: [] });
  const add = (label, t, who, stat, detail, bad = false) => cur.cards.push(`<div class="award ${bad ? 'bad' : ''} ${t?.id === me ? 'mine' : ''}">
      <small>${label}${t?.id === me ? '<i>you</i>' : ''}</small><span class="aw-stat">${stat}</span><span class="aw-who">${who}</span><span class="aw-detail">${detail}</span></div>`);
  if (rows.length) {
    group('Luck & schedule');
    const lucky = top(rows, r => r.luck), unlucky = top(rows, r => -r.luck);
    if (lucky.luck > 0.05) add('Luckiest', lucky.team, tb(lucky.team), `${signed(lucky.luck, 1)} wins`, `${rec(lucky)}, though their scores were only good for ${f1(lucky.expW)} wins`);
    if (unlucky.luck < -0.05) add('Unluckiest', unlucky.team, tb(unlucky.team), `${signed(unlucky.luck, 1)} wins`, `${rec(unlucky)}, though their scores were good for ${f1(unlucky.expW)} wins`, true);
    const tough = top(rows, r => r.pa / r.games), easy = top(rows, r => -r.pa / r.games);
    add('Toughest opponents', tough.team, tb(tough.team), f0(tough.pa / tough.games), 'average score put up against them each week, the most in the league', true);
    add('Easiest opponents', easy.team, tb(easy.team), f0(easy.pa / easy.games), 'average score put up against them each week, the fewest');

    group('Big weeks');
    const hi = top(g, x => x.s), lo = top(g, x => -x.s);
    add('Best week', team(hi.id), tb(team(hi.id)), f0(hi.s), `highest score of the season (${vs(hi)}, ${hi.res === 'W' ? 'won' : 'lost'})`);
    add('Worst week', team(lo.id), tb(team(lo.id)), f0(lo.s), `lowest score of the season (${vs(lo)}, ${lo.res === 'W' ? 'still won' : 'lost'})`, true);
    const losses = g.filter(x => x.res === 'L'), wins = g.filter(x => x.res === 'W');
    const blow = top(wins, x => x.margin), heart = top(losses, x => x.margin);
    const robbed = top(losses, x => x.s), stole = top(wins, x => -x.s);
    if (blow) add('Biggest blowout', team(blow.id), tb(team(blow.id)), `won by ${f0(blow.margin)}`, `${f0(blow.s)}–${f0(blow.os)}, ${vs(blow)}`);
    if (heart) add('Heartbreaker', team(heart.id), tb(team(heart.id)), `lost by ${f0(-heart.margin)}`, `closest loss: ${f0(heart.s)}–${f0(heart.os)}, ${vs(heart)}`, true);
    if (robbed) add('Robbed', team(robbed.id), tb(team(robbed.id)), `${f0(robbed.s)}, lost`, `best score in a loss: it beats ${robbed.beat} of the other ${robbed.field} teams that week (${vs(robbed)})`, true);
    if (stole) add('Stole one', team(stole.id), tb(team(stole.id)), `${f0(stole.s)}, won`, `worst score in a win: it loses to ${stole.field - stole.beat} of the other ${stole.field} teams that week (${vs(stole)})`);

    group('Streaks');
    const tops = top(rows, r => r.top), bottoms = top(rows, r => r.bottom);
    if (tops.top >= 2) add('Weekly top scorer', tops.team, tb(tops.team), `${tops.top}×`, `led the whole league in scoring ${tops.top} time${tops.top > 1 ? 's' : ''}`);
    if (bottoms.bottom >= 2) add('Weekly basement', bottoms.team, tb(bottoms.team), `${bottoms.bottom}×`, `lowest score in the league ${bottoms.bottom} time${bottoms.bottom > 1 ? 's' : ''}`, true);
    const hot = top(rows, r => r.winStreak), cold = top(rows, r => r.loseStreak);
    if (hot.winStreak >= 2) add('Hottest streak', hot.team, tb(hot.team), `${hot.winStreak} straight wins`, 'longest winning streak this season');
    if (cold.loseStreak >= 2) add('Coldest streak', cold.team, tb(cold.team), `${cold.loseStreak} straight losses`, 'longest losing streak this season', true);
  }
  group('Players & trades');
  if (F.mvp?.pts > 0) add('Fantasy MVP', F.mvp.team, pb(F.mvp.p), `${f0(F.mvp.pts)} pts`, `most fantasy points of any rostered player, for ${esc(F.mvp.team.name)}`);
  const hero = F.pickups[0];
  if (hero) add('Best pickup', hero.team, pb(hero.p), `≈${f0(hero.pts)} pts`, `scored since ${esc(hero.team.name)} picked them up on ${day(hero.at)}`);
  const fleece = F.trades.find(t => !t.partial && t.share >= 0.1);
  if (fleece) {
    const [w, l] = fleece.sides;
    add('Worst trade', l.team, tb(l.team), `${signed(l.net)} pts`, `gave ${names(w.got)} for ${names(l.got)} (${day(fleece.at)}, with ${esc(w.team.name)}), so far + rest of season`, true);
  }
  const ward = F.hurt[0];
  if (ward?.n) add('Infirmary', ward.team, tb(ward.team), `${ward.n} out`, `players out right now, worth ${f1(ward.fp)} FP/G`, true);
  const mv = m.teams.filter(t => t.moves?.adds != null);
  if (mv.length) {
    group('Managers');
    const addict = top(mv, t => t.moves.adds), chill = top(mv, t => -(t.moves.adds + (t.moves.lineup || 0)));
    add('Waiver wire addict', addict, tb(addict), `${addict.moves.adds} adds`, 'most pickups this season');
    add('Set it and forget it', chill, tb(chill), `${chill.moves.adds} adds`, `and only ${chill.moves.lineup ?? 0} lineup changes all season`);
    const dealer = top(mv, t => t.moves.trades || 0);
    if (dealer.moves.trades > 0) add('Trade machine', dealer, tb(dealer), `${dealer.moves.trades} trade${dealer.moves.trades > 1 ? 's' : ''}`, 'most trades this season');
  }
  const span = F.weeks.length ? `so far · week${F.weeks.length > 1 ? `s ${F.weeks[0]}–${F.weeks[F.weeks.length - 1]}` : ` ${F.weeks[0]}`}` : '';
  const awards = `<section class="card" id="fun-awards"><h3>Season awards <span class="r muted small">${span}</span></h3>
    ${rows.length ? `<p class="muted small fun-lead">The best and worst of the season so far, from finished weeks. Anything about ${esc(an.my.name)} is outlined.</p>` : '<p class="muted">Most awards start once week 1 is final.</p>'}
    ${groups.filter(x => x.cards.length).map(x => `<div class="awgroup"><div class="rk-label">${x.title}</div><div class="awards">${x.cards.join('')}</div></div>`).join('')}</section>`;

  // ---- Schedule luck: full season (default) or so far
  const mode = state.funMode || 'season';
  const L = F.luck[mode];
  const full = mode === 'season';
  const modeChips = `<div class="chips">${[['season', 'Full season'], ['sofar', 'So far']].map(([k, t]) => `<button class="chip ${mode === k ? 'on' : ''}" data-act="funmode" data-v="${k}">${t}</button>`).join('')}
    <span class="muted small">${full ? `${L.weeks - L.projected} finished + ${L.projected} projected weeks` : `${L.weeks} finished week${L.weeks === 1 ? '' : 's'}`}</span></div>`;
  const recShown = r => (full ? recR(r) : rec(r));
  const mine = L.rows.find(r => r.team.id === me);
  const schedOf = x => (x ? `${esc(team(x.b).name)}'s (${Math.round(x.w)}-${Math.round(x.l)})` : '–');
  const summary = mine ? `<p class="callout"><b>${esc(mine.team.name)}</b> ${full ? 'is on track for' : 'is'} <b>${recShown(mine)}</b>, but ${full ? 'its scores are good for' : 'its scores were good for'} <b>${f1(mine.expW)}</b> wins:
      ${Math.abs(mine.luck) < 0.3 ? 'about what it deserves.' : `<b class="${mine.luck > 0 ? 'up' : 'down'}">${signed(mine.luck, 1)} wins</b> of ${mine.luck > 0 ? 'good' : 'bad'} schedule luck.`}
      Best schedule to have: ${schedOf(mine.bestSched)}. Worst: ${schedOf(mine.worstSched)}.</p>` : '';
  const luckRows = L.rows.slice().sort((a, b) => a.luck - b.luck).map(r => `<tr class="${r.team.id === me ? 'me' : ''}">
      <td>${tb(r.team)}</td><td class="num"><b>${recShown(r)}</b></td><td class="num">${f1(r.expW)}</td>
      <td class="num ${r.luck >= 0.5 ? 'up' : r.luck <= -0.5 ? 'down' : 'muted'}"><b>${lk(r.luck)}</b></td>
      <td class="num">${f0(r.pf / r.games)}</td><td class="num">${f0(r.pa / r.games)}</td>
      <td class="small">${r.bestSched ? `${esc(team(r.bestSched.b).name)} <span class="muted">${Math.round(r.bestSched.w)}-${Math.round(r.bestSched.l)}</span>` : '–'}</td>
      <td class="small">${r.worstSched ? `${esc(team(r.worstSched.b).name)} <span class="muted">${Math.round(r.worstSched.w)}-${Math.round(r.worstSched.l)}</span>` : '–'}</td></tr>`).join('');
  const luck = L.rows.length ? `<section class="card" id="fun-luck"><h3>Schedule luck <span class="r muted small">unluckiest first</span></h3>
    ${modeChips}${summary}
    <div class="scrollx"><table><thead><tr><th>Team</th>
      <th class="num">${full ? 'Final record' : 'Record'}</th>
      <th class="num" title="Wins your scores earned against the whole league">Deserved wins</th>
      <th class="num" title="Record wins minus deserved wins">Luck</th>
      <th class="num">Avg score</th><th class="num" title="What opponents scored against you, per week">Opp. avg</th>
      <th>Best schedule to have</th><th>Worst schedule to have</th></tr></thead>
      <tbody>${luckRows}</tbody></table></div>
    <ul class="howto">
      <li><b>Deserved wins:</b> each week, your score against every other team's. Beating 6 of 9 makes that week worth 0.67 wins. Add up every week.</li>
      <li><b>Luck</b> = ${full ? 'final record' : 'record'} − deserved wins. Negative means opponents happened to score big against you.</li>
      ${full ? '<li><b>Full season:</b> finished weeks use real scores. This week is the live score plus a projection, and later weeks are projected from current rosters and the NBA schedule, so a projected win counts as its win chance (70% = 0.7 wins).</li>' : '<li><b>So far:</b> finished weeks only, real scores.</li>'}
    </ul></section>` : '';

  // ---- What-if schedules
  const order = L.rows.slice().sort((a, b) => b.w - a.w || b.pf - a.pf).map(r => r.team);
  const ab = t => esc(t.abbrev || t.name.split(' ').map(w => w[0]).join(''));
  const swapRows = order.map(a => `<tr class="${a.id === me ? 'me' : ''}"><td>${tb(a)}</td>${order.map(b => {
    const x = L.swap[a.id][b.id], real = L.swap[a.id][a.id];
    const d = Math.round(x.w) - Math.round(real.w);
    return `<td class="num ${a.id === b.id ? 'self' : ''}" title="${esc(a.name)} with ${esc(b.name)}'s schedule: ${Math.round(x.w)}-${Math.round(x.l)}"><span class="heat h${Math.max(0, Math.min(5, d + 3))}">${Math.round(x.w)}-${Math.round(x.l)}</span></td>`;
  }).join('')}</tr>`).join('');
  const swap = L.rows.length ? `<section class="card" id="fun-swap"><h3>What if you had their schedule? <span class="r muted small">${full ? 'full season' : 'so far'}</span></h3>
    ${modeChips}
    <p class="muted small fun-lead">Each row is a team. Each column swaps in another team's opponents (if that team played you, you play them instead). The outlined cell is the real schedule. <span class="h4">Green</span> = a better record with that schedule, <span class="h1">red</span> = worse.</p>
    <div class="scrollx"><table class="schedswap"><thead><tr><th>Team</th>${order.map(b => `<th class="num" title="${esc(b.name)}'s schedule">${ab(b)}</th>`).join('')}</tr></thead>
      <tbody>${swapRows}</tbody></table></div>
    <p class="muted small">Columns: ${order.map(b => `${ab(b)} = ${esc(b.name)}`).join(' · ')}</p></section>` : '';

  // ---- Trades
  const tradeCard = t => {
    const [a, b] = t.sides;
    const verdict = t.partial ? `<span class="muted small">${t.lost ? "couldn't load everyone in this trade from ESPN" : t.sides.length > 2 ? 'several trades went through at once, so who gave what is unclear' : "ESPN didn't say who went the other way"}</span>`
      : t.share < 0.05 ? '<b class="muted">Even so far</b>'
      : a.net > 0 && b.net > 0 ? `<b class="up">Win-win, ${esc(a.team.name)} a bit more</b>`
      : a.net < 0 && b.net < 0 ? `<b class="down">Lose-lose, ${esc(b.team.name)} hurt more</b>`
      : `<b class="${t.share >= 0.25 ? 'down' : 'up'}">${t.share >= 0.25 ? 'Fleeced: ' : ''}${esc(a.team.name)} won it</b>`;
    const line = (k, v, strong) => `<div class="tr-line ${strong ? 'tot' : ''}"><span>${k}</span><b class="${v >= 0 ? 'up' : 'down'}">${signed(v)}</b></div>`;
    return `<div class="trade"><div class="tr-top"><span class="muted small">${day(t.at)}</span>${verdict}</div>
      ${t.partial ? '' : `<p class="small tr-say">${esc(a.team.name)} got ${names(a.got)} · ${esc(b.team.name)} got ${names(b.got)}${t.guess ? '. <i>ESPN’s trade history wasn’t available, so players who’ve since left those teams may be missing.</i>' : ''}</p>`}
      <div class="tr-sides">${t.sides.map((s, i) => `<div class="tr-side ${!t.partial && i === 0 && t.share >= 0.05 && s.net > 0 ? 'win' : ''}">
        <div>${tb(s.team)} <span class="muted small">got</span></div>
        ${s.got.map(x => `<div class="tr-p">${pb(x.p)}<span class="muted small">≈${f0(x.since)} pts since · ${f1(x.v)} proj/G${x.left ? `<br><i>${x.now ? `now on ${esc(x.now.name)}` : 'now a free agent'}</i>` : ''}</span></div>`).join('')}
        ${t.partial ? '' : `<div class="tr-lines">${line('So far', s.sofar)}${line('Rest of season', s.ros)}${line('Total', s.net, true)}</div>`}</div>`).join('')}</div></div>`;
  };
  const trades = `<section class="card" id="fun-trades"><h3>Trade report card <span class="r muted small">most lopsided first</span></h3>
    <p class="muted small fun-lead">For each side, points gained (or lost) compared with not making the trade.</p>
    ${F.trades.length ? F.trades.map(tradeCard).join('') : '<p class="muted">No trades this season.</p>'}
    <ul class="howto">
      <li><b>Everyone in the trade counts</b>, even players who've since been dropped or traded again: it's judged on the deal as it was made.</li>
      <li><b>So far:</b> points the players you got have scored since the trade, minus what the players you gave have scored (estimated from games played and their averages). An extra player in an uneven deal counts only for points above a top free agent's.</li>
      <li><b>Rest of season:</b> your projected points the ${horizon()} with the trade vs without it, using your real lineup. In an uneven deal, the team left a player short gets the best free agent.</li>
    </ul></section>`;

  // ---- Pickups and moves
  const picks = F.pickups.slice(0, 8).map((x, i) => `<div class="pick"><span class="rk">${i + 1}</span>${pCell(x.p)}
      <div class="meta">${f1(x.avg)} FP/G<br><small>${esc(x.team.name)} · added ${day(x.at)}</small></div><div class="gain">${f0(x.pts)}</div></div>`).join('');
  const heroes = `<section class="card" id="fun-pickups"><h3>Best pickups <span class="r muted small">points scored since being added (est.)</span></h3>
    <p class="muted small fun-lead">Players picked up off waivers or free agency who are still on that team.</p>
    ${picks || '<p class="muted">No pickups with games played yet.</p>'}</section>`;
  const files = mv.length ? `<section class="card" id="fun-moves"><h3>Season moves <span class="r muted small">by manager</span></h3>
    <div class="scrollx"><table><thead><tr><th>Team</th><th class="num">Adds</th><th class="num">Drops</th><th class="num">Trades</th><th class="num">IR moves</th><th class="num" title="Moves into the starting lineup">Lineup changes</th></tr></thead><tbody>
    ${mv.slice().sort((a, b) => b.moves.adds - a.moves.adds).map(t => `<tr class="${t.id === me ? 'me' : ''}"><td>${tb(t)}</td><td class="num"><b>${t.moves.adds}</b></td><td class="num">${t.moves.drops ?? '–'}</td><td class="num">${t.moves.trades ?? '–'}</td><td class="num">${t.moves.ir ?? '–'}</td><td class="num">${t.moves.lineup ?? '–'}</td></tr>`).join('')}
    </tbody></table></div></section>` : '';

  const nav = `<div class="chips funnav">${[['fun-awards', 'Awards'], ['fun-luck', 'Schedule luck'], ['fun-swap', 'What-if schedules'], ['fun-trades', 'Trades'], ['fun-pickups', 'Best pickups'], ...(mv.length ? [['fun-moves', 'Moves']] : [])]
    .map(([id, t]) => `<button class="chip" data-act="funjump" data-v="${id}">${t}</button>`).join('')}</div>`;
  return `${nav}${awards}${luck}${swap}<div class="grid2">${trades}<div>${heroes}${files}</div></div>`;
}

// ---- Player power rankings
const getRanks = () => memo('ranks', () => A.playerRankings(state.model, state.settings.basis));
function vPlayers() {
  const { an } = state;
  const f = state.pr ||= { mode: 'season', pos: 'ALL', who: 'all', q: '', limit: 50, inj: true };
  const inj = f.inj !== false;
  const RK = inj ? 'rank' : 'rawRank', PK = inj ? 'pos' : 'rawPos';
  const hz = A.RANK_HORIZON[f.mode];
  const all = getRanks();
  const recency = ['l30', 'l15', 'l7'].includes(f.mode);
  const q = f.q.trim().toLowerCase();
  let list = all.filter(r => r[RK][f.mode] != null
    && (f.pos === 'ALL' || (r.p.eligible || []).includes(f.pos) || r.p.pos === f.pos)
    && (f.who === 'all' || (f.who === 'fa' ? !r.owner : f.who === 'mine' ? r.owner?.id === an.my.id : !!r.owner))
    && (!q || r.p.name.toLowerCase().includes(q)))
    .sort((a, b) => a[RK][f.mode] - b[RK][f.mode]);
  const total = list.length;
  list = list.slice(0, f.limit);
  // Movement is form only (injury-blind ranks, so it isn't just the injury again):
  // recent rank vs season rank; season rank vs preseason rank.
  const move = r => (recency ? (r.rawRank.season != null ? r.rawRank.season - r.rawRank[f.mode] : null)
    : f.mode === 'season' && r.pre ? r.pre - r.rawRank.season : null);
  const mv = n => (n == null ? '<td class="num muted">–</td>' : `<td class="num ${n >= 10 ? 'up' : n <= -10 ? 'down' : 'muted'}">${n > 0 ? '▲' + n : n < 0 ? '▼' + -n : '–'}</td>`);
  const hzText = (h = hz || 'ros') => (h === 'near' ? 'in the next 2 weeks' : 'for the rest of the season');
  // Health: share of this window's horizon they're expected to play, and why.
  const health = r => {
    const p = r.p;
    if (!A.isOut(p) && !A.isDTD(p)) return '<td class="num muted">–</td>';
    const h = r.health[hz || 'ros'];
    const pct = Math.round(h.share * 100);
    const why = p.outForSeason ? 'season' : A.isDTD(p) ? 'day-to-day' : r.health.guess ? 'no date'
      : p.returnDate ? 'back ' + A.fmtMD(new Date(p.returnDate + 'T12:00:00')) : '';
    const tip = `${A.returnLabel(p) || 'Day-to-day'}. Expected to play ${h.n ? `${Number.isInteger(h.s) ? h.s : '~' + Math.round(h.s)} of ${h.n} games` : 'no scheduled games'} ${hzText()}${r.health.guess ? ' (no return date, so assumed out 2 weeks)' : ''}.`;
    return `<td class="num ${pct < 70 ? 'down' : ''}" title="${esc(tip)}"><b>${pct}%</b><br><span class="small muted">${esc(why)}</span></td>`;
  };
  const cell = (r, k) => {
    const v = r.vals[k];
    if (v == null) return `<td class="num ${k === f.mode ? 'sel' : ''}">–</td>`;
    const adj = inj && k === f.mode && hz && r.score[k] < v - 0.05;
    return `<td class="num ${k === f.mode ? 'sel' : ''}">${k === 'total' ? f0(v) : f1(v)}${adj ? `<br><span class="small muted" title="FP/G × share of games expected to play: what the rank uses">adj ${f1(r.score[k])}</span>` : ''}</td>`;
  };
  const rows = list.map(r => `<tr class="${r.owner?.id === an.my.id ? 'me' : ''}">
      <td class="num rk"><b>${r[RK][f.mode]}</b>${f.pos !== 'ALL' ? `<br><span class="small muted">${esc(r[PK][f.mode] || '')}</span>` : ''}</td>
      ${mv(move(r))}
      <td>${pCell(r.p)}</td>
      ${health(r)}
      <td>${r.owner ? `<button class="tlink small" data-view="${r.owner.id}">${esc(r.owner.name)}</button>` : `<span class="badge b-wv">${r.p.status === 'WAIVERS' ? 'W' : 'FA'}</span>`}</td>
      <td class="num muted">${r.gp[f.mode] ?? '–'}</td>
      ${cell(r, 'season')}${cell(r, 'l30')}${cell(r, 'l15')}${cell(r, 'l7')}${cell(r, 'ros')}
      <td class="num muted">${r.p.owned != null ? Math.round(r.p.owned) + '%' : '–'}</td></tr>`).join('');
  const chip = (act, v, text, on) => `<button class="chip ${on ? 'on' : ''}" data-act="${act}" data-v="${v}">${text}</button>`;
  const moveHead = recency ? 'vs season' : f.mode === 'season' ? 'vs preseason' : '';
  return `<section class="card"><h3>Player rankings <span class="r muted small">${total} players · ${esc(A.RANK_MODES[f.mode])} · injuries ${inj && hz ? 'counted' : 'ignored'} · your league's scoring</span></h3>
    <div class="chips">${Object.entries(A.RANK_MODES).map(([k, t]) => chip('prmode', k, t, f.mode === k)).join('')}
      <span class="chipsep"></span><button class="chip ${inj ? 'on' : ''}" data-act="prinj" title="Rank by FP/G × share of upcoming games each player is expected to play (ESPN return dates)">Count injuries</button></div>
    <div class="chips">${['ALL', 'PG', 'SG', 'SF', 'PF', 'C'].map(p => chip('prpos', p, p, f.pos === p)).join('')}
      <span class="chipsep"></span>${[['all', 'Everyone'], ['fa', 'Free agents'], ['rostered', 'Rostered'], ['mine', 'My team']].map(([k, t]) => chip('prwho', k, t, f.who === k)).join('')}
      <input id="prq" class="prsearch" data-act="prq" placeholder="Search players…" value="${esc(f.q)}" autocomplete="off" spellcheck="false"></div>
    <div class="scrollx"><table class="ranks"><thead><tr>
      <th class="num">#</th><th class="num" title="${recency ? 'Form: per-game rank in this window vs season (▲ = rising), injuries aside' : f.mode === 'season' ? 'Season per-game rank vs preseason rank (ESPN rank / draft position), injuries aside' : ''}">${moveHead || ''}</th>
      <th>Player</th><th class="num" title="Share of games expected to play ${hzText()} (ESPN return dates)">Health</th><th>Owner</th><th class="num" title="Games played in this window">GP</th>
      <th class="num">Season</th><th class="num">L30</th><th class="num">L15</th><th class="num">L7</th><th class="num" title="Rest-of-season projection per game when playing (${esc(A.BASIS[state.settings.basis])}, with teammate usage)">ROS</th><th class="num" title="Rostered across ESPN leagues">Rost.</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="12" class="muted">Nobody matches.</td></tr>'}</tbody></table></div>
    ${total > list.length ? `<button class="btn morebtn" data-act="prmore">Show ${Math.min(50, total - list.length)} more <small>(${total - list.length} left)</small></button>` : ''}
    <p class="muted small">Ranked by fantasy points per game in each window (Total points: season total). ${inj
      ? 'Injuries counted: each rank uses FP/G × the share of games the player is expected to play, over the next 2 weeks for Last 30/15/7 and the rest of the season for Overall and Rest of season. ESPN return dates decide when they’re back; day-to-day counts 80% this matchup; out with no return date is assumed out 2 weeks; out for season ranks last. Averages shown are real; “adj” is what the rank uses. Total points is history, so it isn’t adjusted.'
      : 'Injuries ignored: ranks are per game when playing.'} Recency windows need a few games (Last 7: 1+, Last 15: 2+, Last 30/Overall: 3+). Your players are highlighted.</p></section>`;
}

// ---- Risers & fallers: in-season rank vs preseason rank
function vTrends() {
  const m = state.model;
  const t = state.trend ||= { mode: 'up', under50: true };
  const all = memo('trends', () => A.trends(m, state.settings.basis));
  if (!all.length) return '';
  let list = all.filter(r => (t.mode === 'up' ? r.move > 0 : r.move < 0) && !isBanned(r.p.id));
  if (t.under50) list = list.filter(r => (r.p.owned ?? 0) < 50);
  list = list.sort((a, b) => (t.mode === 'up' ? b.move - a.move : a.move - b.move)).slice(0, 12);
  const rows = list.map(r => `<tr><td>${pCell(r.p)}</td>
      <td>${r.owner ? `<button class="tlink small" data-view="${r.owner.id}">${esc(r.owner.name)}</button>` : '<span class="badge b-wv">FA</span>'}</td>
      <td class="num"><span class="muted small">was ${r.pre}</span> → <b>${r.now}</b></td>
      <td class="num ${r.move > 0 ? 'up' : 'down'}">${r.move > 0 ? '▲' : '▼'}${Math.abs(r.move)}</td>
      <td class="num">${f1(r.avg)}</td>
      <td class="num ${r.vsProj > 0 ? 'up' : r.vsProj < 0 ? 'down' : 'muted'}">${r.vsProj == null ? '–' : signed(r.vsProj, 1)}</td>
      <td class="num">${r.p.owned != null ? Math.round(r.p.owned) + '%' : '–'}</td></tr>`).join('');
  return `<section class="card"><h3>Risers &amp; fallers <span class="r muted small">this season's rank vs preseason rank</span></h3>
    <div class="chips"><button class="chip ${t.mode === 'up' ? 'on' : ''}" data-act="trend" data-v="up">Risers</button><button class="chip ${t.mode === 'down' ? 'on' : ''}" data-act="trend" data-v="down">Fallers</button>
      <label><input type="checkbox" data-act="under50" ${t.under50 ? 'checked' : ''}> Under 50% rostered</label></div>
    <div class="scrollx"><table><thead><tr><th>Player</th><th>Owner</th><th class="num">Rank</th><th class="num">Move</th><th class="num">Avg</th><th class="num" title="Season average minus ESPN projection">vs proj</th><th class="num" title="Rostered across ESPN leagues">Rost.</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="muted">Nobody matches.</td></tr>'}</tbody></table></div>
    <p class="muted small">Rank = by fantasy points per game this season (5+ games) with your league's scoring; preseason = ESPN rank / draft position. Risers under 50% rostered are breakouts you can often still grab.</p></section>`;
}

function vHidden() {
  const list = [...bannedSet()].map(id => state.index.get(id)).filter(Boolean).map(x => x.p);
  if (!list.length) return '';
  return `<details class="hidden-list" ${state.showHidden ? 'open' : ''}><summary data-act="toggle-hidden">Never suggested (${list.length})</summary>
    <p class="muted small" style="margin:8px 0 0">Not offered as a pickup, a trade fill-in, or in trade ideas and the finder. Click to allow again.</p>
    <div class="chips">${list.map(p => `<button class="chip unhide" data-act="unban" data-id="${p.id}" title="Allow again">${esc(p.name)} <span>↺</span></button>`).join('')}
    <button class="link" data-act="unban-all">Allow all</button></div></details>`;
}

function vLineupCard() {
  const { an, model: m } = state;
  const lc = an.lineup;
  const today = A.fmtDow(A.spDate(m, m.currentSP)) + ' ' + A.fmtMD(A.spDate(m, m.currentSP));
  // After a week rollover the first day of the next matchup may still be tomorrow.
  const dw = m.rolledFrom && A.spDate(m, m.currentSP).toDateString() !== new Date().toDateString() ? 'tomorrow' : 'today';
  const Dw = dw === 'today' ? 'Today' : 'Tomorrow';
  if (an.off) return `<section class="card lineup ok"><h3>${Dw}'s lineup <span class="r muted small">${today}</span></h3>
      <p class="okline">${esc(an.off.title)}: ${esc(an.off.detail)}</p></section>`;
  if (!lc) return '';
  const asOf = m.fetchedAt ? `ESPN lineup as of ${new Date(m.fetchedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : 'ESPN lineup';
  if (lc.gain < 1 || !lc.start.length) {
    return `<section class="card lineup ok"><h3>${Dw}'s lineup <span class="r muted small">${today} · ${asOf}</span></h3>
      <p class="okline">✓ Optimal: your starters are the best lineup for ${dw}'s games (≈${f0(lc.best)} pts).</p></section>`;
  }
  const li = (ps, cls, note) => ps.map(p => `<li class="${cls}">${pCell(p)}<span class="num muted small">${note(p)}</span></li>`).join('');
  const startNote = p => `${f1(A.dayValue(m, p, m.currentSP, state.settings.basis))} proj ${dw}`;
  return `<section class="card lineup"><h3>${Dw}'s lineup <span class="r muted small">${today} · ESPN lineup vs best possible</span></h3>
    <div class="swap">
      <div><div class="rk-label">Start</div><ul class="plist">${li(lc.start, 'in', startNote)}</ul></div>
      <div class="gainbox"><b>+${f0(lc.gain)}</b><span>pts ${dw}</span></div>
      <div><div class="rk-label">Bench</div><ul class="plist">${li(lc.sit, 'out', p => lc.why(p)) || `<li class="muted small">Nobody: ${lc.intoOpen === 1 ? 'there\'s an open slot' : 'there are open slots'} for them.</li>`}</ul></div>
    </div>
    <p class="muted small">Based on your ${asOf}, ${dw}'s NBA games and position rules. Changed your lineup on ESPN? Hit ↻ to refresh.</p></section>`;
}

// Best pickups this week: the day-by-day adds and drops (analysis.weekPickups).
function vPlanCard() {
  const { an, model: m } = state;
  const plan = an.plan;
  const left = A.addsLeft(m, an.my);
  const dow = sp => A.fmtDow(A.spDate(m, sp));
  const head = `<h3>Best pickups this week <span class="r muted small">${m.acqLimit > 0 ? `${left} of ${m.acqLimit} adds left this matchup` : 'no add limit: up to 7 moves'}</span></h3>`;
  const why = an.off || an.skip;
  if (why || !plan) return `<section class="card" id="pickups">${head}<p class="muted">${why ? `${esc(why.title)}: this week counts for nothing, so no pickups needed.` : 'No games left this matchup.'}</p></section>`;
  const blocked = plan.blocked ? `<p class="warnline">${esc(plan.blocked.name)} is healthy on IR: ESPN won't let you add anyone until they're activated or dropped.</p>` : '';
  if (m.acqLimit > 0 && left <= 0) return `<section class="card" id="pickups">${head}${blocked}<p class="muted">No adds left this matchup. They reset with the next one, so set your best lineup each day.</p></section>`;
  if (!plan.steps.length) return `<section class="card" id="pickups">${head}${blocked}<p class="muted">No pickup adds points this week: your roster already fills your lineup as well as any free agent would.</p></section>`;
  const used = plan.steps.length;
  const ir = plan.ir.length && plan.steps.some(x => x.kind === 'open')
    ? `<p class="small" style="margin:0 0 8px">First, move ${plan.ir.map(p => `<b>${esc(p.name)}</b>`).join(' and ')} to IR: they're out all week, and it frees a roster spot without using an add.</p>` : '';
  const dropCell = x => x.kind === 'open' ? '<span class="tag-drop">DROP</span><span class="muted small">nobody: open roster spot</span>'
    : `<span class="tag-drop">DROP</span>${pCell(x.drop)}${x.kind === 'swap' ? `<small class="muted nowrap">added ${dow(x.drop.addedOn)}</small>` : ''}`;
  const rows = plan.steps.map(x => `<li><span class="rk day">${dow(x.day)}</span>
      <div class="mv"><span class="tag-add">ADD</span>${pCell(x.add, x.add.status === 'WAIVERS' ? '<span class="badge b-wv">W</span>' : '')}</div>
      <div class="mv">${dropCell(x)}</div>
      <div class="meta">${x.games}<small> game${x.games === 1 ? '' : 's'}</small>${x.cost > 0.5 ? `<br><small class="down" title="What ${esc(x.drop.name)} would still add after this week, over the best free agent you could pick up instead">−${f0(x.cost)} later</small>` : ''}</div>
      <div class="gain">+${f0(x.pts)}</div></li>`).join('');
  const wp = plan.wp ? ` · win chance <b>${Math.round(plan.wp.before * 100)}%</b> → <b class="up">${Math.round(plan.wp.after * 100)}%</b>` : '';
  const costs = plan.steps.filter(x => x.cost > 0.5);
  return `<section class="card" id="pickups">${head}${blocked}${ir}
    <ol class="plan">${rows}</ol>
    <p class="verdict up" style="margin-top:10px">+${f0(plan.after - plan.before)} projected points this week (${f0(plan.before)} → ${f0(plan.after)})${wp}</p>
    <p class="muted small">Uses ${used} of ${m.acqLimit > 0 ? `your ${left}` : 'your'} add${used === 1 ? '' : 's'}. Make each move on its day, before that day's games: the player you drop stops scoring then.
      A pickup's spot is streamed again once their games are done.${costs.length ? ` Dropping ${costs.map(x => esc(x.drop.name)).join(' and ')} for good costs about ${f0(costs.reduce((a, x) => a + x.cost, 0))} points after this week, already weighed in.` : ''}
      W = on waivers: a claim, counted from ${dow(m.currentSP + 2)}.</p></section>`;
}

function vPlayoffs() {
  const { an, model: m } = state;
  const po = A.playoffPeriods(m);
  if (!po.length) return `<div class="card empty"><h2>No playoff schedule yet</h2><p>ESPN hasn't published playoff matchup periods for this league.</p></div>`;
  const label = (id, i) => `<th class="num" title="${A.periodRange(m, id)}">Rd ${i + 1}<br><span class="small">${A.periodRange(m, id)}</span></th>`;
  const head = po.map(label).join('');
  const all = po.flatMap(id => m.periods[id]);

  // How much each round counts for you: 0 for a bye (or when playoffs are switched off),
  // your chance of not getting a first-round bye before the bracket is set.
  const wts = po.map(id => A.periodWeight(m, an.my.id, id, state.settings.basis));
  const realW = po.map(id => A.periodWeight(m, an.my.id, id, state.settings.basis, false));
  const wNote = i => {
    if (!playoffsOn() || wts[i] > 0.95) return '';
    const nf = wts[i] === 0 && realW[i] > 0;
    const tip = nf ? 'Not one of your focus matchups, so it doesn’t count' : wts[i] === 0 ? 'No matchup for you this round, so it doesn’t count' : `About ${Math.round((1 - wts[i]) * 100)}% chance of a first-round bye: counts ${Math.round(wts[i] * 100)}%`;
    return `<br><span class="small down" title="${tip}">${nf ? 'not a focus week' : wts[i] === 0 ? 'bye · doesn’t count' : `counts ${Math.round(wts[i] * 100)}%`}</span>`;
  };
  const mine = an.my.roster.map(p => {
    const per = po.map(id => A.gamesIn(m, p, m.periods[id]));
    return { p, per, tot: A.gamesIn(m, p, all), cnt: per.reduce((a, n, i) => a + n * wts[i], 0) };
  }).sort((a, b) => val(b.p) * b.cnt - val(a.p) * a.cnt);
  const avgPer = Math.max(1, Math.round(all.length / po.length / 2));
  const hc = n => Math.max(0, Math.min(5, n - avgPer + 3));
  const heatN = n => `<td class="num"><span class="heat h${hc(n)}">${n}</span></td>`;
  const myRows = mine.map(r => `<tr class="${r.p.slot === 13 ? 'ir' : ''}"><td>${pCell(r.p)}</td>${r.per.map(heatN).join('')}<td class="num"><b>${r.tot}</b></td><td class="num">${f0(val(r.p) * r.cnt)}</td></tr>`).join('');
  const myHead = po.map((id, i) => `<th class="num" title="${A.periodRange(m, id)}">Rd ${i + 1}<br><span class="small">${A.periodRange(m, id)}</span>${wNote(i)}</th>`).join('');
  const off = !playoffsOn() ? `<section class="card"><p class="warnline" style="margin:0"><b>Playoffs not counted:</b> switched off in Settings, so trades, waivers and rankings ignore these weeks. This tab still shows the schedule.</p></section>` : '';

  const myByTeam = {};
  for (const p of an.my.roster) (myByTeam[p.proTeamId] ||= []).push(p.name.split(' ').slice(-1)[0]);
  const nba = Object.entries(m.proTeams).map(([id, t]) => ({ id: +id, t, per: po.map(pid => m.periods[pid].filter(sp => t.games[sp]).length) }))
    .map(r => ({ ...r, tot: r.per.reduce((a, b) => a + b, 0) })).sort((a, b) => b.tot - a.tot);
  const nbaRows = nba.map(r => `<tr><td><b>${esc(r.t.abbrev)}</b> <span class="muted small">${esc(r.t.name)}</span></td>${r.per.map(heatN).join('')}<td class="num"><b>${r.tot}</b></td><td class="muted small">${esc((myByTeam[r.id] || []).join(', '))}</td></tr>`).join('');

  const stash = an.waivers.filter(w => !A.isOut(w.p)).map(w => ({ ...w, poPts: w.v * w.poGames })).sort((a, b) => b.poPts - a.poPts).slice(0, 8);

  return `${vBracket()}${off}<section class="card"><h3>${esc(an.my.name)} in the fantasy playoffs <span class="r muted small">Highlighted = more games than usual</span></h3>
      <div class="scrollx"><table><thead><tr><th>Player</th>${myHead}<th class="num">Total</th><th class="num" title="Proj/G × playoff games that count for you (bye rounds don't)">Proj FP</th></tr></thead><tbody>${myRows}</tbody></table></div></section>
    <div class="grid2">
      <section class="card"><h3>NBA games by playoff round</h3>
        <div class="scrollx"><table><thead><tr><th>Team</th>${head}<th class="num">Tot</th><th>Roster</th></tr></thead><tbody>${nbaRows}</tbody></table></div></section>
      <section class="card"><h3>Playoff stash targets <span class="r muted small">Proj/G × playoff games</span></h3>
        ${focusLeft() && !focusLeft().some(id => id > m.regularPeriods) ? '<p class="muted">None of your focus matchups are in the playoffs, so playoff stashes count for nothing right now.</p>' : `${stash.map(w => `<div class="pick">${pCell(w.p)}<div class="num small muted">${f1(w.v)} proj/G<br>${w.poGames} PO games</div><div class="gain">${f0(w.poPts)}</div>${xBtn(w.p.id)}</div>`).join('')}
        <p class="muted small">Grab these a couple of weeks before the trade deadline / playoffs while they're cheap.</p>`}</section>
    </div>`;
}

// Road to the title: the projected bracket and every team's chance to win it all.
function vBracket() {
  const { an, model: m } = state;
  const odds = getOdds();
  const br = odds.hasTitle ? memo('bracket', () => A.projectedBracket(m, state.settings.basis, odds)) : null;
  if (!br) return '';
  const me = an.my.id, mine = teamOdds(odds, me);
  const last = br.rounds.length - 1;
  const rname = i => (i === last ? 'Final' : i === last - 1 ? 'Semifinals' : i === last - 2 ? 'Quarterfinals' : `Round ${i + 1}`);
  const slot = (x, g, p, proj) => `<div class="bk-t ${x.id === g.winner ? 'w' : 'l'} ${x.id === me ? 'mine' : ''}"><i>${x.seed}</i><button class="tlink" data-view="${x.id}" title="${esc(teamName(x.id))}${proj != null && !g.done ? ` · ${f0(proj)} projected this round` : ''}">${esc(teamName(x.id))}</button><b>${g.done ? (p ? '✓' : '') : pct(p)}</b></div>`;
  const cols = br.rounds.map((r, i) => `<div class="bk-col"><div class="bk-h">${rname(i)}<span>${A.periodRange(m, r.period)}</span></div><div class="bk-games">${r.games.map(g => (g.b
    ? `<div class="bk-s"><div class="bk-g">${slot(g.a, g, g.p, g.aProj)}${slot(g.b, g, 1 - g.p, g.bProj)}</div></div>`
    : `<div class="bk-s"><div class="bk-g bye"><div class="bk-t w ${g.a.id === me ? 'mine' : ''}"><i>${g.a.seed}</i><button class="tlink" data-view="${g.a.id}">${esc(teamName(g.a.id))}</button><b>bye</b></div></div></div>`)).join('')}</div></div>`).join('');
  const inIt = br.rounds[0].games.some(g => g.a.id === me || g.b?.id === me);
  const rank = m.teams.map(t => t.id).sort((a, b) => odds.teams[a].seed - odds.teams[b].seed).indexOf(me) + 1;
  const say = br.drawn && !inIt ? `${esc(an.my.name)} didn’t make the bracket.`
    : `<b>${esc(an.my.name)}</b>: ${mine.playoff} to make the playoffs, ${mine.final} to reach the final, <b>${mine.title}</b> to win it all.${inIt ? '' : ` Projected to finish ${rank}${rank % 10 === 1 && rank !== 11 ? 'st' : rank % 10 === 2 && rank !== 12 ? 'nd' : rank % 10 === 3 && rank !== 13 ? 'rd' : 'th'}, outside the top ${m.playoffTeamCount}.`}`;
  const top = Math.max(0.01, ...m.teams.map(t => odds.teams[t.id].title));
  const list = m.teams.slice().sort((a, b) => odds.teams[b.id].title - odds.teams[a.id].title || odds.teams[b.id].playoff - odds.teams[a.id].playoff).map(t => {
    const o = odds.teams[t.id], x = teamOdds(odds, t.id);
    return `<div class="to-row ${t.id === me ? 'mine' : ''}" title="${x.playoff} to make the playoffs · ${x.final} to reach the final"><button class="tlink" data-view="${t.id}">${esc(t.name)}</button><div class="to-bar"><i style="width:${(o.title / top * 100).toFixed(1)}%"></i></div><b>${x.title}</b></div>`;
  }).join('');
  return `<section class="card" id="bracket"><h3>Road to the title <span class="r muted small">${br.drawn ? 'the bracket, with favorites picked for games not played yet' : 'the bracket if the standings finish as projected'}</span></h3>
    <p class="bk-say">${say}</p>
    <div class="scrollx"><div class="bk ${br.reseed ? 'loose' : ''}">${cols}<div class="bk-col champ"><div class="bk-h">Champion</div><div class="bk-games"><div class="bk-s"><div class="bk-champ"><span aria-hidden="true">🏆</span><button class="tlink" data-view="${br.champion}">${esc(teamName(br.champion))}</button><small>${br.rounds[last].games[0]?.done ? 'league champion' : 'if every favorite wins'}</small></div></div></div></div></div></div>
    <div class="rk-label">Who wins it all</div><div class="to-list">${list}</div>
    <p class="muted small" style="margin-bottom:0">From 3,000 simulated seasons, each played through the bracket with every team's projected score that round (current rosters, injuries, NBA schedule). The bracket shows only the most likely path; the odds count every path.${m.playoffTeamCount !== 2 ** Math.round(Math.log2(m.playoffTeamCount)) ? ' Top seeds get first-round byes.' : ''}${br.reseed ? ' Your league reseeds after each round.' : ''}</p></section>`;
}

function standings() {
  return state.model.teams.slice().sort((a, b) => (a.seed && b.seed ? a.seed - b.seed : 0) || (b.wins - a.wins) || (a.losses - b.losses) || (b.pf - a.pf));
}

function vLeague() {
  const { an, model: m } = state;
  const st = standings();
  const lead = st[0];
  const main = starredTeam();
  const odds = getOdds();
  const oc = x => `<td class="num"><span class="odds-cell" style="--p:${(x * 100).toFixed(0)}%">${x >= 0.995 ? '✓' : x < 0.005 ? '–' : Math.round(x * 100) + '%'}</span></td>`;
  const rows = st.map((t, i) => {
    const gb = ((lead.wins - t.wins) + (t.losses - lead.losses)) / 2;
    const cls = [t.id === an.my.id ? 'me' : '', i + 1 === m.playoffTeamCount ? 'line' : ''].join(' ');
    const o = odds.teams[t.id];
    return `<tr class="${cls}"><td class="num muted">${i + 1}</td><td><button class="tlink" data-view="${t.id}" title="View as this team">${t.id === main ? '<span class="star">★</span> ' : ''}${esc(t.name)}</button></td><td class="num">${t.wins}-${t.losses}${t.ties ? '-' + t.ties : ''}</td><td class="num">${gb ? gb.toFixed(1) : '–'}</td><td class="num">${f0(t.pf)}</td>
      <td class="num muted">${Math.round(o.expW)}-${Math.round(o.expL)}</td>${oc(o.playoff)}${odds.byes ? oc(o.bye) : ''}${odds.hasTitle ? `<td class="num"><b class="${o.title >= 1 / m.teams.length ? 'up' : ''}">${teamOdds(odds, t.id).title}</b></td>` : ''}</tr>`;
  }).join('');
  return `<div class="grid2">
    <section class="card"><h3>Standings & playoff odds <span class="r muted small">click a team to view as them</span></h3>
      <div class="scrollx"><table><thead><tr><th class="num">#</th><th>Team</th><th class="num">W-L</th><th class="num">GB</th><th class="num">PF</th><th class="num" title="Projected final record">Proj</th><th class="num" title="Chance to make the playoffs">Playoffs</th>${odds.byes ? '<th class="num" title="Chance of a first-round bye">Bye</th>' : ''}${odds.hasTitle ? '<th class="num" title="Chance to win the league (see the bracket on the Playoffs tab)">Title</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted small">${odds.simulated ? `Simulated the ${odds.simulated} remaining regular-season matchups 3,000 times using each team's projected scores. Ties broken by points for.` : 'Regular season is over.'} Dashed line = playoff cut (top ${m.playoffTeamCount}).</p></section>
    ${vRules()}
  </div>
  ${vPower(st)}`;
}

function vPower(st) {
  const { an } = state;
  const needs = getNeeds();
  const pr = A.powerRankings(state.model, state.settings.basis, needs);
  const odds = getOdds();
  const standRank = Object.fromEntries(st.map((t, i) => [t.id, i + 1]));
  const max = Math.max(...pr.map(r => r.projWk));
  const tierOf = id => (odds.teams[id].playoff >= 0.7 ? 0 : odds.teams[id].playoff >= 0.25 ? 1 : 2);
  const TIERS = ['Contenders', 'In the mix', 'Long shots'];
  const outCount = t => t.roster.filter(p => A.isOut(p) && val(p) >= 15).length;
  let lastTier = -1;
  // Grouped by tier (playoff odds), power order within a tier; # stays the power rank.
  const ordered = pr.map((r, i) => ({ r, i })).sort((a, b) => tierOf(a.r.team.id) - tierOf(b.r.team.id) || a.i - b.i);
  const rows = ordered.map(({ r, i }) => {
    const move = standRank[r.team.id] - (i + 1);
    const nd = needs.byTeam[r.team.id];
    const o = odds.teams[r.team.id], tier = tierOf(r.team.id), n = outCount(r.team);
    const head = tier !== lastTier ? `<tr class="tier"><td colspan="8">${TIERS[tier]}</td></tr>` : '';
    lastTier = tier;
    return `${head}<tr class="${r.team.id === an.my.id ? 'me' : ''}"><td class="num muted">${i + 1}</td>
      <td><button class="tlink" data-view="${r.team.id}">${esc(r.team.name)}</button>${n ? ` <span class="badge b-out" title="Players out (15+ proj/G)">${n} OUT</span>` : ''}</td>
      <td><div class="pbar"><i style="width:${(r.projWk / max * 100).toFixed(0)}%"></i><span>${f0(r.projWk)}</span></div></td>
      <td class="num">${r.pfWk == null ? '–' : f0(r.pfWk)}</td>
      <td class="num">${r.team.wins}-${r.team.losses} <span class="muted small">→ ${Math.round(o.expW)}-${Math.round(o.expL)}</span></td>
      <td class="num"><b>${o.playoff >= 0.995 ? '✓' : o.playoff < 0.005 ? '–' : Math.round(o.playoff * 100) + '%'}</b></td>
      <td class="num ${move > 0 ? 'up' : move < 0 ? 'down' : 'muted'}" title="Power rank vs current standing">${move > 0 ? '▲' + move : move < 0 ? '▼' + -move : '–'}</td>
      <td class="small muted">${nd.weak.length ? 'needs ' + nd.weak.slice(0, 2).map(needs.label).join(', ') : ''}</td></tr>`;
  }).join('');
  return `<section class="card"><h3>Power rankings <span class="r muted small">projected strength from here on, blended with results · tiers by playoff odds</span></h3>
    <div class="scrollx"><table><thead><tr><th class="num">#</th><th>Team</th><th>Proj / week</th><th class="num" title="Actual points per matchup so far">PF / wk</th><th class="num" title="Record now → projected final">Record</th><th class="num" title="Chance to make the playoffs">Playoffs</th><th class="num" title="Movement vs standings">±</th><th>Biggest need</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted small">Proj / week = each team's best daily lineups over the rest of the season with current rosters, injuries and NBA schedules. ▲ = better than their record says (buy-low trade partner or sleeping giant), ▼ = record flatters them.</p></section>`;
}

function getOdds() {
  const key = `${state.model.fetchedAt || 'demo'}:${state.settings.basis}:${adjustOn()}:${playoffsOn()}:${state.pv || 0}`;
  if (state.oddsCache?.key !== key) state.oddsCache = { key, odds: A.playoffOdds(state.model, state.settings.basis) };
  return state.oddsCache.odds;
}

// ---- Trade tab
const scanKey = () => `${state.model.fetchedAt || 'demo'}:${state.settings.basis}:${state.viewId}:${adjustOn()}:${playoffsOn()}:${focusList().join('.')}:${state.pv || 0}`;
// Yield to the browser between chunks of work. MessageChannel isn't throttled in
// background tabs the way setTimeout is, so long scans keep moving in a full-tab view.
const yieldChannel = new MessageChannel();
const yieldQueue = [];
yieldChannel.port1.onmessage = () => yieldQueue.shift()?.();
const tick = () => new Promise(r => { yieldQueue.push(r); yieldChannel.port2.postMessage(0); });
// Run `work(item)` over a list in ~25 ms slices, yielding in between.
async function chunked(items, work, onProgress, stillValid) {
  let i = 0;
  while (i < items.length) {
    const until = performance.now() + 25;
    while (i < items.length && performance.now() < until) work(items[i++]);
    onProgress?.(i / items.length);
    await tick();
    if (stillValid && !stillValid()) return false;
  }
  return true;
}

// Scans every other team for trade ideas, one team per tick so the popup stays responsive.
async function runTradeScan(force = false) {
  const key = scanKey();
  if (!force && state.scan?.key === key) return;
  const m = state.model, my = state.an.my, b = state.settings.basis;
  const others = m.teams.filter(t => t.id !== my.id);
  const scan = state.scan = { key, status: 'running', done: 0, total: others.length, ideas: [], targets: [], frac: 0 };
  state.ideaView = { kind: 'all', type: 'all', partner: 'all', limit: 10 };
  if (state.tab === 'trade') { state.keepScroll = true; render(); }
  await tick();
  // Screen on sampled days; refineIdeas re-checks the best ones on every day.
  const ctx = A.seasonContext(m, b, 48);
  const myBase = ctx.S(my.roster, my);
  // A finder search is what you're waiting on, so the background scan steps aside.
  const finderIdle = async () => { while (state.finder?.status === 'running') await new Promise(r => setTimeout(r, 60)); };
  for (const t of others) {
    const found = [];
    for (const type of A.DEAL_TYPES) {
      await finderIdle();
      if (state.scan !== scan) return; // superseded (team switch, refresh…)
      found.push(...A.tradeIdeasWith(m, my, t, b, ctx, myBase, [type], lockedIds()));
      await tick();
    }
    scan.ideas.push(...found);
    scan.done++;
    scanProgress(scan, 0.8 * scan.done / scan.total, `Scanned ${scan.done} of ${scan.total} teams…`);
  }
  // Exact re-check of every screened idea (up to 120), a few at a time so the popup never stalls.
  const refine = A.makeRefiner(m, my, b);
  const queue = scan.ideas.sort((x, y) => y.score - x.score).slice(0, 120);
  const kept = [];
  for (let i = 0; i < queue.length; i += 6) {
    if (state.scan !== scan) return;
    for (const x of queue.slice(i, i + 6)) { const r = refine(x); if (r) kept.push(r); }
    scanProgress(scan, 0.8 + 0.2 * Math.min(1, (i + 6) / queue.length), `Double-checking ${queue.length} ideas on every remaining day…`);
    await tick();
  }
  scan.ideas = kept.sort((x, y) => y.score - x.score);
  await tick();
  if (state.scan !== scan) return;
  const big = getCtx();
  scan.targets = A.tradeTargets(m, my, b, big, big.myBase, 6);
  scan.status = 'done';
  if (state.tab === 'trade' && state.scan === scan) { state.keepScroll = true; render(); }
}

function scanProgress(scan, frac, text) {
  scan.frac = frac;
  scan.msg = text;
  const bar = document.getElementById('scan-bar');
  if (bar) bar.style.width = `${(frac * 100).toFixed(0)}%`;
  const msg = document.getElementById('scan-msg');
  if (msg) msg.textContent = text;
}

function loadIntoAnalyzer(idea) {
  state.trade = { partner: idea.partner.id, give: idea.give.map(p => p.id), get: idea.get.map(p => p.id) };
}

const TYPE_LABEL = { '1for1': '1-for-1', '2for1': '2-for-1', '1for2': '1-for-2', '2for2': '2-for-2' };

// One proposed trade: who's involved, projected gain for both teams, why it helps you,
// roster moves, and trade value. Shared by trade ideas and the trade finder.
function dealCard(x, label, cls, openAttrs) {
  const { an, model: m } = state;
  const needs = getNeeds();
  const mine = needs.byTeam[an.my.id];
  const r = x.reason ||= A.tradeReason(m, an.my, x, state.settings.basis, { days: A.futureDays(m), scale: 1 });
  const why = [];
  if (r?.best) why.push(`${mine.weak.includes(r.best.id) ? 'Fixes your weak' : 'Stronger at'} ${needs.label(r.best.id)} (${signed(r.best.d, 1)} pts/day)`);
  if (r && Math.abs(r.starts) >= 2) why.push(`${signed(r.starts)} games started`);
  if (x.adds?.length) why.push(`you add FA ${x.adds.map(p => esc(p.name)).join(', ')}`);
  if (x.theirAdds?.length) why.push(`they add FA ${x.theirAdds.map(p => esc(p.name)).join(', ')}`);
  if (x.drops.length) why.push(`you drop ${x.drops.map(p => esc(p.name)).join(', ')}`);
  if (x.theirDrops.length) why.push(`they drop ${x.theirDrops.map(p => esc(p.name)).join(', ')}`);
  const side = ps => ps.map(p => `<div class="tchip">${pCell(p)}<span class="num">${f1(val(p))}</span></div>`).join('');
  return `<div class="idea">
    <div class="idea-top">
      <span class="kind ${cls}">${label}</span>
      <span class="dtype">${TYPE_LABEL[x.type] || ''}</span>
      <span>with <button class="tlink" data-view="${x.partner.id}">${esc(x.partner.name)}</button></span>
      <span class="spacer"></span>
      <span class="g-me ${x.myGain < 0 ? 'down' : ''}" title="Your projected points, ${horizon()}">${signed(x.myGain)} you</span>
      <span class="g-them ${x.theirGain >= 0 ? 'up' : 'down'}" title="Their projected points, ${horizon()}">${signed(x.theirGain)} them</span>
    </div>
    <div class="idea-swap"><div><div class="rk-label">You give</div>${side(x.give)}</div><div class="arrowx">⇄</div><div><div class="rk-label">You get</div>${side(x.get)}</div></div>
    <div class="idea-foot"><span class="muted small">${why.join(' · ') || 'Better lineup fit for your roster.'} · <span title="Trade value = name + form: draft position, last season, ESPN projection and this season. Includes free-agent fill-ins.">trade value ${f1(x.mktGive)} for ${f1(x.mktGet)}${x.adds?.length || x.theirAdds?.length ? ' incl. FA' : ''}</span></span>
      <button class="btn mini" ${openAttrs}>Open in analyzer</button></div>
  </div>`;
}

// ---- Trade finder: aim the search at a player you want, one you'd move, or a position.
const FINDER_MODES = { team: 'Trade with a team', get: 'Get a player', away: 'Trade away', need: 'Fill a position' };
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
const lockedIds = () => new Set(state.an.my.roster.filter(p => isLocked(p.id)).map(p => p.id));
const finderKey = f => `${scanKey()}:${f.mode}:${f.arg}:${[...lockedIds()].join(',')}`;

async function runFinder() {
  const f = state.finder;
  if (f.arg == null || f.arg === '') return;
  const key = finderKey(f);
  if (f.key === key && f.status !== 'idle') return;
  const m = state.model, my = state.an.my, b = state.settings.basis;
  const run = { key };
  Object.assign(f, { key, status: 'running', frac: 0, results: [], run });
  state.keepScroll = true; render();
  await tick();
  const cands = A.finderCandidates(m, my, b, f.mode, f.arg, lockedIds());
  const ctx = A.seasonContext(m, b, 48);
  const screen = A.dealEvaluator(m, my, b, ctx.S, false);
  const screened = [];
  const live = () => f.run === run; // false once a newer search starts
  // Rank by your gain, minus part of what it costs them: a deal that's fair on names but
  // wrecks their lineup is a harder sell to a manager paying attention.
  const rank = d => d.myGain + 0.6 * Math.min(0, d.theirGain);
  // A team search is rated like trade ideas (win-win, fair on paper, worth asking), which
  // weighs what a deal costs them much harder, so deals they'd say yes to come first.
  const team = f.mode === 'team';
  const order = team ? (x, y) => y.score - x.score : (x, y) => rank(y) - rank(x);
  if (!await chunked(cands, c => {
    const d = screen(c.give, c.get, c.partner);
    if (d.paperGive / d.paperGet >= 0.85) screened.push(d);
  }, frac => finderProgress(0.75 * frac, `Testing ${cands.length.toLocaleString()} possible deals…`), live)) return;
  // Exact re-check of the best, keeping variety (no package or return repeated 3+ times).
  const exact = A.dealEvaluator(m, my, b, A.exactScorer(m, b), true);
  const queue = [], seen = {};
  const pool = team ? screened.map(d => { const r = A.rateDeal(d); return r && { ...d, ...r }; }).filter(Boolean) : screened;
  for (const d of pool.sort(order)) {
    const gk = d.give.map(p => p.id).sort().join(','), tk = `${d.partner.id}>${d.get.map(p => p.id).sort().join(',')}`;
    if ((seen[gk] || 0) >= 2 || (seen[tk] || 0) >= 2) continue;
    seen[gk] = (seen[gk] || 0) + 1; seen[tk] = (seen[tk] || 0) + 1;
    queue.push(d);
    if (queue.length >= (team ? 40 : 30)) break;
  }
  const results = [];
  const refine = team ? A.makeRefiner(m, my, b) : null;
  if (!await chunked(queue, d => {
    if (team) { const r = refine(d); if (r) results.push(r); return; }
    const x = exact(d.give, d.get, d.partner);
    const acc = A.acceptance(x);
    if (acc) results.push({ ...x, kind: acc });
  }, frac => finderProgress(0.75 + 0.25 * frac, 'Double-checking the best on every remaining day…'), live)) return;
  // Variety: no single player (other than the one you searched for) in more than 4 results.
  const anchor = f.mode === 'get' || f.mode === 'away' ? f.arg : null, uses = {}, picked = [];
  for (const x of results.sort(order)) {
    const ids = [...x.give, ...x.get].map(p => p.id).filter(id => id !== anchor);
    if (ids.some(id => (uses[id] || 0) >= 4)) continue;
    ids.forEach(id => { uses[id] = (uses[id] || 0) + 1; });
    picked.push(x);
    if (picked.length >= 12) break;
  }
  f.results = picked;
  f.status = 'done';
  if (state.tab === 'trade') { state.keepScroll = true; render(); }
}
function finderProgress(frac, text) {
  const bar = document.getElementById('finder-bar'), msg = document.getElementById('finder-msg');
  if (bar) bar.style.width = `${(frac * 100).toFixed(0)}%`;
  if (msg) msg.textContent = text;
}
function openFinder(mode, arg) {
  state.finder = { mode, arg, status: 'idle' };
  state.openPlayer = null;
  setTab('trade');
  runFinder();
  document.getElementById('finder')?.scrollIntoView({ block: 'start' });
}

function vFinder() {
  const { an, model: m } = state;
  const f = state.finder ||= { mode: 'team', arg: null, status: 'idle' };
  if (f.status === 'done' && f.key !== finderKey(f)) setTimeout(runFinder, 0); // data or settings changed
  const tv = p => f1(A.marketValue(m, p, state.settings.basis));
  const modes = Object.entries(FINDER_MODES).map(([k, t]) => `<button class="chip ${f.mode === k ? 'on' : ''}" data-act="fmode" data-v="${k}">${t}</button>`).join('');
  let picker;
  if (f.mode === 'team') {
    picker = `<select class="fsel" data-act="farg"><option value="">Pick a team to trade with…</option>${m.teams.filter(t => t.id !== an.my.id)
      .map(t => `<option value="${t.id}" ${f.arg === t.id ? 'selected' : ''}>${esc(t.name)} · ${t.wins}-${t.losses}</option>`).join('')}</select>`;
  } else if (f.mode === 'get') {
    const groups = m.teams.filter(t => t.id !== an.my.id).map(t => `<optgroup label="${esc(t.name)}">${t.roster.slice().sort((a, b) => val(b) - val(a))
      .map(p => `<option value="${p.id}" ${f.arg === p.id ? 'selected' : ''} ${isBanned(p.id) ? 'disabled' : ''}>${isBanned(p.id) ? '🚫 ' : ''}${esc(p.name)} · ${f1(val(p))} proj/G · TV ${tv(p)}</option>`).join('')}</optgroup>`).join('');
    picker = `<select class="fsel" data-act="farg"><option value="">Pick a player you want…</option>${groups}</select>`;
  } else if (f.mode === 'away') {
    picker = `<select class="fsel" data-act="farg"><option value="">Pick one of your players to move…</option>${an.my.roster.slice().sort((a, b) => val(b) - val(a))
      .map(p => `<option value="${p.id}" ${f.arg === p.id ? 'selected' : ''} ${isLocked(p.id) ? 'disabled' : ''}>${isLocked(p.id) ? '🔒 ' : ''}${esc(p.name)} · ${f1(val(p))} proj/G · TV ${tv(p)}</option>`).join('')}</select>`;
  } else {
    picker = `<span class="chips" style="margin:0">${POSITIONS.map(p => `<button class="chip ${f.arg === p ? 'on' : ''}" data-act="fpos" data-v="${p}">${p}</button>`).join('')}</span>`;
  }
  // With a team picked: where its lineup is thin or deep, and its bench players who rarely start.
  let about = '';
  const pt = f.mode === 'team' && f.arg != null ? m.teams.find(t => t.id === f.arg) : null;
  if (pt) {
    const needs = getNeeds(), n = needs.byTeam[pt.id];
    const parts = [n.weak.length ? `weakest at <b>${n.weak.map(needs.label).join(', ')}</b>` : '', n.strong.length ? `strongest at <b>${n.strong.map(needs.label).join(', ')}</b>` : ''].filter(Boolean);
    const chips = n.chips.slice(0, 3).map(c => esc(c.p.name));
    about = `<p class="small" style="margin:0 0 10px"><button class="tlink" data-view="${pt.id}">${esc(pt.name)}</button> (${pt.wins}-${pt.losses}) is ${parts.join(' and ') || 'balanced across the lineup'}.${chips.length ? ` Bench players they rarely start: ${chips.join(', ')}.` : ''}</p>`;
  }
  let body = '';
  if (f.status === 'running') {
    body = `<div class="scan"><div class="scanbar"><i id="finder-bar" style="width:0%"></i></div><p class="muted small" id="finder-msg">Building possible deals…</p></div>`;
  } else if (f.status === 'done') {
    const label = { likely: 'Likely yes', possible: 'Possible' };
    body = f.results.length
      ? `<div class="ideas">${f.results.map((x, i) => dealCard(x, label[x.kind] || A.IDEA_KINDS[x.kind], x.kind, `data-act="fopen" data-i="${i}"`)).join('')}</div>
         ${f.mode === 'team' ? `<p class="muted small">Best first, weighing what each deal costs them, over the ${horizon()}. Win-win = both teams project to score more and it's close on trade value. Fair on paper = they get at least as much trade value and lose little. Worth asking = close on trade value but it costs them more, so expect a counter.</p>` : `<p class="muted small">Sorted by what each deal adds to your lineup over the ${horizon()}, discounted when it costs them a lot (a harder sell). Likely yes = they get at least as much trade value as they give; possible = within ~10%, expect a counter. A negative number for you = the price of the player you asked for.</p>`}`
      : `<p class="muted">No deal ${pt ? esc(pt.name) : 'they'}'d plausibly accept turned up. ${pt ? 'Try another team' : 'Try another player'}, or unlock someone on your roster.</p>`;
  } else {
    body = `<p class="muted small">${f.mode === 'team' ? 'Choose a team: the finder tries every 1-for-1, 2-for-1, 1-for-2 and 2-for-2 between your roster and theirs (deeper than the trade ideas below) and keeps the deals they would plausibly accept.'
      : f.mode === 'get' ? 'Choose any player on another team: the finder builds packages from your roster (adding one of their role players to balance it when that helps) and keeps the ones they would plausibly accept.'
      : f.mode === 'away' ? 'Choose one of your players: the finder checks every team for the best return, alone or with one of your lesser players added.'
      : 'Choose a position: the finder looks at the best players there on other teams and what it would take to get them.'} Players you mark 🔒 untouchable are never offered.</p>`;
  }
  return `<section class="card" id="finder"><h3>Trade finder</h3>
    <div class="chips finder-modes">${modes}</div>
    <div class="finder-pick">${picker}</div>
    ${about}${body}</section>`;
}

function vTradeIdeas() {
  const { an, model: m } = state;
  const sc = state.scan;
  const f = state.ideaView ||= { kind: 'all', type: 'all', partner: 'all', limit: 10 };
  const done = sc?.status === 'done';
  const head = `<h3>Trade ideas <span class="r muted small">${done ? `${sc.ideas.length} ideas from ${sc.total} teams · ${horizon()} <button class="link" data-act="rescan">Rescan</button>` : ''}</span></h3>`;
  if (!done) {
    return `<section class="card">${head}<div class="scan"><div class="scanbar"><i id="scan-bar" style="width:${((sc?.frac || 0) * 100).toFixed(0)}%"></i></div>
      <p class="muted small" id="scan-msg">${esc(sc?.msg || 'Testing 1-for-1, 2-for-1, 1-for-2 and 2-for-2 deals against every roster, with positions, schedules and injuries…')}</p></div></section>`;
  }
  if (!sc.ideas.length) return `<section class="card">${head}<p class="muted">No trades found that clearly help you without hurting the other team. Your lineup may already be well balanced, or try the Season avg projection.</p></section>`;

  // Filters (with counts), then a league-wide mix: at most 3 per team near the top.
  const count = (k, v) => sc.ideas.filter(x => x[k] === v).length;
  const chip = (act, v, text, n) => `<button class="chip ${f[act === 'ik' ? 'kind' : 'type'] === v ? 'on' : ''}" data-act="${act}" data-v="${v}">${text}${n != null ? ` <small>${n}</small>` : ''}</button>`;
  const kinds = Object.entries(A.IDEA_KINDS).filter(([k]) => count('kind', k)).map(([k, t]) => chip('ik', k, t, count('kind', k))).join('');
  const types = A.DEAL_TYPES.filter(t => count('type', t)).map(t => chip('it', t, TYPE_LABEL[t], count('type', t))).join('');
  const partners = [...new Set(sc.ideas.map(x => x.partner.id))].map(id => m.teams.find(t => t.id === id))
    .map(t => `<option value="${t.id}" ${f.partner === t.id ? 'selected' : ''}>${esc(t.name)} (${sc.ideas.filter(x => x.partner.id === t.id).length})</option>`).join('');
  const filters = `<div class="chips ideafilters">${chip('ik', 'all', 'All')}${kinds}<span class="chipsep"></span>${chip('it', 'all', 'Any deal')}${types}
    <select class="tsel" data-act="ip"><option value="all">All teams</option>${partners}</select></div>`;

  let list = sc.ideas.filter(x => (f.kind === 'all' || x.kind === f.kind) && (f.type === 'all' || x.type === f.type) && (f.partner === 'all' || x.partner.id === f.partner));
  if (f.partner === 'all') {
    const per = {}, top = [], later = [];
    for (const x of list) ((per[x.partner.id] = (per[x.partner.id] || 0) + 1) <= 3 ? top : later).push(x);
    list = [...top, ...later];
  }
  const shown = list.slice(0, f.limit);
  const cards = shown.map(x => dealCard(x, A.IDEA_KINDS[x.kind], x.kind, `data-act="idea" data-i="${sc.ideas.indexOf(x)}"`)).join('');
  const more = list.length > shown.length
    ? `<button class="btn morebtn" data-act="more-ideas">Show ${Math.min(10, list.length - shown.length)} more <small>(${list.length - shown.length} left)</small></button>` : '';
  const deeper = f.partner !== 'all' ? `<p class="small" style="margin:0 0 10px"><button class="link" data-act="fteam" data-id="${f.partner}">Search every deal with ${esc(m.teams.find(t => t.id === f.partner)?.name || 'them')}</button> <span class="muted">in the trade finder: more deal shapes than the quick scan</span></p>` : '';
  return `<section class="card">${head}${filters}${deeper}
    <div class="ideas">${cards || '<p class="muted">No ideas match these filters.</p>'}</div>${more}
    <p class="muted small">Win-win = both teams project to score more. Fair on paper = they get at least as much Proj/G and lose little in fit. Worth asking = close in value on paper, but it costs them more, so expect a counter. Gains are projected points over the rest of the regular season plus playoffs.</p></section>`;
}

function vNeeds() {
  const { an } = state;
  const needs = getNeeds();
  const me = needs.byTeam[an.my.id];
  const max = Math.max(1, ...needs.ids.map(id => Math.max(me.perSlot[id], needs.league[id])));
  const bars = needs.ids.map(id => {
    const mine = me.perSlot[id], lg = needs.league[id], d = me.diff[id];
    const cls = me.weak.includes(id) ? 'weak' : me.strong.includes(id) ? 'strong' : '';
    return `<div class="need ${cls}"><span class="nl">${needs.label(id)}${needs.count[id] > 1 ? `<small>×${needs.count[id]}</small>` : ''}</span>
      <div class="nbar"><i style="width:${(mine / max * 100).toFixed(0)}%"></i><b style="left:${(lg / max * 100).toFixed(0)}%" title="League average ${f1(lg)}"></b></div>
      <span class="nv">${f1(mine)} <small class="${d >= 0 ? 'up' : 'down'}">${signed(d, 1)}</small></span></div>`;
  }).join('');
  const chips = me.chips.slice(0, 4).map(c => `<div class="pick">${pCell(c.p)}<div class="meta">starts ${Math.round(c.startRate * 100)}%<br><small>of their games</small></div></div>`).join('');
  return `<section class="card"><h3>Team needs <span class="r muted small">pts per lineup slot per day vs league (line)</span></h3>
    <div class="needs">${bars}</div>
    <p class="small" style="margin:10px 0 0">${me.weak.length ? `Weakest: <b>${me.weak.map(needs.label).join(', ')}</b>. ` : 'No big holes. '}${me.strong.length ? `Strongest: <b>${me.strong.map(needs.label).join(', ')}</b>.` : ''}</p>
    ${chips ? `<div class="rk-label" style="margin-top:12px">Trade chips <span class="muted">(good players stuck on your bench)</span></div>${chips}` : ''}
  </section>`;
}

// Focus trade plan: who to move for your focus weeks, and the nights you need players for.
const getFocusPlan = () => memo('fplan', () => A.focusTradePlan(state.model, state.an.my, state.settings.basis));
function vFocusPlan() {
  const { an, model: m } = state;
  if (!focusLeft()) return `<p class="muted small fp-hint">Only playing for a few matchups? Pick them in <button class="link" data-act="focus-edit">Matchups → Focus matchups</button> and this tab builds a trade plan around those weeks.</p>`;
  const plan = getFocusPlan();
  if (!plan) return '';
  const day = sp => `${A.fmtDow(A.spDate(m, sp))} ${A.fmtMD(A.spDate(m, sp))}`;
  const weeks = plan.weeks.map(w => {
    const o = oppIn(w.period);
    return `<div class="fweek"><b>${wkName(w.period)}</b>${o ? ` <span class="muted">vs ${esc(o.name)}</span>` : ''}<span>${w.starts} starts</span><span class="${w.open ? 'down' : 'muted'}">${w.open} empty slot${w.open === 1 ? '' : 's'}</span><span class="${w.benched >= 3 ? 'warn' : 'muted'}">${w.benched} benched</span></div>`;
  }).join('');
  // Worth more to other managers than to your focus weeks, and worth something to them.
  const sell = plan.players.filter(x => !isLocked(x.p.id) && x.mv >= 15 && x.surplus < -5 && !x.p.fill)
    .sort((a, b) => a.surplus - b.surplus).slice(0, 5);
  const perWk = plan.periods.length;
  const why = x => {
    const r = [];
    if (x.out) r.push(x.out >= x.games ? `out for all ${x.games} of his games in those weeks` : `out for ${x.out} of his ${x.games} games in those weeks`);
    if (x.benched >= 2 && x.benched >= 0.25 * x.games) r.push(`benched ${x.benched} of ${x.games}: your lineup's full those nights`);
    if (x.games < 3.2 * perWk && x.out < x.games) r.push(`only ${x.games} game${x.games === 1 ? '' : 's'} in your focus weeks (${f1(x.games / perWk)} a week)`);
    if (x.out < x.games && x.add <= 0) r.push('a free agent would do as well or better there');
    else if (x.out < x.games && x.add < 0.3 * x.expect) r.push('a free agent would do almost as well there');
    return r.join(' · ') || 'adds less there than his name is worth';
  };
  const rows = sell.map(x => `<tr><td>${pCell(x.p)}<div class="small muted">${why(x)}</div></td>
      <td class="num">${x.games}</td><td class="num">${x.started}</td><td class="num ${x.benched ? 'warn' : 'muted'}">${x.benched}</td><td class="num ${x.out ? 'down' : 'muted'}">${x.out}</td>
      <td class="num" title="What he adds to your lineup in your focus weeks, over the free agent who'd take his spot (below 0: the free agent would do better). A player with his trade value would add about ${f0(x.expect)} at your roster's rate.">${signed(x.add)} <span class="small muted">/ ~${f0(x.expect)}</span></td>
      <td class="num">${f1(x.mv)}</td>
      <td class="num"><button class="btn mini" data-act="faway" data-id="${x.p.id}">Find a return</button></td></tr>`).join('');
  const keep = plan.players.filter(x => x.add > 0 && !x.p.fill).sort((a, b) => b.surplus - a.surplus).slice(0, 3);
  // Nights with empty lineup slots, grouped by week.
  const byWk = {};
  for (const n of plan.openNights) (byWk[n.period] ||= []).push(n);
  const open = Object.entries(byWk).map(([id, ns]) => `<div><b>${wkName(+id)}</b> <span class="small">${ns.map(n => `${day(n.sp)}${n.open > 1 ? ` <span class="muted">×${n.open}</span>` : ''}`).join(' · ')}</span></div>`).join('');
  const sc = state.scan;
  const targets = sc?.status === 'done' ? sc.targets.slice(0, 4).map(x => `<div class="pick">${pCell(x.p)}<div class="meta"><button class="tlink small" data-view="${x.owner.id}">${esc(x.owner.name)}</button><br>${f1(A.marketValue(m, x.p, state.settings.basis))}<small> trade value</small></div>
      <div class="gain">${signed(x.gain)}</div><button class="btn mini" data-act="target" data-id="${x.p.id}">Find a deal</button></div>`).join('') : '';
  return `<section class="card" id="focusplan"><h3>Focus trade plan <span class="r muted small">${plan.periods.map(wkName).join(', ')}</span></h3>
    <p class="small" style="margin:0 0 12px">Other managers pay for a whole season, but you only need your focus weeks. Trade away players worth more to them than to you, for players who fill your empty nights in those weeks. Losing a deal on paper, or for the weeks after, is fine: only your focus weeks count, so trade ideas and the finder will happily overpay on names and per-game value when it wins you those weeks.</p>
    <div class="rk-label">Your lineup in those weeks</div><div class="fweeks">${weeks}</div>
    <div class="rk-label" style="margin-top:12px">Trade away</div>
    ${rows ? `<div class="scrollx"><table><thead><tr><th>Player</th><th class="num" title="Games in your focus weeks">Focus G</th><th class="num" title="Games he'd start">Starts</th><th class="num" title="Games on your bench because the lineup's full that night">Benched</th><th class="num" title="Games missed injured">Out</th><th class="num" title="Points he adds to your lineup in your focus weeks / what his trade value would suggest">Adds / ~expected</th><th class="num" title="Trade value: name + form">Trade value</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted small">"Find a return" searches every team for the best deal measured on your focus weeks only.${an.my.roster.some(p => isLocked(p.id)) ? ' Players you marked 🔒 are left out.' : ''}</p>`
      : '<p class="muted small">Nobody stands out: everyone other managers would pay for pulls their weight in your focus weeks.</p>'}
    ${keep.length ? `<p class="small" style="margin:8px 0 0">Keep: <b>${keep.map(x => esc(x.p.name)).join(', ')}</b> <span class="muted">add the most in those weeks for what they'd fetch.</span></p>` : ''}
    <div class="rk-label" style="margin-top:12px">Empty lineup slots to fill</div>
    ${open ? `<div class="fopen">${open}</div><p class="muted small">A player with games on these nights adds the most. You can also stream for them once that week starts.</p>` : '<p class="muted small">None: your lineup is full every night of your focus weeks, so more games only help if they beat who you start.</p>'}
    ${targets ? `<div class="rk-label" style="margin-top:12px">Go after <span class="muted">who'd add the most to your lineup in those weeks</span></div>${targets}` : sc?.status === 'done' ? '' : '<p class="muted small">Targets show up here after the league scan.</p>'}
  </section>`;
}

function vTargets() {
  const sc = state.scan;
  if (!sc || sc.status !== 'done') return `<section class="card"><h3>Targets</h3><p class="muted small">Waiting for the league scan…</p></section>`;
  const rows = sc.targets.map(x => `<div class="pick">${pCell(x.p)}<div class="meta"><button class="tlink small" data-view="${x.owner.id}">${esc(x.owner.name)}</button><br>${f1(val(x.p))}<small> proj/G</small> · ${f1(A.marketValue(state.model, x.p, state.settings.basis))}<small> trade value</small></div>
    <div class="gain">${signed(x.gain)}</div><button class="btn mini" data-act="target" data-id="${x.p.id}" data-owner="${x.owner.id}">Target</button></div>`).join('');
  return `<section class="card"><h3>Targets <span class="r muted small">who'd add the most to your lineup, before what you give up</span></h3>${rows || '<p class="muted">Nobody on another roster beats your current lineup.</p>'}</section>`;
}

// "· soft defense +5%" for an opponent that moves projections noticeably.
function oppTip(opp) {
  const x = A.oppFactor(state.model, opp);
  return Math.abs(x - 1) >= 0.02 ? ` · ${x > 1 ? 'soft' : 'tough'} defense ${x > 1 ? '+' : '−'}${Math.round(Math.abs(x - 1) * 100)}%` : '';
}

// One player's game on one day, for player-by-day grids: opponent (@ = road), back-to-back
// dot, and status from a lineup plan (sp → Set of starter ids): outlined = starts, faded =
// sits (lineup full), red = injured. Today's games that already tipped off show who's
// locked in.
function gameChip(p, sp, plan) {
  const m = state.model;
  const g = A.gameOn(m, p, sp);
  const past = sp < m.currentSP;
  if (!g) return `<td class="day ${past ? 'past' : ''}"></td>`;
  const opp = m.proTeams[g.opp]?.abbrev || PRO_ABBR[g.opp] || '';
  const b2b = A.isB2B(m, p, sp);
  let st = '', tip = `${g.home ? 'vs' : '@'} ${opp}${oppTip(g.opp)}`;
  if (sp === m.currentSP && !A.gameLeft(m, p, sp)) {
    if (p.slot != null && p.slot < 12) { st = 'st'; tip += ' · started (locked in)'; } else tip += ' · tipped off on the bench';
  } else if (plan?.[sp] && A.gameLeft(m, p, sp)) {
    if (sp < (p.joinSP || 0)) tip += ' · before the assumed pickup';
    else if (p.slot === 13 && m.periods[m.currentPeriod]?.includes(sp)) { st = 'inj'; tip += ' · on IR: doesn’t score unless activated'; }
    else if (!A.availableOn(m, p, sp)) { st = 'inj'; tip += ` · out (${A.returnLabel(p)})`; }
    else if (plan[sp].has(p.id)) { st = 'st'; tip += ' · starts'; }
    else { st = 'bn'; tip += ' · sits: lineup full that day'; }
  }
  if (b2b) tip += ' · back-to-back';
  return `<td class="day ${past ? 'past' : ''}"><span class="gm ${g.home ? 'home' : ''} ${b2b ? 'b2b' : ''} ${st}" title="${esc(tip)}">${g.home ? '' : '@'}${esc(opp)}</span></td>`;
}

// Every matchup of a week, day by day: each team's games started and points per day
// (actual on days played when ESPN sends them, projected best lineup on days left, today
// = so far + the rest), who takes each day, and, opened up, who plays when.
function vMatchupDays() {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const periods = Object.keys(m.periods).map(Number).filter(id => id >= m.currentPeriod && m.matchups.some(x => x.period === id && x.home)).sort((x, y) => x - y);
  if (!periods.length) return '';
  let period = state.mdPeriod ?? m.currentPeriod;
  if (!periods.includes(period)) period = periods[0];
  const i = periods.indexOf(period), prev = periods[i - 1], next = periods[i + 1];
  const board = A.scoreboard(m, period, b);
  const days = m.periods[period] || [];
  const left = new Set(A.daysLeft(m, period));
  const nbaOn = sp => Object.values(m.proTeams).filter(t => t.games?.[sp]).length / 2;
  const head = days.map(sp => { const d = A.spDate(m, sp); return `<th class="day ${sp === m.currentSP ? 'today' : !left.has(sp) ? 'past' : ''}" title="${nbaOn(sp)} NBA games">${A.fmtDow(d)}<br>${d.getDate()}</th>`; }).join('');
  // Per day for one side: { starts, pts, past }.
  const lockedToday = team => team.roster.filter(p => p.slot != null && p.slot < 12 && A.gameOn(m, p, m.currentSP) && !A.gameLeft(m, p, m.currentSP) && A.availableOn(m, p, m.currentSP)).length;
  const sideDays = (team, projDays, byDay) => {
    const pd = Object.fromEntries((projDays || []).map(d => [d.sp, d]));
    return days.map(sp => {
      if (!left.has(sp)) return { sp, past: true, pts: byDay?.[sp] ?? null };
      const d = pd[sp] || { pts: 0, starters: [], open: 0 };
      const today = sp === m.currentSP;
      return { sp, pts: (today ? byDay?.[sp] || 0 : 0) + d.pts, starts: d.starters.length + (today ? lockedToday(team) : 0), open: d.open };
    });
  };
  const blocks = board.map(x => {
    const mine = x.home.id === an.my.id || x.away?.id === an.my.id;
    const key = `${period}:${x.home.id}`;
    const open = state.mdOpen?.[key] ?? mine;
    if (!x.away) return `<div class="mdx"><div class="mdx-head"><button class="tlink" data-view="${x.home.id}">${esc(x.home.name)}</button><span class="muted small">bye</span></div></div>`;
    const H = sideDays(x.home, x.homeDays, x.homeByDay), Aw = sideDays(x.away, x.awayDays, x.awayByDay);
    const cell = (c, o) => {
      if (c.past) return `<td class="day past">${c.pts != null ? `<span class="small">${f0(c.pts)}</span>` : '<span class="small muted">–</span>'}</td>`;
      const win = c.pts > o.pts + 0.5, cls = win ? 'dwin' : '';
      return `<td class="day ${cls}" title="${c.starts} games started · ${f0(c.pts)} projected points${c.open ? ` · ${c.open} empty slot${c.open > 1 ? 's' : ''}` : ''}"><b>${c.starts}</b><br><span class="small">${f0(c.pts)}</span>${c.open ? '<i class="mdx-open"></i>' : ''}</td>`;
    };
    const total = side => side.filter(c => !c.past).reduce((a, c) => a + c.starts, 0);
    const daysWon = (s1, s2) => s1.filter((c, j) => !c.past && c.pts > s2[j].pts + 0.5).length;
    const row = (team, s1, s2, proj, pts) => `<tr class="${team.id === an.my.id ? 'me' : ''}"><td><button class="tlink" data-view="${team.id}">${esc(team.abbrev || team.name)}</button></td>${s1.map((c, j) => cell(c, s2[j])).join('')}
      <td class="num"><b>${total(s1)}</b><small class="muted"> g</small></td><td class="num">${daysWon(s1, s2)}</td><td class="num"><b>${f0(proj)}</b>${pts ? `<br><span class="small muted">${f0(pts)} so far</span>` : ''}</td></tr>`;
    // Players by day for both teams, when opened.
    let players = '';
    if (open) {
      const plan = projDays => Object.fromEntries((projDays || []).map(d => [d.sp, new Set(d.starters.map(p => p.id))]));
      const grid = (team, pl) => {
        const starts = p => days.filter(sp => pl[sp]?.has(p.id) || (sp === m.currentSP && !A.gameLeft(m, p, sp) && A.gameOn(m, p, sp) && p.slot < 12)).length;
        const ros = team.roster.filter(p => days.some(sp => A.gameOn(m, p, sp))).sort((p, q) => starts(q) - starts(p) || val(q) - val(p));
        return `<tr class="mdx-team"><td colspan="${days.length + 2}">${esc(team.name)}</td></tr>` + ros.map(p => `<tr><td>${pCell(p)}</td><td class="num"><b>${starts(p)}</b></td>${days.map(sp => gameChip(p, sp, pl)).join('')}</tr>`).join('');
      };
      players = `<div class="scrollx"><table class="mdx-players"><thead><tr><th>Player</th><th class="num" title="Games he starts this week (best lineup on days left; your actual lineup for games already underway today)">Starts</th>${head}</tr></thead>
        <tbody>${grid(x.home, plan(x.homeDays))}${grid(x.away, plan(x.awayDays))}</tbody></table></div>`;
    }
    return `<div class="mdx ${mine ? 'me' : ''}">
      <div class="mdx-head"><span><button class="tlink" data-view="${x.home.id}">${esc(x.home.name)}</button> <span class="small muted">${x.home.wins}-${x.home.losses}</span></span>
        <span class="mdx-vs"><b class="${x.winProb >= 0.5 ? 'up' : ''}">${pct(x.winProb)}</b> – <b class="${x.winProb < 0.5 ? 'up' : ''}">${pct(1 - x.winProb)}</b></span>
        <span><button class="tlink" data-view="${x.away.id}">${esc(x.away.name)}</button> <span class="small muted">${x.away.wins}-${x.away.losses}</span></span>
        <button class="link mdx-toggle" data-act="mdopen" data-k="${key}" data-v="${open ? 0 : 1}">${open ? 'Hide players' : 'Who plays when'}</button></div>
      <div class="scrollx"><table class="mdx-days"><thead><tr><th></th>${head}<th class="num" title="Games started, days left">Starts</th><th class="num" title="Days left each team is projected to win">Days</th><th class="num" title="Projected final score">Proj</th></tr></thead>
        <tbody>${row(x.home, H, Aw, x.homeProj, x.homePts)}${row(x.away, Aw, H, x.awayProj, x.awayPts)}</tbody></table></div>
      ${players}
    </div>`;
  }).join('');
  const nav = `<span class="wknav">
      <button class="arrow" data-act="mdwk" data-p="${prev ?? ''}" ${prev == null ? 'disabled' : ''} aria-label="Previous week">‹</button>
      <span>${wkName(period)}</span>
      <button class="arrow" data-act="mdwk" data-p="${next ?? ''}" ${next == null ? 'disabled' : ''} aria-label="Next week">›</button></span>`;
  return `<section class="card" id="mdays"><h3>Every matchup, day by day ${nav}<span class="r muted small">${A.periodRange(m, period)}</span></h3>
    ${blocks}
    <p class="muted small">Each day: games started (big) and points (small) in the best daily lineup; the team that wins the day is highlighted, and a red mark means empty lineup slots. Days already played show the actual points when ESPN has them; today is points so far plus the rest. "Who plays when" opens every player's games that week: outlined = starts, faded = sits (lineup full), red = injured, @ = road game, dot = back-to-back.</p>
  </section>`;
}

// Your lineup before vs after a trade: games started, empty slots and benched games per
// week (your focus weeks, or the next few), then a Roster-style day grid for one week
// showing who starts, sits or is out, with incoming players tagged and outgoing ones faded.
function vTradeLineup(after, inIds, outPlayers, otherRosters = {}) {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const before = an.my.roster;
  const f = focusLeft();
  const remaining = Object.keys(m.periods).map(Number).filter(id => id >= m.currentPeriod && daysLeftOf(id).length).sort((x, y) => x - y);
  const weeks = f || remaining.slice(0, 6);
  if (!weeks.length) return '';
  let wk = state.trade.wk;
  if (!weeks.includes(wk)) wk = weeks[0];
  const proj = (roster, sps) => A.projectDays(m, roster, sps, b, true);
  const sum = (r, k) => r.days.reduce((a, d) => a + (k === 'starts' ? d.starters.length : d[k]), 0);
  const per = weeks.map(id => {
    const sps = daysLeftOf(id);
    return { id, b: proj(before, sps), a: proj(after, sps) };
  });
  const arrow = (x, y, goodUp = true) => {
    const dlt = y - x, cls = Math.abs(dlt) < 0.5 ? 'muted' : (dlt > 0) === goodUp ? 'up' : 'down';
    return `${f0(x)} → <b>${f0(y)}</b> <span class="small ${cls}">${dlt ? signed(dlt) : '±0'}</span>`;
  };
  // Each week's matchup before and after (the partner's roster changes too, which matters
  // when you play them).
  const oddsB = Object.fromEntries(A.matchupOdds(m, an.my.id, weeks, b).map(o => [o.period, o]));
  const oddsA = Object.fromEntries(A.matchupOdds(m, an.my.id, weeks, b, { ...otherRosters, [an.my.id]: after }).map(o => [o.period, o]));
  const score = o => (o?.opp ? `${f0(o.myProj)}–${f0(o.oppProj)}` : o ? f0(o.myProj) : '–');
  const wpCell = (o0, o1) => {
    if (!o0?.opp || !o1?.opp) return '<td class="num muted">–</td>';
    const d = o1.winProb - o0.winProb;
    return `<td class="num">${pct(o0.winProb)} → <b class="${d > 0.005 ? 'up' : d < -0.005 ? 'down' : ''}">${pct(o1.winProb)}</b></td>`;
  };
  const row = (label, r0, r1, cls = '', id = null) => `<tr class="${cls}"><td>${label}</td>
      <td class="num">${id != null ? `${score(oddsB[id])} → <b>${score(oddsA[id])}</b>` : ''}</td>${id != null ? wpCell(oddsB[id], oddsA[id]) : `<td class="num">${expW}</td>`}
      <td class="num">${arrow(sum(r0, 'starts'), sum(r1, 'starts'))}</td>
      <td class="num">${arrow(sum(r0, 'open'), sum(r1, 'open'), false)}</td>
      <td class="num">${arrow(sum(r0, 'benched'), sum(r1, 'benched'), false)}</td>
      <td class="num">${signed(r1.total - r0.total)}</td></tr>`;
  const ew = o => Object.values(o).reduce((a, x) => a + (x.opp ? x.winProb : 0), 0);
  const nOpp = Object.values(oddsB).filter(x => x.opp).length;
  const expW = nOpp ? `<span title="Expected wins over these ${nOpp} weeks">${ew(oddsB).toFixed(1)} → <b class="${ew(oddsA) - ew(oddsB) > 0.01 ? 'up' : ew(oddsA) - ew(oddsB) < -0.01 ? 'down' : ''}">${ew(oddsA).toFixed(1)}</b> wins</span><br><span class="small muted">in these ${nOpp} weeks</span>` : '';
  const rest = f ? null : (() => { const sps = A.futureDays(m); return { b: proj(before, sps), a: proj(after, sps) }; })();
  const total = f ? { b: { days: per.flatMap(x => x.b.days), total: per.reduce((a, x) => a + x.b.total, 0) }, a: { days: per.flatMap(x => x.a.days), total: per.reduce((a, x) => a + x.a.total, 0) } } : rest;
  const wkLabel = id => { const o = oppIn(id); return `${wkName(id)}${o ? ` <span class="small muted">vs ${esc(o.name)}</span>` : ''}`; };
  const summary = `<div class="scrollx"><table class="impact"><thead><tr><th>Week</th><th class="num" title="Projected final score, you–them, before → after (this week: points so far + the rest)">Score</th><th class="num" title="Win chance before → after">Win %</th><th class="num" title="Games your players start in the best daily lineup">Games started</th><th class="num" title="Lineup slots nobody can fill">Empty slots</th><th class="num" title="Games lost because the lineup is full that night">Benched</th><th class="num">Points</th></tr></thead><tbody>
      ${per.map(x => row(`<button class="link wklink" data-act="twk" data-p="${x.id}">${wkLabel(x.id)}</button>`, x.b, x.a, x.id === wk ? 'me' : '', x.id)).join('')}
      ${row(f ? 'All your focus weeks' : 'Rest of the season', total.b, total.a, 'sum')}</tbody></table></div>`;

  // Day grid for the chosen week.
  const sps = m.periods[wk] || [];
  const x = per.find(y => y.id === wk);
  const planOf = r => Object.fromEntries(r.days.map(d => [d.sp, new Set(d.starters.map(p => p.id))]));
  const pa = planOf(x.a), pb = planOf(x.b);
  const startsIn = (plan, p) => Object.values(plan).filter(s => s.has(p.id)).length;
  // Games left on his schedule that week, injured or not.
  const gamesLeft = p => daysLeftOf(wk).filter(sp => A.gameOn(m, p, sp) && A.gameLeft(m, p, sp)).length;
  const dayHead = sps.map(sp => {
    const d = A.spDate(m, sp);
    return `<th class="day ${sp === m.currentSP ? 'today' : sp < m.currentSP ? 'past' : ''}">${A.fmtDow(d)}<br>${d.getDate()}</th>`;
  }).join('');
  const cell = gameChip;
  // Assumed pickups for an open roster spot only exist inside the projection.
  const fills = [...new Map(x.a.days.flatMap(d => d.starters).filter(p => p.fill).map(p => [p.id, p])).values()];
  const stay = [...after, ...fills].sort((p, q) => startsIn(pa, q) - startsIn(pa, p) || val(q) - val(p));
  const tag = p => (p.fill ? '<span class="badge b-wv" title="Open roster spot: assumed pickup of the best free agent once adds reset">PICKUP</span>' : inIds.has(p.id) ? '<span class="badge b-up">NEW</span>' : '');
  const rows = [
    ...stay.map(p => `<tr class="${inIds.has(p.id) ? 'incoming' : ''}"><td>${pCell(p, tag(p))}</td><td class="num">${f1(val(p))}</td><td class="num"><b>${startsIn(pa, p)}</b><small class="muted">/${gamesLeft(p)}</small></td>${sps.map(sp => cell(p, sp, pa)).join('')}</tr>`),
    ...outPlayers.map(p => `<tr class="gone"><td>${pCell(p, '<span class="badge b-gone">GONE</span>')}</td><td class="num">${f1(val(p))}</td><td class="num">${startsIn(pb, p)}<small class="muted">/${gamesLeft(p)}</small></td>${sps.map(sp => cell(p, sp, pb)).join('')}</tr>`),
  ].join('');
  const dA = Object.fromEntries(x.a.days.map(d => [d.sp, d])), dB = Object.fromEntries(x.b.days.map(d => [d.sp, d]));
  const foot = sps.map(sp => {
    const a = dA[sp], z = dB[sp];
    if (!a || !z) return '<td class="day"></td>';
    const dl = a.starters.length - z.starters.length;
    return `<td class="day"><span class="cnt ${a.open ? 'under' : ''}" title="Starters: ${z.starters.length} before, ${a.starters.length} after (of ${m.starters} slots)">${z.starters.length}→${a.starters.length}</span>${dl ? `<br><span class="small ${dl > 0 ? 'up' : 'down'}">${signed(dl)}</span>` : ''}</td>`;
  }).join('');
  const nav = weeks.map(id => `<button class="chip ${id === wk ? 'on' : ''}" data-act="twk" data-p="${id}">${wkName(id)}</button>`).join('');
  return `<div class="rk-label" style="margin-top:16px">Your lineup before → after${f ? ' <span class="muted">(your focus weeks)</span>' : ''}</div>
    ${summary}
    <div class="chips" style="margin:12px 0 8px">${nav}<span class="muted small" style="margin-left:6px">${A.periodRange(m, wk)}${wk === m.currentPeriod ? ' · remaining days' : ''}</span></div>
    <div class="scrollx"><table class="tlineup">
      <thead><tr><th>Player</th><th class="num">Proj/G</th><th class="num" title="Games he starts that week / games on his schedule">Starts</th>${dayHead}</tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="3" class="num">Starters, before → after</td>${foot}</tr></tfoot>
    </table></div>
    <p class="muted small"><span class="key st">Outlined</span> = starts in your best lineup after the trade, <span class="key bn">faded</span> = sits (lineup full), <span class="key inj">red</span> = injured. NEW = coming in; GONE = leaving (their games shown as they'd have been for you). Red count = an empty slot that night.</p>`;
}
const daysLeftOf = id => A.daysLeft(state.model, id);

function vTrade() {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const tr = state.trade;
  if (state.scan?.key !== scanKey()) setTimeout(() => runTradeScan(), 0);
  const others = m.teams.filter(t => t.id !== an.my.id);
  if (!others.some(t => t.id === tr.partner)) { tr.partner = others[0]?.id ?? null; tr.get = []; }
  const partner = m.teams.find(t => t.id === tr.partner);
  const mine = an.my.roster, theirs = partner?.roster || [];
  const give = mine.filter(p => tr.give.includes(p.id)), get = theirs.filter(p => tr.get.includes(p.id));
  const pick = (list, side) => list.slice().sort((a, b2) => val(b2) - val(a)).map(p => {
    const on = tr[side].includes(p.id);
    return `<label class="tp ${on ? 'on' : ''}"><input type="checkbox" data-trade="${side}" value="${p.id}" ${on ? 'checked' : ''}>${pCell(p)}<span class="num">${f1(val(p))}</span></label>`;
  }).join('');
  let result = '<p class="muted">Pick players on both sides, or open one of the trade ideas above.</p>';
  if (give.length || get.length) {
    const a = A.tradeImpact(m, an.my, give, get, b, true);
    const z = partner ? A.tradeImpact(m, partner, get, give, b, false) : null;
    const d = (x, y) => { const v = y - x; return `<span class="${v > 0.5 ? 'up' : v < -0.5 ? 'down' : 'muted'}">${signed(v)}</span>`; };
    // Trade value excludes any free agent a team picks up (it could add them anyway).
    const net = (r, k) => r.after[k] - r.before[k] - r.fa[k];
    const row = (label, k) => `<tr><td>${label}</td><td class="num">${d(0, net(a, k))}</td>${z ? `<td class="num">${d(0, net(z, k))}</td>` : ''}</tr>`;
    const verdict = net(a, 'ros') + net(a, 'po');
    const theirs2 = z ? net(z, 'ros') + net(z, 'po') : 0;
    const faNote = [...(a.adds.length ? [`${esc(an.my.name)}'s pickup of ${a.adds.map(p => esc(p.name)).join(', ')} is worth ${signed(a.fa.ros + a.fa.po)} on its own`] : []),
      ...(z && z.adds.length ? [`${esc(partner.name)}'s pickup of ${z.adds.map(p => esc(p.name)).join(', ')} is worth ${signed(z.fa.ros + z.fa.po)} on its own`] : [])];
    const drops = [...a.drops.map(p => `${esc(an.my.name)} drops ${esc(p.name)}`), ...(z ? z.drops.map(p => `${esc(partner.name)} drops ${esc(p.name)}`) : []),
      ...a.adds.map(p => `${esc(an.my.name)} picks up free agent ${esc(p.name)}`), ...(z ? z.adds.map(p => `${esc(partner.name)} picks up free agent ${esc(p.name)}`) : [])];
    const vGive = give.reduce((s2, p) => s2 + val(p), 0), vGet = get.reduce((s2, p) => s2 + val(p), 0);
    const mv = p => A.marketValue(m, p, b);
    const mGive = give.reduce((s2, p) => s2 + mv(p), 0) + (z ? z.adds.reduce((s2, p) => s2 + mv(p), 0) : 0);
    const mGet = get.reduce((s2, p) => s2 + mv(p), 0) + a.adds.reduce((s2, p) => s2 + mv(p), 0);
    const ratio = mGet ? mGive / mGet : 1;
    const odds = ratio >= 0.97 ? ['likely', 'up', 'they get as much name value as they give'] : ratio >= 0.88 ? ['possible', 'muted', 'close on name value, expect a counter'] : ['unlikely', 'down', 'they give up a bigger name than they get'];
    // Focus matchups: win chance in each before and after (the partner's roster changes
    // too, which matters when you play them in one of those weeks).
    let focusBlock = '', fWins = null, otherWks = 0;
    if (focusLeft()) {
      // The same trade on your whole season: the difference is what it does to the weeks
      // outside your focus, which don't count.
      const all = A.tradeImpact(m, an.my, give, get, b, true, false);
      otherWks = net(all, 'ros') + net(all, 'po') - (net(a, 'ros') + net(a, 'po'));
      const rosters = { [an.my.id]: a.roster, ...(z ? { [partner.id]: z.roster } : {}) };
      const was = A.focusOdds(m, an.my.id, b), now = A.focusOdds(m, an.my.id, b, rosters);
      const wp = x => (x.opp ? pct(x.winProb) : '–');
      const cls = (x, y) => (!y.opp ? '' : y.winProb - x.winProb > 0.005 ? 'up' : y.winProb - x.winProb < -0.005 ? 'down' : 'muted');
      const proj = x => `${f0(x.myProj)}${x.opp ? '–' + f0(x.oppProj) : ''}`;
      const trs = was.map((x, i) => `<tr><td>${wkName(x.period)}${x.opp ? ` vs ${esc(x.opp.name)}${partner && x.opp.id === partner.id ? ' <span class="small muted">(trade partner)</span>' : ''}` : ''}</td>
          <td class="num">${proj(x)}</td><td class="num">${proj(now[i])}</td><td class="num">${wp(x)}</td><td class="num"><b class="${cls(x, now[i])}">${wp(now[i])}</b></td></tr>`).join('');
      const vs = was.filter(x => x.opp);
      if (vs.length) fWins = now.reduce((s2, x) => s2 + (x.winProb ?? 0), 0) - vs.reduce((s2, x) => s2 + x.winProb, 0);
      focusBlock = `<div class="rk-label" style="margin-top:14px">Your focus matchups</div>
        <div class="scrollx"><table class="impact"><thead><tr><th>Matchup</th><th class="num">Proj now</th><th class="num">After</th><th class="num">Win % now</th><th class="num">After</th></tr></thead><tbody>${trs}
        ${vs.length ? `<tr class="sum"><td>Expected wins</td><td></td><td></td><td class="num">${vs.reduce((s2, x) => s2 + x.winProb, 0).toFixed(2)}</td><td class="num">${now.reduce((s2, x) => s2 + (x.winProb ?? 0), 0).toFixed(2)}</td></tr>` : ''}</tbody></table></div>`;
    }
    const good = fWins != null && Math.abs(fWins) >= 0.005 ? fWins > 0 : verdict > 0;
    result = `<table class="impact"><thead><tr><th>Projected points</th><th class="num">${esc(an.my.name)}</th>${z ? `<th class="num">${esc(partner.name)}</th>` : ''}</tr></thead><tbody>
        ${row('This matchup', 'week')}${row('Rest of regular season', 'ros')}${playoffsOn() ? row('Fantasy playoffs', 'po') : `<tr><td>Fantasy playoffs</td><td class="num muted" colspan="${z ? 2 : 1}">not counted</td></tr>`}
        ${focusLeft() ? `<tr class="ignored"><td title="What the trade does to your weeks outside your focus matchups. They count for nothing, so this is left out of everything.">Your other weeks <span class="small">(don't count)</span></td><td class="num">${signed(otherWks)}</td>${z ? '<td class="num">–</td>' : ''}</tr>` : ''}
        <tr class="sum ${focusLeft() ? 'ignored' : ''}"><td ${focusLeft() ? 'title="Per game over the whole season: doesn’t matter for your focus weeks"' : ''}>Proj/G swapped</td><td class="num">${focusLeft() ? signed(vGet - vGive, 1) : d(vGive, vGet)}</td>${z ? `<td class="num">${focusLeft() ? signed(vGive - vGet, 1) : d(vGet, vGive)}</td>` : ''}</tr>
        <tr class="sum"><td title="Name + form: draft position, last season, ESPN projection and this season (free-agent fill-ins included)">Trade value swapped</td><td class="num">${d(mGive, mGet)}</td>${z ? `<td class="num">${d(mGet, mGive)}</td>` : ''}</tr>
      </tbody></table>
      ${focusBlock}
      ${z ? `<p class="small" style="margin:10px 0 0">Acceptance: <b class="${odds[1]}">${odds[0]}</b> <span class="muted">— ${odds[2]} (trade value ${f1(mGive)} for ${f1(mGet)}).</span></p>` : ''}
      <p class="verdict ${good ? 'up' : 'down'}">${good ? 'Good for' : 'Bad for'} ${esc(an.my.name)}: ${fWins != null ? `${signed(fWins, 2)} expected wins in your focus matchups (${signed(verdict)} projected points in them)` : `${signed(verdict)} projected points, ${horizon()}`}.</p><p class="muted small" style="margin-top:4px">${focusLeft() ? `Your column counts only your focus matchups${z ? `; ${esc(poss(partner.name))} covers the ${playoffsOn() ? 'rest of their season + playoffs' : 'rest of their regular season'}` : ''}.${otherWks < -10 ? ` You lose ${f0(-otherWks)} projected points in your other weeks, which is fine: they don't count.` : ''}` : `Bye weeks count for nothing on either side${playoffsOn() ? ' (a likely first-round playoff bye counts for little)' : ''}.`}
        ${z ? `<span class="muted">${esc(partner.name)}: ${signed(theirs2)}${verdict > 0 && theirs2 > 0 ? ' — good for both, easy sell.' : verdict > 0 && vGive >= vGet * 0.97 ? ' — looks fair to them on paper.' : ''}</span>` : ''}</p>
      ${drops.length ? `<p class="muted small">Roster spots: ${drops.join('; ')}. A team left a player short fills the spot with the best free agent for its lineup.</p>` : ''}
      ${faNote.length ? `<p class="muted small">${faNote.join('; ')}. That part isn't counted above, since it doesn't need the trade.</p>` : ''}
      ${vTradeLineup(a.roster, new Set([...get, ...a.adds].map(p => p.id)), [...give, ...a.drops], partner && z ? { [partner.id]: z.roster } : {})}`;
  }
  const bs = A.buySell(m, an.my.id, b);
  const bsRow = (x, act) => `<div class="pick">${pCell(x.p)}<div class="meta">${f1(x.p.stats.l15.avg)}<small> L15</small><br>${f1(x.p.stats.season.avg)}<small> season</small></div>
    <div class="gain ${x.d < 0 ? 'down' : ''}">${signed(x.d, 1)}</div>${act ? `<button class="btn mini" data-act="target" data-id="${x.p.id}" data-owner="${x.owner.id}">Target</button>` : ''}</div>`;
  return `${vFocusPlan()}${vFinder()}${vTradeIdeas()}
    <div class="grid2" id="analyzer">
      <section class="card"><h3>You give <span class="r">${esc(an.my.name)}</span></h3><div class="tlist">${pick(mine, 'give')}</div></section>
      <section class="card"><h3>You get <select class="tsel" data-act="partner">${others.map(t => `<option value="${t.id}" ${t.id === tr.partner ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>${partner ? `<span class="r"><button class="link" data-act="fteam" data-id="${partner.id}" title="Find the best deals with ${esc(partner.name)} in the trade finder">Find deals</button></span>` : ''}</h3><div class="tlist">${pick(theirs, 'get')}</div></section>
    </div>
    <section class="card"><h3>Trade analyzer <span class="r">${give.length || get.length ? '<button class="link" data-act="trade-clear">Clear</button>' : ''}</span></h3>${result}</section>
    <div class="grid2">${vTargets()}${vNeeds()}</div>
    <div class="grid2">
      <section class="card"><h3>Buy low <span class="r muted small">other teams' players in a slump (last 15 vs season)</span></h3>${bs.buy.map(x => bsRow(x, true)).join('') || '<p class="muted">Shows up after ~2 weeks of games.</p>'}</section>
      <section class="card"><h3>Sell high <span class="r muted small">your players above their norm</span></h3>${bs.sell.map(x => bsRow(x, false)).join('') || '<p class="muted">Nobody on your roster is running hot right now.</p>'}</section>
    </div>`;
}

function vRules() {
  const m = state.model;
  const scoring = (m.scoring || []).slice().sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
  const chips = scoring.map(x => `<span class="rule ${x.points < 0 ? 'neg' : ''}"><b>${esc(STAT_NAMES[x.statId] || 'Stat ' + x.statId)}</b>${x.points > 0 ? '+' : ''}${+x.points.toFixed(2)}</span>`).join('');
  const slotCounts = Object.entries(m.slotCounts || {}).filter(([, n]) => n > 0).map(([k, n]) => `${SLOT[k] || k}${n > 1 ? '×' + n : ''}`).join(', ');
  const po = A.playoffPeriods(m);
  const longWeeks = Object.keys(m.periods).map(Number).filter(id => id <= m.regularPeriods && (m.periods[id] || []).length > 7)
    .sort((a, b) => a - b).map(id => `Wk ${id} (${A.periodRange(m, id)})`);
  const rounds = po.map((id, i) => `<li><b>Round ${i + 1}</b> <span class="muted">${A.periodRange(m, id)} · ${(m.periods[id] || []).length} days</span></li>`).join('');
  return `<section class="card"><h3>League rules <span class="r muted small">what every projection here uses</span></h3>
    ${m.pointsEstimate ? `<p class="warnline">This league scores by categories (${esc(m.scoringType)}). Values below use ESPN's standard points scoring as an estimate.</p>` : ''}
    <div class="rk-label">Points per stat</div><div class="rules">${chips || '<span class="muted">No scoring found.</span>'}</div>
    <div class="facts">
      <div><span class="k">Starters / day</span><span class="v">${m.starters}</span></div>
      <div><span class="k">Regular season</span><span class="v">${m.regularPeriods} matchups</span></div>
      <div><span class="k">Playoff teams</span><span class="v">${m.playoffTeamCount}</span></div>
      <div><span class="k">Adds / matchup</span><span class="v">${m.acqLimit > 0 ? m.acqLimit : 'No limit'}</span></div>
    </div>
    <div class="rk-label">Lineup</div><p class="small" style="margin:0 0 10px">${esc(slotCounts) || '–'}</p>
    <div class="rk-label">Matchup calendar</div>
    <p class="small" style="margin:0 0 10px">This week: <b>${A.periodRange(m, m.currentPeriod)}</b>. ${longWeeks.length ? `Longer matchups: ${longWeeks.join(', ')}.` : 'Every regular-season matchup is one week.'}
      <span class="muted">Compare with ESPN's schedule page if anything looks off.</span></p>
    ${rounds ? `<div class="rk-label">Playoff rounds</div><ul class="rounds">${rounds}</ul>` : ''}
  </section>`;
}

function vMatchups() {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const me = an.my.id;
  const board = A.scoreboard(m, m.currentPeriod, b);
  const live = board.map(x => {
    const mine = x.home.id === me || x.away?.id === me;
    return `<div class="mrow ${mine ? 'me' : ''}">
      <button class="tlink l" data-view="${x.home.id}">${esc(x.home.name)}</button>
      <div class="sc"><b>${f0(x.homePts)}</b><small>proj ${f0(x.homeProj)}</small></div>
      <div class="wpm"><span>${x.away ? pct(x.winProb) : ''}</span><div class="bar"><i style="width:${(x.winProb * 100).toFixed(0)}%"></i></div><span>${x.away ? pct(1 - x.winProb) : ''}</span></div>
      <div class="sc r"><b>${x.away ? f0(x.awayPts) : '–'}</b><small>${x.away ? 'proj ' + f0(x.awayProj) : 'bye'}</small></div>
      ${x.away ? `<button class="tlink r" data-view="${x.away.id}">${esc(x.away.name)}</button>` : '<span class="muted r">Bye</span>'}
    </div>`;
  }).join('');

  const sched = A.teamSchedule(m, me, b);
  const future = sched.filter(x => !x.done && x.period <= m.regularPeriods);
  const expWins = future.reduce((a, x) => a + (x.winProb ?? 0), 0);
  const projW = an.my.wins + expWins, projL = an.my.losses + future.filter(x => x.opp).length - expWins;
  // Same games, each counted for whoever's favored (what the Win % column suggests).
  const favW = an.my.wins + future.filter(x => x.opp && x.winProb >= 0.5).length;
  const favL = an.my.losses + future.filter(x => x.opp && x.winProb < 0.5).length;
  const fOn = new Set(focusLeft() || []);
  const rows = sched.map(x => {
    const cur = x.period === m.currentPeriod;
    const po = x.period > m.regularPeriods;
    const can = !x.done && x.period >= m.currentPeriod && x.opp;
    const star = can ? `<button class="star ${fOn.has(x.period) ? 'on' : ''}" data-act="focus" data-p="${x.period}" title="${fOn.has(x.period) ? 'Remove from' : 'Add to'} your focus matchups" aria-label="${fOn.has(x.period) ? 'Remove' : 'Add'} week ${x.period} ${fOn.has(x.period) ? 'from' : 'to'} focus matchups">${fOn.has(x.period) ? '★' : '☆'}</button>` : '';
    const res = x.done
      ? `<span class="res ${x.won ? 'w' : x.tie ? '' : 'l'}">${x.won ? 'W' : x.tie ? 'T' : 'L'}</span> ${f0(x.myPts)}–${f0(x.oppPts)}`
      : `${f0(x.myProj)}–${f0(x.oppProj)}`;
    return `<tr class="${cur ? 'me' : ''} ${x.done ? 'done' : ''} ${fOn.has(x.period) ? 'focus' : ''}">
      <td class="starcell">${star}</td>
      <td class="muted">${po ? 'PO ' : 'Wk '}${x.period}<br><span class="small">${A.periodRange(m, x.period)}</span></td>
      <td>${x.opp ? `<button class="tlink" data-view="${x.opp.id}">${esc(x.opp.name)}</button><br><span class="small muted">${x.opp.wins}-${x.opp.losses}</span>` : '<span class="muted">Bye</span>'}</td>
      <td class="num">${res}${cur ? '<br><span class="small muted">live + proj</span>' : ''}</td>
      <td class="num">${x.done || x.winProb == null ? '' : `<b class="${x.winProb >= 0.5 ? 'up' : 'down'}">${pct(x.winProb)}</b>`}</td>
    </tr>`;
  }).join('');

  return `<section class="card"><h3>Week ${m.currentPeriod} scoreboard <span class="r muted small">${A.periodRange(m, m.currentPeriod)} · live score + projected final <button class="link" data-act="recap">Copy recap</button></span></h3>
      <div class="board-list">${live || '<p class="muted">No matchups this week.</p>'}</div></section>
    ${vRooting()}
    ${vMatchupDays()}
    ${vMatter()}
    ${vBreakdown()}
    ${vFocus(sched)}
    <section class="card"><h3>${esc(an.my.name)} · schedule & predictions <span class="r muted small"><span title="Expected record: your wins so far plus the win chances of the games left added up (a 90% game counts 0.9 wins), so a few upsets are built in">projected record <b>${Math.round(projW)}-${Math.round(projL)}</b></span> · <span title="Every game left counted for whoever's favored (Win % of 50 or more): the best-case read of the Win % column">${favW}-${favL} if every favorite wins</span></span></h3>
      <div class="scrollx"><table><thead><tr><th class="starcell" title="Focus: star the matchups you care about">★</th><th>Week</th><th>Opponent</th><th class="num">Score / Proj</th><th class="num">Win %</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">No schedule yet.</td></tr>'}</tbody></table></div>
      <p class="muted small">Future weeks are projected with each team's current roster and NBA schedule, using ${esc(A.BASIS[state.settings.basis])} values and this league's scoring. A team with an open roster spot is assumed to pick up the best free agent once adds reset next week. Projected record adds up the win chances (a 90% game counts 0.9 wins), so it builds in a few upsets; "if every favorite wins" counts each game for the favorite.</p></section>`;
}

// Focus matchups: pick the games you care about (by week, by opponent, or a quick pick).
function vFocus(sched) {
  const { an, model: m } = state;
  const on = new Set(focusList());
  const left = focusLeft();
  const games = sched.filter(x => !x.done && x.opp && x.period >= m.currentPeriod);
  const reg = games.filter(x => x.period <= m.regularPeriods);
  // Opponents, worst record first, with the weeks you still play them.
  const opps = new Map();
  for (const x of reg) {
    const o = opps.get(x.opp.id) || { t: x.opp, ps: [] };
    o.ps.push(x.period);
    opps.set(x.opp.id, o);
  }
  const winPct = t => (t.wins + 0.5 * (t.ties || 0)) / Math.max(1, t.wins + t.losses + (t.ties || 0));
  const oppChips = [...opps.values()].sort((a, b) => winPct(a.t) - winPct(b.t) || a.t.name.localeCompare(b.t.name)).map(o => {
    const all = o.ps.every(p => on.has(p));
    return `<button class="chip fchip ${all ? 'on' : ''}" data-act="focus-opp" data-ps="${o.ps.join(',')}" title="${all ? 'Stop focusing on' : 'Focus on'} every game left against ${esc(o.t.name)}">${esc(o.t.name)}<span>${o.t.wins}-${o.t.losses} · ${o.ps.map(wkName).join(', ')}</span></button>`;
  }).join('');
  const best = reg.slice().sort((a, b) => b.winProb - a.winProb).slice(0, 3).map(x => x.period).sort((a, b) => a - b);
  const toss = reg.filter(x => x.winProb >= 0.35 && x.winProb <= 0.65).map(x => x.period);
  const rounds = playoffsOn() ? A.playoffPeriods(m).filter(id => id >= m.currentPeriod) : [];
  const quick = [
    best.length ? `<button class="chip fchip" data-act="focus-set" data-ps="${best.join(',')}" title="The ${best.length} games left with your highest win chance: ${best.map(wkName).join(', ')}">Your ${best.length} best shots<span>${best.map(wkName).join(', ')}</span></button>` : '',
    toss.length ? `<button class="chip fchip" data-act="focus-set" data-ps="${toss.join(',')}" title="Games left you win 35–65% of the time: where points swing results most">Toss-ups<span>${toss.length} game${toss.length > 1 ? 's' : ''} at 35–65%</span></button>` : '',
    rounds.length ? `<button class="chip fchip" data-act="focus-set" data-ps="${rounds.join(',')}" title="Only the fantasy playoffs count: for a team that's in, or as good as in">Playoffs only<span>${rounds.length} round${rounds.length > 1 ? 's' : ''}</span></button>` : '',
    ...rounds.map((id, i) => `<button class="chip fchip ${on.has(id) ? 'on' : ''}" data-act="focus" data-p="${id}" title="${on.has(id) ? 'Remove' : 'Add'} playoff round ${i + 1}">Playoffs Rd ${i + 1}<span>${A.periodRange(m, id)}</span></button>`),
  ].filter(Boolean).join('');
  let top;
  if (left) {
    const odds = A.focusOdds(m, an.my.id, state.settings.basis);
    const vs = odds.filter(x => x.opp);
    const expW = vs.reduce((a, x) => a + x.winProb, 0);
    const trs = odds.map(x => `<tr><td>${wkName(x.period)}<br><span class="small muted">${A.periodRange(m, x.period)}</span></td>
        <td>${x.opp ? `<button class="tlink" data-view="${x.opp.id}">${esc(x.opp.name)}</button><br><span class="small muted">${x.opp.wins}-${x.opp.losses}</span>` : '<span class="muted">opponent not set yet</span>'}</td>
        <td class="num">${f0(x.myProj)}${x.opp ? '–' + f0(x.oppProj) : ''}</td>
        <td class="num">${x.opp ? `<b class="${x.winProb >= 0.5 ? 'up' : 'down'}">${pct(x.winProb)}</b>` : '–'}</td>
        <td class="num"><button class="link" data-act="focus" data-p="${x.period}">Remove</button></td></tr>`).join('');
    top = `<p class="callout">Playing for <b>${odds.length} matchup${odds.length > 1 ? 's' : ''}</b>${vs.length ? `: about <b>${f1(expW)} wins</b> expected out of ${vs.length}` : ''}. Trades, trade ideas, waiver pickups (ROS +), player worth and the Slate now count only these weeks. Every other week counts for nothing, like a bye.</p>
      <div class="scrollx"><table><thead><tr><th>Week</th><th>Opponent</th><th class="num">Proj</th><th class="num">Win %</th><th></th></tr></thead><tbody>${trs}</tbody></table></div>`;
  } else {
    top = `<p class="small" style="margin:0 0 12px">Only care about a few games, like the ones against the other weak teams? Pick them here or star weeks in the schedule below. Trades, trade ideas, waiver pickups, player worth and the Slate will then count only those weeks, and every other week counts for nothing, like a bye.${on.size ? ' <span class="muted">Your earlier picks are all played, so every week counts again.</span>' : ''}</p>`;
  }
  return `<section class="card" id="focus"><h3>Focus matchups <span class="r muted small">${left ? `<button class="link" data-act="fplan">Who to trade away</button> · <button class="link" data-act="focus-clear">Turn off</button>` : 'play for the games you care about'}</span></h3>
    ${top}
    ${oppChips ? `<div class="rk-label">Every game left against</div><div class="chips">${oppChips}</div>` : ''}
    ${quick ? `<div class="rk-label">Quick picks</div><div class="chips">${quick}</div>` : ''}
  </section>`;
}

// Where a projection comes from: every player's projected starts and points for a week.
function vBreakdown() {
  const { an, model: m } = state;
  const b = state.settings.basis;
  const sched = A.teamSchedule(m, an.my.id, b);
  const periods = sched.map(x => x.period);
  if (!periods.length) return '';
  let period = state.boardPeriod ?? m.currentPeriod;
  if (!periods.includes(period)) period = periods.reduce((a, c) => (Math.abs(c - m.currentPeriod) < Math.abs(a - m.currentPeriod) ? c : a));
  const i = periods.indexOf(period), g = sched[i];
  const prev = periods[i - 1], next = periods[i + 1];
  const nav = `<span class="wknav">
      <button class="arrow" data-act="wk" data-p="${prev ?? ''}" ${prev == null ? 'disabled' : ''} aria-label="Previous week">‹</button>
      <span>Week ${period}</span>
      <button class="arrow" data-act="wk" data-p="${next ?? ''}" ${next == null ? 'disabled' : ''} aria-label="Next week">›</button></span>`;
  const head = `<h3>Projection breakdown ${nav}<span class="r muted small">${A.periodRange(m, period)}${period === m.currentPeriod ? ' · remaining days only' : ''}</span></h3>`;
  if (period < m.currentPeriod) return `<section class="card">${head}<p class="muted">Week ${period} is final: ${f0(g.myPts)}–${f0(g.oppPts)} ${g.won ? 'win' : g.tie ? 'tie' : 'loss'}.</p></section>`;
  const side = (team, pts) => {
    const bd = A.breakdown(m, team, period, b);
    const rows = bd.rows.filter(r => r.avail || r.out || r.g).map(r => {
      const notes = [];
      if (r.bench) notes.push(`<span class="muted">sits ${r.bench}</span>`);
      if (r.out) notes.push(`<span class="down" title="${esc(A.returnLabel(r.p))}">out ${r.out}</span>`);
      if (r.p.fill) notes.push('<span class="muted" title="Open roster spot: assumed pickup of the best free agent once adds reset">assumed pickup</span>');
      return `<tr class="${r.g ? '' : 'dim'}"><td>${pCell(r.p)}</td><td class="num">${r.g}<small class="muted">/${r.avail + r.out}</small></td><td class="small">${notes.join(' · ')}</td><td class="num"><b>${f0(r.pts)}</b></td></tr>`;
    }).join('');
    const idle = bd.rows.filter(r => !r.avail && !r.out && !r.g).map(r => esc(r.p.name)).join(', ');
    return `<div><div class="bd-head"><b>${esc(team.name)}</b><span>${pts ? `${f0(pts)} + ` : ''}<b>${f0(bd.total)}</b> = ${f0(pts + bd.total)}</span></div>
      <table class="bd"><thead><tr><th>Player</th><th class="num" title="Projected games started / games on the schedule">Starts</th><th></th><th class="num">Pts</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">No games left.</td></tr>'}</tbody></table>
      ${idle ? `<p class="muted small">No games: ${idle}</p>` : ''}</div>`;
  };
  if (!g?.opp) return `<section class="card">${head}<p class="muted">Bye week.</p></section>`;
  const live = period === m.currentPeriod;
  return `<section class="card">${head}<div class="grid2 bdgrid">${side(an.my, live ? g.myPts : 0)}${side(g.opp, live ? g.oppPts : 0)}</div>
    <p class="muted small">Starts = games each player is projected to start in the best daily lineup, out of games on their schedule. "Sits" = games lost to a full lineup; "out" = games missed while injured (counted only from ESPN's expected return date).</p></section>`;
}

function recapText() {
  const m = state.model, b = state.settings.basis;
  const lines = [`${m.name} · Week ${m.currentPeriod} (${A.periodRange(m, m.currentPeriod)})`];
  for (const x of A.scoreboard(m, m.currentPeriod, b)) {
    if (!x.away) { lines.push(`${x.home.name}: bye`); continue; }
    lines.push(`${x.home.name} ${f0(x.homePts)} – ${f0(x.awayPts)} ${x.away.name}  (proj ${f0(x.homeProj)}–${f0(x.awayProj)}, ${pct(x.winProb)} / ${pct(1 - x.winProb)})`);
  }
  lines.push('— via LinedUpBetter');
  return lines.join('\n');
}

// ---- Who to root for this week, in the matchups you're not in
function vRooting() {
  const { an, model: m } = state;
  const g = memo('root', () => A.rootingGuide(m, state.settings.basis, an.my.id));
  if (!g) return '';
  const seed = g.metric === 'seed';
  const what = { playoff: 'playoff odds', bye: 'first-round bye odds', seed: 'average finish' }[g.metric];
  const show = x => (seed ? f1(x) : podds(x));
  const small = x => x.swing < (seed ? 0.05 : 0.005);
  const amt = x => (seed ? `+${x.swing.toFixed(1)}` : `+${(x.swing * 100).toFixed(x.swing < 0.1 ? 1 : 0)}%`);
  const rows = g.games.map(x => {
    const lose = x.root === x.home ? x.away : x.home, p = x.root === x.home ? x.wp : 1 - x.wp, flat = !x.mine && small(x);
    return `<div class="root ${x.mine ? 'mine' : ''} ${flat ? 'flat' : ''}">
      <span class="tag-root">${x.mine ? 'You' : flat ? 'Either' : 'Root'}</span>
      <div><button class="tlink" data-view="${x.root.id}"><b>${esc(x.root.name)}</b></button> <span class="muted">over</span> <button class="tlink" data-view="${lose.id}">${esc(lose.name)}</button><br><span class="small muted">${pct(p)} chance right now</span></div>
      <div class="root-v">${flat ? '<span class="muted small">barely matters</span>' : `<b>${amt(x)}</b><span class="small muted">${seed ? 'spots higher' : what}</span>`}</div></div>`;
  }).join('');
  // Worst case, now and best case on one scale.
  const lo = seed ? 1 : 0, hi = seed ? m.teams.length : 1, at = x => { const v = (x - lo) / (hi - lo) * 100; return Math.max(0, Math.min(100, seed ? 100 - v : v)); };
  const a = at(g.worst), b = at(g.best), n = at(g.now);
  return `<section class="card" id="rooting"><h3>Who to root for <span class="r muted small">this week's results that help ${esc(an.my.name)}</span></h3>
    <div class="rr"><div class="rr-bar"><i style="left:${a.toFixed(1)}%;width:${Math.max(0.5, b - a).toFixed(1)}%"></i><u style="left:${n.toFixed(1)}%"></u></div>
      <div class="rr-l"><span>Everything goes wrong <b class="down">${show(g.worst)}</b></span><span>${what} now <b>${show(g.now)}</b></span><span>Everything goes your way <b class="up">${show(g.best)}</b></span></div></div>
    ${rows}
    <p class="muted small" style="margin-bottom:0">Each number is how much ${seed ? 'higher you finish on average' : `better your ${what} are`} if that team wins instead of losing, with everything else the same, over 4,000 simulated seasons.${g.metric === 'bye' ? ' This week can’t move your playoff odds much, so this looks at the bye.' : seed ? ' This week can’t move your playoff odds much, so this looks at where you finish.' : ''}</p></section>`;
}

// ---- Matchups that matter (leverage) + who to stream for them
const myFAs = () => state.model.freeAgents.filter(p => !isBanned(p.id));
function vMatter() {
  const { an, model: m } = state;
  const list = memo('matter', () => A.matchupsThatMatter(m, an.my, state.settings.basis, myFAs()));
  if (!list.length) return '';
  const rows = list.map(x => `<div class="matter">
      <div class="mt-week"><b>Wk ${x.period}</b><span class="muted small">${A.periodRange(m, x.period)}</span></div>
      <div class="mt-opp">vs <button class="tlink" data-view="${x.opp.id}">${esc(x.opp.name)}</button><br><span class="small muted">win chance ${pct(x.wp)}</span></div>
      <div class="mt-swing"><b>${signed(x.swing * 100)}%</b><span class="small muted">playoff odds: ${Math.round(x.ifWin * 100)}% if you win, ${Math.round(x.ifLoss * 100)}% if you lose</span></div>
      <div class="mt-stream">${x.stream ? `<span class="small muted">stream</span> ${pCell(x.stream.fa)}<span class="small"><span class="up">${signed(x.stream.gain)}</span> · ${x.stream.games} g · for ${esc(x.stream.drop.name)}</span>` : '<span class="muted small">no stream beats your roster</span>'}</div>
    </div>`).join('');
  return `<section class="card"><h3>Matchups that matter <span class="r muted small">your remaining matchups that swing your playoff odds most · <button class="link" data-act="focus-set" data-ps="${list.map(x => x.period).join(',')}" title="Make these your focus matchups">Focus on these</button></span></h3>${rows}
    <p class="muted small">From 3,000 simulated seasons: how often you make the playoffs after winning vs losing each matchup. Stream = the free agent who'd add the most that week, and who they'd replace.</p></section>`;
}

// ---- Weekly slate
function vSlate() {
  const { an, model: m } = state;
  const sched = A.teamSchedule(m, an.my.id, state.settings.basis).map(x => x.period).filter(p => p >= m.currentPeriod);
  const periods = sched.length ? sched : [m.currentPeriod];
  let period = state.slatePeriod ?? m.currentPeriod;
  if (!periods.includes(period)) period = periods[0];
  const i = periods.indexOf(period), prev = periods[i - 1], next = periods[i + 1];
  const s = memo(`slate:${period}`, () => A.weeklySlate(m, an.my, period, state.settings.basis, myFAs()));
  const nav = `<span class="wknav">
      <button class="arrow" data-act="slwk" data-p="${prev ?? ''}" ${prev == null ? 'disabled' : ''} aria-label="Previous slate week">‹</button>
      <span>Week ${period}${focusLeft()?.includes(period) ? ' <span class="star on" title="One of your focus matchups">★</span>' : ''}</span>
      <button class="arrow" data-act="slwk" data-p="${next ?? ''}" ${next == null ? 'disabled' : ''} aria-label="Next slate week">›</button></span>`;
  const maxNba = 15;
  const days = s.perDay.map(d => {
    const date = A.spDate(m, d.sp);
    const tag = d.nba <= 5 ? '<span class="nite light">light night</span>' : d.nba >= 11 ? '<span class="nite heavy">heavy night</span>' : '';
    const best = d.adds[0];
    const alts = d.adds.slice(1).map(x => `<button class="chip altadd" data-player="${x.fa.id}" title="${esc(x.fa.name)} · ${signed(x.gain)} · ${x.left} of ${x.week} left">${esc(x.fa.name)} <span class="up">${signed(x.gain)}</span></button>`).join('');
    return `<div class="sday ${d.past ? 'past' : ''} ${d.sp === m.currentSP ? 'today' : ''}">
      <div class="sd-date"><b>${A.fmtDow(date)}</b><span>${A.fmtMD(date)}</span></div>
      <div class="sd-nba"><div class="nbabar"><i style="width:${(d.nba / maxNba * 100).toFixed(0)}%"></i></div><span>${d.nba} of ${maxNba} games ${tag}</span></div>
      <div class="sd-vs">${d.past || !d.mine ? '<span class="muted small">played</span>' : `<b>${d.mine.starters.length}</b> <span class="muted">v</span> ${d.theirs ? d.theirs.starters.length : '–'}<span class="small muted"> starts</span>${d.mine.open ? `<br><span class="dopen" title="Empty lineup slots">${d.mine.open} open</span>` : ''}`}</div>
      <div class="sd-add">${d.past ? '' : best ? `<span class="small muted">spend an add here</span>
          <div class="addline">${pCell(best.fa)}<span class="small">${best.left} of ${best.week} left${best.b2b ? ' · B2B' : ''} · drop ${esc(best.drop.name)}</span><b class="up">${signed(best.gain)}</b></div>
          ${alts ? `<div class="alts"><span class="small muted">if not them</span>${alts}</div>` : ''}`
        : `<span class="muted small">${s.off ? 'week doesn’t count' : 'no add beats your roster'}</span>`}</div>
    </div>`;
  }).join('');
  const groups = s.groups.map(g => `<div class="tgroup"><b>${g.games}</b><div class="tlist2">${g.teams.map(t => `<span class="tm" title="${t.b2b ? t.b2b + ' back-to-back' + (t.b2b > 1 ? 's' : '') : ''}">${esc(t.abbrev)}${t.b2b ? '<sup>B2B</sup>' : ''}</span>`).join('')}</div></div>`).join('');
  return `<section class="card"><h3>The weekly slate ${nav}<span class="r muted small">${A.periodRange(m, period)}${s.opp ? ` · vs <button class="tlink" data-view="${s.opp.id}">${esc(s.opp.name)}</button>` : ''}</span></h3>
      <div class="slate-top"><div><span class="k">Games ${period === m.currentPeriod ? 'left' : 'this week'}</span><span class="v">${s.myGames} <small>you</small></span></div><div class="vsx">vs</div><div><span class="k">&nbsp;</span><span class="v">${s.oppGames ?? '–'} <small>opp</small></span></div></div>
      ${s.off ? `<p class="warnline"><b>${esc(s.off.title)}:</b> ${esc(s.off.detail)}</p>` : ''}
      <div class="sdays">${days}</div>
      <p class="muted small">Starts = games your best lineup uses each night (open = empty slots to stream into). Spend an add here = the free agent who adds the most from that night to the end of the week, replacing one of your three least useful players. Banned players are never suggested.</p></section>
    ${vNbaWeek(s, groups)}`;
}

// Every NBA team's games in the slate week, night by night: opponent, home or away,
// back-to-backs, and which of your (and your opponent's) players are on each team.
// Nights you have empty lineup slots are highlighted: a team playing then is where a
// streamer would actually start.
function vNbaWeek(s, groups) {
  const { an, model: m } = state;
  const sort = state.nbaSort || 'games';
  const days = s.days;
  const live = sp => s.left.includes(sp);
  const open = Object.fromEntries(s.perDay.map(d => [d.sp, !d.past && d.mine ? d.mine.open : 0]));
  const nba = Object.fromEntries(s.perDay.map(d => [d.sp, d.nba]));
  const names = team => { const by = {}; for (const p of team?.roster || []) (by[p.proTeamId] ||= []).push(p.name.split(' ').slice(-1)[0]); return by; };
  const mine = names(an.my), theirs = names(s.opp);
  const rows = Object.entries(m.proTeams).filter(([, t]) => t.abbrev && Object.keys(t.games || {}).length).map(([id, t]) => {
    const g = days.filter(sp => t.games[sp]);
    return { id: +id, t, games: g.length, left: g.filter(live).length, b2b: g.filter(sp => t.games[sp - 1]).length, openG: g.filter(sp => live(sp) && open[sp] > 0).length };
  });
  const key = { games: r => r.games * 100 + r.left * 10 + r.openG, left: r => r.left * 100 + r.openG * 10 + r.games, open: r => r.openG * 100 + r.left * 10 + r.games }[sort] || (r => r.games);
  rows.sort((a, b) => key(b) - key(a) || a.t.abbrev.localeCompare(b.t.abbrev));
  const head = days.map(sp => {
    const d = A.spDate(m, sp), n = nba[sp];
    return `<th class="day ${sp === m.currentSP ? 'today' : !live(sp) ? 'past' : ''}" title="${n} NBA games${n <= 5 ? ' (light night)' : ''}${open[sp] ? ` · you have ${open[sp]} empty lineup slot${open[sp] > 1 ? 's' : ''}` : ''}">${A.fmtDow(d)}<br>${d.getDate()}<br><span class="small ${n <= 5 ? 'up' : 'muted'}">${n}g</span>${open[sp] ? `<span class="openmark">${open[sp]}</span>` : ''}</th>`;
  }).join('');
  const cell = (t, sp) => {
    const g = t.games[sp];
    if (!g) return `<td class="day ${live(sp) ? '' : 'past'}"></td>`;
    const opp = m.proTeams[g.opp]?.abbrev || PRO_ABBR[g.opp] || '';
    const b2b = !!t.games[sp - 1], fill = live(sp) && open[sp] > 0;
    return `<td class="day ${live(sp) ? '' : 'past'}"><span class="gm ${g.home ? 'home' : ''} ${b2b ? 'b2b' : ''} ${fill ? 'fill' : ''}" title="${g.home ? 'vs' : '@'} ${esc(opp)}${oppTip(g.opp)}${fill ? ' · a night you have an empty lineup slot' : ''}${b2b ? ' · back-to-back' : ''}">${g.home ? '' : '@'}${esc(opp)}</span></td>`;
  };
  const body = rows.map(r => `<tr class="${mine[r.id] ? 'mine' : ''}">
      <td><b>${esc(r.t.abbrev)}</b> <span class="small muted">${esc(r.t.name || '')}</span></td>
      <td class="num"><b>${r.games}</b></td><td class="num">${r.left}</td>
      <td class="num ${r.openG ? 'up' : 'muted'}">${r.openG}</td><td class="num ${r.b2b ? 'warn' : 'muted'}">${r.b2b || '–'}</td>
      ${days.map(sp => cell(r.t, sp)).join('')}
      <td class="small">${esc((mine[r.id] || []).join(', '))}</td>${s.opp ? `<td class="small muted">${esc((theirs[r.id] || []).join(', '))}</td>` : ''}</tr>`).join('');
  const chip = (v, label) => `<button class="chip ${sort === v ? 'on' : ''}" data-act="nbasort" data-v="${v}">${label}</button>`;
  return `<section class="card" id="nbaweek"><h3>NBA schedule <span class="r muted small">every team, night by night · ${A.periodRange(m, s.period)}</span></h3>
    <div class="tgroups" style="margin-bottom:14px">${groups}</div>
    <div class="chips">${chip('games', 'Most games')}${chip('left', 'Most games left')}${chip('open', 'Most on your empty nights')}</div>
    <div class="scrollx"><table class="nbaweek"><thead><tr><th>Team</th><th class="num" title="Games this week">G</th><th class="num" title="Games still to play this week">Left</th><th class="num" title="Games left on nights you have an empty lineup slot">Empty nights</th><th class="num" title="Back-to-backs">B2B</th>${head}<th>Your players</th>${s.opp ? `<th>${esc(s.opp.name)}</th>` : ''}</tr></thead>
      <tbody>${body}</tbody></table></div>
    <p class="muted small">Top: teams grouped by games this week (B2B = back-to-back). In the grid, a highlighted game is on a night you have an empty lineup slot, so a player from that team would start for you; the red number under a day is how many slots are empty. Under each day: NBA games that night (light nights in green, when fewer of your players play). Dot = back-to-back, @ = road game.</p>
  </section>`;
}

// ---- Injury report
function vInjuries() {
  const { an, model: m } = state;
  const rows = memo('injuries', () => A.injuryReport(m, an.my, state.settings.basis));
  const oppId = an.matchup && !an.matchup.bye ? an.matchup.opp.id : null;
  const group = (title, list) => !list.length ? '' : `<section class="card"><h3>${title} <span class="r muted small">${list.length}</span></h3>
    <div class="scrollx"><table class="injt"><thead><tr><th>Player</th><th>Team</th><th>Status</th><th class="num" title="Games missed of games left this season">Misses</th><th>Who benefits</th></tr></thead><tbody>
    ${list.map(r => `<tr><td>${pCell(r.p)}</td>
      <td>${r.owner ? `<button class="tlink" data-view="${r.owner.id}">${esc(r.owner.name)}</button>` : '<span class="badge b-wv">FREE AGENT</span>'}</td>
      <td class="small">${r.p.injCall ? `<span class="up">Your call: ${esc(callText(r.p))}</span><br><span class="muted">ESPN: ${esc(espnText(r.p))}</span>` : esc([r.p.injuryType, A.isOut(r.p) ? A.returnLabel(r.p) : 'Day-to-day'].filter(Boolean).join(' · '))}</td>
      <td class="num">${A.isOut(r.p) ? `${r.missed}<small class="muted">/${r.sched}</small>` : '<span class="muted">–</span>'}</td>
      <td class="benef">${r.beneficiaries.length ? `<span class="small up">+${Math.round(r.bump * 100)}%</span> ${r.beneficiaries.map(b => `<button class="chip benchip ${b.owner ? '' : 'fa'}" data-player="${b.q.id}" title="${b.owner ? esc(b.owner.name) : 'Free agent: pickup idea'}">${esc(b.q.name)}${b.owner ? '' : ' <span>FA</span>'}</button>`).join('')}` : '<span class="muted small">–</span>'}</td></tr>`).join('')}
    </tbody></table></div></section>`;
  // Free agents who gain most from injuries: pickup ideas.
  const pick = new Map();
  for (const r of rows) for (const b of r.beneficiaries) if (!b.owner && !isBanned(b.q.id)) {
    const x = pick.get(b.q.id) || { q: b.q, gain: 0, because: [] };
    x.gain += b.gain; x.because.push(r.p.name);
    pick.set(b.q.id, x);
  }
  const picks = [...pick.values()].sort((a, b) => b.gain - a.gain).slice(0, 6);
  const calls = [...state.index.values()].map(x => x.p).filter(p => p.injCall);
  const callCard = calls.length ? `<section class="card"><h3>Your injury calls <span class="r muted small"><button class="link" data-act="injclear">Use ESPN's for all</button></span></h3>
      ${calls.map(p => `<div class="pick">${pCell(p)}<div class="meta"><span class="up">${esc(callText(p))}</span><br><small class="muted">ESPN: ${esc(espnText(p))}</small></div><button class="btn mini" data-player="${p.id}">Change</button></div>`).join('')}
      <p class="muted small">These replace ESPN's injury info everywhere. Set one from any player's panel (Injury timeline).</p></section>` : '';
  return `${callCard}${picks.length ? `<section class="card"><h3>Injury pickups <span class="r muted small">free agents whose role grows while a teammate is out</span></h3>
      ${picks.map(x => `<div class="pick">${pCell(x.q)}<div class="meta">${f1(val(x.q))}<small> proj/G</small><br><small>with ${esc(x.because.slice(0, 2).join(' & '))} out</small></div><div class="gain">+${f1(x.gain)}</div>${xBtn(x.q.id)}</div>`).join('')}
      <p class="muted small">+ = extra fantasy points per game from the usage bump while those teammates are out (already in their projections).</p></section>` : ''}
    ${group(`${esc(an.my.name)}`, rows.filter(r => r.mine))}
    ${oppId != null ? group(`Your opponent: ${esc(an.matchup.opp.name)}`, rows.filter(r => r.owner?.id === oppId)) : ''}
    ${group('Rest of your league', rows.filter(r => r.owner && !r.mine && r.owner.id !== oppId))}
    ${group('Notable free agents', rows.filter(r => !r.owner))}
    ${rows.length ? '' : '<div class="card empty"><h2>Clean bill of health</h2><p>No notable injuries in your league right now.</p></div>'}`;
}

function vWatchlist() {
  const { an, model: m } = state;
  const ids = Object.entries(state.pnotes).filter(([, v]) => v.star || v.note).map(([id]) => +id);
  const rows = ids.map(id => state.index.get(id)).filter(Boolean)
    .sort((a, b) => isStar(b.p.id) - isStar(a.p.id) || val(b.p) - val(a.p))
    .map(({ p, ownerId }) => `<tr>
      <td>${pCell(p)}</td>
      <td>${ownerId == null ? `<span class="badge b-wv">${p.status === 'WAIVERS' ? 'WAIVERS' : 'FREE AGENT'}</span>` : `<button class="tlink" data-view="${ownerId}">${esc(teamName(ownerId))}</button>`}</td>
      <td class="num"><b>${f1(avgOf(p))}</b></td><td class="num">${f1(val(p))}</td>
      <td class="num">${A.gamesIn(m, p, an.rem)}</td>
      <td class="note-cell">${esc(noteOf(p.id)) || '<span class="muted">–</span>'}</td></tr>`).join('');
  const missing = ids.filter(id => !state.index.has(id)).length;
  return `<section class="card"><h3>Watchlist <span class="r muted small">star players or add notes from any player's name</span></h3>
    ${rows ? `<div class="scrollx"><table><thead><tr><th>Player</th><th>Owner</th><th class="num" title="Actual season average">Avg</th><th class="num" title="Projected FP per game">Proj/G</th><th class="num" title="Games left this matchup">GL</th><th>Notes</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<div class="empty" style="padding:30px"><p>Nothing here yet. Click any player name, anywhere in the app, to star them or write a note.</p></div>'}
    ${missing ? `<p class="muted small">${missing} saved player${missing > 1 ? 's are' : ' is'} no longer rostered or in the top free agents.</p>` : ''}
  </section>`;
}

// Where a player ranks in each window (from the Players tab).
function vRanks(p) {
  const r = getRanks().find(x => x.p.id === p.id);
  if (!r) return '';
  const RK = state.pr?.inj === false ? 'rawRank' : 'rank';
  const bits = ['season', 'l15', 'l7', 'ros'].filter(k => r[RK][k] != null)
    .map(k => `<span><small>${k === 'season' ? 'Overall' : A.RANK_MODES[k]}</small><b>#${r[RK][k]}</b></span>`).join('');
  return bits ? `<div class="rankrow" title="Player rankings with your league's scoring${RK === 'rank' ? ', injuries counted' : ''}">${bits}</div>` : '';
}

// How trade value is built for a player: reputation vs current form.
function vMarket(p) {
  const x = A.marketParts(state.model, p, state.settings.basis);
  if (x.rep == null) return '';
  const bits = [x.adp ? `ADP ${f1(x.adp)}` : x.espnRank ? `ESPN rank ${x.espnRank}` : '', x.auction ? `$${Math.round(x.auction)} auction` : '',
    x.prev != null ? `last season ${f1(x.prev)}` : '', x.proj != null ? `ESPN proj ${f1(x.proj)}` : ''].filter(Boolean).join(' · ');
  const gap = x.current - x.rep;
  const read = Math.abs(gap) < 3 ? 'Playing to their name.'
    : gap > 0 ? 'Playing above their name: a sell-high chip, but most managers won’t pay full price yet.'
    : 'Playing below their name: other managers still value them, so they cost more than current stats suggest.';
  const hurt = x.health < 0.99 ? ` Injury cuts their trade value to ${Math.round(x.health * 100)}%.` : '';
  return `<div class="usage"><b>Name value ${f1(x.rep)}</b> (${bits}). This season ${f1(x.current)}. ${read}${hurt}</div>`;
}

// Usage outlook for the player's next game, and when it changes over the next two weeks.
function vUsage(p) {
  const m = state.model, b = state.settings.basis;
  if (!adjustOn() || A.isOut(p)) return '';
  const days = Array.from({ length: 14 }, (_, i) => m.currentSP + i).filter(sp => A.gameLeft(m, p, sp));
  if (!days.length) return '';
  const r = A.usageReasons(m, p, days[0], b);
  const pct = f => `${f > 1 ? '+' : '−'}${Math.abs(Math.round((f - 1) * 100))}%`;
  const names = ps => ps.slice(0, 3).map(q => `${esc(q.name)}${q.returnDate ? ` <span class="muted">(back ${A.fmtMD(new Date(q.returnDate + 'T12:00:00'))})</span>` : ''}`).join(', ');
  const later = days.map(sp => ({ sp, f: A.usageFactor(m, p, sp, b) })).find(x => Math.abs(x.f - r.factor) >= 0.04);
  const changes = later ? ` From ${A.fmtDow(A.spDate(m, later.sp))} ${A.fmtMD(A.spDate(m, later.sp))}: ${Math.abs(later.f - 1) < 0.02 ? 'back to normal' : pct(later.f)}.` : '';
  if (Math.abs(r.factor - 1) < 0.02) return later ? `<div class="usage"><b>Usage</b> normal now.${changes}</div>` : '';
  return `<div class="usage ${r.factor > 1 ? 'up' : 'down'}"><b>Usage ${pct(r.factor)}</b> next game
    ${r.factor > 1 && r.out.length ? `with ${names(r.out)} out` : r.factor < 1 && r.back.length ? `with ${names(r.back)} back` : ''}.${changes}</div>`;
}

// How much a player is worth to the viewed team's lineup over the rest of the season.
function vWorth(p, ownerId) {
  const my = state.an.my;
  const ctx = getCtx();
  let pts, label;
  if (ownerId === my.id) {
    pts = ctx.myBase - ctx.S(my.roster.filter(x => x.id !== p.id), my);
    label = `Worth to ${esc(my.name)}`;
  } else {
    pts = ctx.S(A.applyTrade(my.roster, [], [p], state.settings.basis).after, my) - ctx.myBase;
    label = `Adds to ${esc(my.name)}`;
  }
  return `<div class="worth" title="Projected points over the ${horizon()} (bye weeks don't count; an open roster spot is refilled from free agents from next week), with ${ownerId === my.id ? 'vs without' : 'after adding (dropping your least useful player)'} this player">
    <span>${label}</span><b class="${pts > 0 ? 'up' : 'muted'}">${signed(pts)}</b><small>pts rest of season</small></div>`;
}

// How the smart blend got a player's number, in one line (player panel).
function vSmart(p) {
  if (state.settings.basis !== 'smart') return '';
  const x = A.smartParts(p);
  const bits = [];
  const own = x.actual ?? x.v;
  if (x.rate != null && x.min != null) bits.push(`<b>${f1(x.v)}</b> FP/G. His games: ${x.rate.toFixed(2)} FP a minute × ${f1(x.min)} minutes = ${f1(own)}${x.from === 'log' ? ' (latest games weigh most)' : ''}`);
  else bits.push(`<b>${f1(x.v)}</b> FP/G`);
  if (x.from === 'log') {
    bits.push(`from ${x.n} game${x.n === 1 ? '' : 's'} in his log`);
    if (x.short) bits.push(`${x.short} cut short left out`);
    if (x.capped) bits.push(`${x.capped} freak night${x.capped > 1 ? 's' : ''} capped`);
  } else if (x.from === 'splits') bits.push('from season / last 30 / last 15 averages (no game log)');
  else if (x.from === 'avg') bits.push('from season and last-15 averages (no minutes data)');
  else bits.push('ESPN projection and last season (no games yet)');
  if (x.wPrior > 0 && x.from !== 'prior') bits.push(`blended with ESPN projection / last season (${f1(x.prior)}) at ${Math.round(x.wPrior * 100)}%, which fades as games pile up`);
  if (x.from === 'log') bits.push(`game to game he swings about ±${Math.round(x.cv * 100)}% (${x.cv > 0.42 ? 'boom or bust' : x.cv < 0.3 ? 'steady' : 'typical'}), which widens or narrows win odds`);
  const today = p.today && (p.today.min > 0 || p.today.pts) ? `<br><span class="muted">Today so far: ${f1(p.today.pts ?? 0)} FP in ${Math.round(p.today.min || 0)} min.</span>` : '';
  return `<p class="small smartline"><span class="rk-label" style="display:inline;margin-right:6px">Smart blend</span>${bits.join(' · ')}.${today}</p>`;
}

function vDrawer() {
  const hit = state.index.get(state.openPlayer);
  if (!hit) return '';
  const { p, ownerId } = hit;
  const m = state.model;
  const s = p.stats;
  const row = (k, label) => s[k] ? `<tr><td>${label}</td><td class="num"><b>${f1(s[k].avg)}</b></td><td class="num muted">${s[k].gp || '–'}</td></tr>` : '';
  const po = A.playoffPeriods(m).flatMap(id => m.periods[id] || []);
  return `<div class="scrim" data-act="close"></div>
  <aside class="drawer" role="dialog" aria-label="${esc(p.name)}">
    <div class="dh">
      <div><div class="dn">${esc(p.name)}${badge(p)}</div><div class="pm">${esc(abbr(p))} · ${esc(p.eligible.join('/') || p.pos)} · ${ownerId == null ? (p.status === 'WAIVERS' ? 'On waivers' : 'Free agent') : esc(teamName(ownerId))}</div>
        ${A.isOut(p) ? `<div class="injline">${esc([p.injuryType, A.returnLabel(p)].filter(Boolean).join(' · '))}</div>` : ''}</div>
      <button class="ghost" data-act="close" aria-label="Close">✕</button>
    </div>
    <div class="row">
      <button class="btn ${isStar(p.id) ? 'primary' : ''}" data-act="pstar">${isStar(p.id) ? '★ Starred' : '☆ Star player'}</button>
      ${ownerId !== state.an.my.id ? `<button class="btn ${isBanned(p.id) ? 'warnbtn' : ''}" data-act="${isBanned(p.id) ? 'unban' : 'ban'}" data-id="${p.id}" title="Never suggest as a pickup, trade fill-in or trade target">${isBanned(p.id) ? '↺ Allow again' : '🚫 Never suggest'}</button>` : ''}
      ${ownerId != null && ownerId !== state.an.my.id ? `<button class="btn" data-act="target" data-id="${p.id}" data-owner="${ownerId}">⇄ Find trades for</button>` : ''}
      ${ownerId !== state.an.my.id ? `<button class="btn" data-act="wiadd" data-id="${p.id}" data-from="panel" title="See your team's projections and odds with him on it (Waivers → What if)">+ Try on my team</button>` : ''}
      ${ownerId === state.an.my.id ? `<button class="btn ${isLocked(p.id) ? 'warnbtn' : ''}" data-act="plock" title="Untouchable players are never offered in trade ideas or the finder">${isLocked(p.id) ? '🔒 Untouchable' : '🔓 Mark untouchable'}</button>
        <button class="btn" data-act="faway" data-id="${p.id}">⇄ Shop this player</button>` : ''}
    </div>
    ${vRanks(p)}
    ${vWorth(p, ownerId)}
    ${vUsage(p)}
    ${vMarket(p)}
    <div class="facts">
      <div><span class="k">Avg</span><span class="v">${f1(avgOf(p))}</span></div><div><span class="k">Proj/G</span><span class="v">${f1(val(p))}</span></div>
      <div title="What other managers think they're worth: draft position, last season, ESPN projection and this season"><span class="k">Trade value</span><span class="v">${f1(A.marketValue(m, p, state.settings.basis))}</span></div>
      <div><span class="k">Draft</span><span class="v">${p.adp ? 'ADP ' + Math.round(p.adp) : p.espnRank ? '#' + p.espnRank : '–'}</span></div>
      <div><span class="k">Games left</span><span class="v">${A.gamesIn(m, p, state.an.rem)}</span></div>
      <div><span class="k">Playoff G</span><span class="v">${A.gamesIn(m, p, po)}</span></div>
    </div>
    ${vSmart(p)}
    ${vInjCall(p)}
    <table><thead><tr><th>Split</th><th class="num">Avg FP</th><th class="num">GP</th></tr></thead><tbody>
      ${row('season', 'Season')}${row('l7', 'Last 7')}${row('l15', 'Last 15')}${row('l30', 'Last 30')}${row('proj', 'ESPN projection')}${row('prev', 'Last season')}
    </tbody></table>
    <div class="rk-label">Latest news</div>
    <div class="newsbox" data-news="${p.id}" data-mode="full">${newsHtml(p.id, 'full')}</div>
    <label class="rk-label" for="pnote">Your notes</label>
    <textarea id="pnote" data-act="pnote" rows="5" placeholder="e.g. buy-low target, minutes up since trade, ask about in trades…">${esc(noteOf(p.id))}</textarea>
    <p class="muted small">Saved automatically, only in this browser.</p>
  </aside>`;
}

// How good the smart blend is on this league's own games, what it was tuned to, and the
// softest / toughest defenses it found.
function vAccuracy() {
  const m = state.model, tn = state.tune;
  const f = A.oppFactors(m);
  const teams = Object.entries(f).map(([id, x]) => ({ ab: m.proTeams[id]?.abbrev || PRO_ABBR[id] || id, x })).filter(t => Math.abs(t.x - 1) >= 0.01).sort((a, b) => b.x - a.x);
  const pctF = x => `${x > 1 ? '+' : '−'}${Math.round(Math.abs(x - 1) * 100)}%`;
  const opp = teams.length ? `<p class="small" style="margin:10px 0 0"><b>Opponent defense</b> (fantasy points allowed vs each player's norm): softest ${teams.slice(0, 3).map(t => `${esc(t.ab)} <span class="up">${pctF(t.x)}</span>`).join(', ')}; toughest ${teams.slice(-3).reverse().map(t => `${esc(t.ab)} <span class="down">${pctF(t.x)}</span>`).join(', ')}.</p>` : '';
  if (!tn) return `<section class="card"><h3>Projection accuracy</h3><p class="muted small" style="margin:0">The accuracy check and tuning need game logs (300+ games). They aren't available yet, so the smart blend uses its default settings.</p>${opp}</section>`;
  const better = (tn.plain - tn.smart) / tn.plain;
  const p = tn.params;
  return `<section class="card"><h3>Projection accuracy <span class="r muted small">your league's own games</span></h3>
    <p class="small" style="margin:0">Replaying the last ${tn.n.toLocaleString()} games of ${tn.players} players, predicting each from only the games before it, the smart blend missed by <b>${f1(tn.smart)}</b> fantasy points a game on average, vs ${f1(tn.plain)} for a plain average of the same games and ${f1(tn.last5)} for the last 5 games${better > 0.005 ? `: <b class="up">${Math.round(better * 100)}% closer</b>` : ''}. Measured on games the tuning never saw.</p>
    <p class="muted small" style="margin:8px 0 0">Tuned to your league: minutes lean on about the last ${p.hlMin} games, points per minute on the last ${p.hlRate}, and nights beyond ${p.outlierSd} SDs of a player's norm are capped. Games under 45% of a player's usual minutes are left out as cut short. Refits every time game logs refresh (every 3 hours).</p>
    ${opp}</section>`;
}

function vSettings() {
  const s = state.settings;
  const m = state.model;
  const mainId = starredTeam() ?? state.viewId;
  const teamOpts = m && !m.demo ? m.teams.map(t => `<option value="${t.id}" ${t.id === mainId ? 'selected' : ''}>${esc(t.name)}</option>`).join('') : '';
  const signed = state.signedIn == null ? '' : state.signedIn
    ? '<span class="up">✓ Signed in to ESPN in this browser</span>'
    : '<span class="muted">Not signed in? </span> <button class="btn" data-act="signin">Sign in to ESPN</button>';
  return `<section class="card"><h3>Connect your ESPN league</h3>
    <div class="form">
      <label>League ID<input id="f-league" inputmode="numeric" placeholder="e.g. 12345678" value="${esc(s.leagueId)}"></label>
      <label>Season<input id="f-season" inputmode="numeric" value="${esc(s.season)}"></label>
      ${teamOpts ? `<label class="wide">My main team (★ — opens first)<select id="f-team">${teamOpts}</select></label>` : ''}
      <div class="wide row">
        <button class="btn primary" data-act="save">Save & load league</button>
        <button class="btn" data-act="demo">Try demo data</button>
        <span class="small">${signed}</span>
      </div>
    </div></section>
    <section class="card"><h3>Projections</h3>
      <label class="toggle"><input type="checkbox" data-act="adjust" ${adjustOn() ? 'checked' : ''}>
        <span><b>Adjust for teammate injuries, back-to-back rest and opponent defense</b><br><span class="muted small">When a regular is out, teammates absorb part of their production (and lose it when a starter returns from a long absence). Stars get −5% on the second night of back-to-backs. Each game is nudged (up to ±8%) by how much fantasy production that NBA opponent gives up, from your league's game logs. Turn off for raw averages × games.</span></span></label>
      <label class="toggle"><input type="checkbox" data-act="playoffs" ${playoffsOn() ? 'checked' : ''}>
        <span><b>Count the fantasy playoffs</b><br><span class="muted small">On: everything season-long (trades, the finder, waiver ROS gains, player worth, rankings, injury discounts, needs) covers the rest of the regular season plus the playoff rounds. Off: regular season only, and playoff weeks count for nothing anywhere.</span></span></label>
      <p class="muted small" style="margin:10px 0 0">Bye weeks never count: a week you have no matchup (a regular-season bye, a first-round playoff bye, or rounds after you're out) is ignored everywhere, so a player's games that week add nothing. Before the bracket is set, round 1 counts at your chance of <i>not</i> getting a bye, from the playoff-odds simulation. Focus matchups (Matchups tab) work the same way: pick the games you care about and every other week counts for nothing.</p>
    </section>
    ${m ? vAccuracy() : ''}
    <details class="card adv"><summary><h3>Advanced: manual ESPN login <span class="r">only if your league still won't load</span></h3></summary>
      <div class="form">
        <label>espn_s2<input id="f-s2" type="password" autocomplete="off" spellcheck="false" placeholder="long value starting with AE…" value="${esc(s.espnS2 || '')}"></label>
        <label>SWID<input id="f-swid" type="password" autocomplete="off" spellcheck="false" placeholder="{XXXXXXXX-XXXX-…}" value="${esc(s.swid || '')}"></label>
      </div>
      <ol class="help" style="margin-top:12px">
        <li>On the fantasy.espn.com tab, press <code>⌥⌘I</code> (Mac) or <code>F12</code> to open DevTools.</li>
        <li>Go to <b>Application → Cookies → https://fantasy.espn.com</b>.</li>
        <li>Copy the <b>Value</b> of <code>espn_s2</code> and <code>SWID</code> into the boxes above, then hit Save & load league.</li>
        <li>These stay in this browser only and are sent only to ESPN. Treat them like a password: don't share them. If you log out of ESPN, paste new ones.</li>
      </ol></details>
    <section class="card"><h3>How to set it up</h3>
      <ol class="help">
        <li>Open your league on <b>fantasy.espn.com</b> and look at the URL: <code>…/basketball/league?leagueId=<b>12345678</b></code>. Tip: open this popup while on that page and the ID fills in for you.</li>
        <li>Season is the year the NBA season ends (2026-27 → <code>2027</code>).</li>
        <li>Private league? Just be signed in at fantasy.espn.com. LinedUpBetter loads your league through an ESPN tab (it opens one in the background if needed), so your login just works.</li>
        <li>Your team is auto-detected from your ESPN login. Pick another above, or use ☆ next to the team switcher to star any team as your main one.</li>
        <li>Data refreshes after a minute. Hit ↻ (or press R) to force a refresh, for example right after changing your lineup on ESPN.</li>
        <li>Shortcuts: <code>1</code>–<code>9</code> switch tabs, <code>←</code> <code>→</code> step through weeks, <code>Esc</code> closes the player panel.</li>
      </ol></section>
    ${state.error ? `<section class="card err"><h3>Last error</h3><p>${esc(state.error)}</p></section>` : ''}`;
}

function vBody() {
  if (state.loading) return '<div class="empty"><div class="spin"></div>Loading your league from ESPN…</div>';
  if (state.tab === 'settings') return vSettings();
  if (state.error) return `<div class="card err empty"><h2>Couldn't load your league</h2><p>${esc(state.error)}</p><div class="row" style="justify-content:center"><button class="btn primary" data-act="refresh">Try again</button><button class="btn" data-tab="settings">Settings</button></div></div>`;
  if (!state.model) return `<div class="empty"><h2>LinedUp<em>Better</em></h2><p>Connect your ESPN league to get started.</p><div class="row" style="justify-content:center"><button class="btn primary" data-tab="settings">Connect league</button><button class="btn" data-act="demo">Try demo</button></div></div>`;
  return { overview: vOverview, roster: vRoster, matchups: vMatchups, slate: vSlate, waivers: vWaivers, players: vPlayers, trade: vTrade, injuries: vInjuries, playoffs: vPlayoffs, watchlist: vWatchlist, league: vLeague, fun: vFun }[state.tab]();
}

// After the week rolled over early (see A.rollWeek), say so on the day-to-day tabs.
function vRollBar() {
  const m = state.model;
  if (!m.rolledFrom || !['overview', 'roster', 'matchups', 'slate', 'waivers'].includes(state.tab)) return '';
  const d = A.spDate(m, m.currentSP);
  return `<div class="rollbar"><b>${wkName(m.rolledFrom)} is over</b>, so this shows ${wkName(m.currentPeriod)} (starts ${A.fmtDow(d)}, ${A.fmtMD(d)}). Last week's results use the final scores; ESPN makes them official overnight.</div>`;
}

// Shown on tabs whose numbers follow your focus matchups, so it's never a surprise.
function vFocusBar() {
  const f = focusLeft();
  if (!f || !['overview', 'roster', 'slate', 'waivers', 'trade', 'injuries', 'playoffs'].includes(state.tab)) return '';
  const names = f.map(id => { const o = oppIn(id); return `${wkName(id)}${o ? ' vs ' + esc(o.name) : ''}`; });
  return `<div class="focusbar"><span class="fb-tag">Focus</span>
    <span>Only <b>${names.join(', ')}</b> count${f.length === 1 ? 's' : ''} for trades, waivers and player worth. Every other week counts for nothing.</span>
    <span class="fb-act"><button class="link" data-act="focus-edit">Edit</button> · <button class="link" data-act="focus-clear">Turn off</button></span></div>`;
}

function render() {
  const app = document.getElementById('app');
  const scroll = document.querySelector('main')?.scrollTop || 0;
  let body;
  try { body = (state.model && state.an ? vRollBar() + vFocusBar() : '') + vBody(); } catch (e) { console.error(e); body = `<div class="card err">Something broke rendering this tab: ${esc(e.message)}</div>`; }
  let drawer = '';
  try { drawer = state.model && state.openPlayer != null ? vDrawer() : ''; } catch (e) { console.error(e); }
  app.innerHTML = vHeader() + `<main>${body}</main>` + drawer;
  if (state.keepScroll) document.querySelector('main').scrollTop = scroll;
  state.keepScroll = false;
  if (state.model && state.openPlayer != null) ensureNews(state.openPlayer);
}

// ---------- events
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-tab],[data-act],[data-pos],[data-sort],[data-player],[data-view],[data-day]');
  if (!t) return;
  if (t.matches('select, textarea, input')) return;
  if (t.dataset.player) { state.openPlayer = +t.dataset.player; state.keepScroll = true; render(); return; }
  if (t.dataset.view) { setView(+t.dataset.view); return; }
  if (t.dataset.tab) { setTab(t.dataset.tab); return; }
  if (t.dataset.day) { const d = +t.dataset.day; state.wv.day = state.wv.day === d ? null : d; state.keepScroll = true; render(); return; }
  if (t.dataset.pos) { state.wv.pos = t.dataset.pos; state.keepScroll = true; render(); return; }
  if (t.dataset.sort) { state.wv.sort = t.dataset.sort; state.keepScroll = true; render(); return; }
  const act = t.dataset.act;
  if (act === 'close') { state.openPlayer = null; state.keepScroll = true; render(); return; }
  if (act === 'ban' || act === 'unban') {
    const id = +t.dataset.id;
    state.pnotes[id] = { ...state.pnotes[id], ban: act === 'ban' };
    await savePNotes(); reanalyze(); state.keepScroll = true; render();
    toast(act === 'ban' ? `${state.index.get(id)?.p.name || 'Player'} won't be suggested anywhere` : 'Allowed again');
    return;
  }
  if (act === 'unban-all') {
    for (const id of Object.keys(state.pnotes)) if (state.pnotes[id].ban) state.pnotes[id] = { ...state.pnotes[id], ban: false };
    await savePNotes(); reanalyze(); state.keepScroll = true; render(); return;
  }
  if (act === 'toggle-hidden') { e.preventDefault(); state.showHidden = !state.showHidden; state.keepScroll = true; render(); return; }
  if (act === 'widrop' || act === 'wiadd' || act === 'wiunadd' || act === 'wiclear' || act === 'wisrc') {
    const w = state.whatif ||= { team: state.an.my.id, drop: [], add: [], q: '' };
    const id = +t.dataset.id;
    if (act === 'widrop') w.drop = w.drop.includes(id) ? w.drop.filter(x => x !== id) : [...w.drop, id];
    if (act === 'wiadd' && !w.add.includes(id)) w.add = [...w.add, id];
    if (act === 'wiunadd') w.add = w.add.filter(x => x !== id);
    if (act === 'wiclear') Object.assign(w, { drop: [], add: [], q: '' });
    if (act === 'wisrc') w.src = t.dataset.v;
    // From a player's panel: jump to the card on the Waivers tab.
    if (act === 'wiadd' && t.dataset.from === 'panel') { state.openPlayer = null; setTab('waivers'); document.getElementById('whatif')?.scrollIntoView({ block: 'start' }); return; }
    state.keepScroll = true; render(); return;
  }
  if (act === 'injset') { await setInjCall(state.openPlayer, t.dataset.v ? { mode: t.dataset.v, back: null } : null); return; }
  if (act === 'injclear') { for (const id of Object.keys(state.pnotes)) if (state.pnotes[id].inj) { const { inj, ...rest } = state.pnotes[id]; state.pnotes[id] = rest; } await afterInjCall('Back to ESPN’s injury info for everyone'); return; }
  if (act === 'pstar') {
    const id = state.openPlayer;
    state.pnotes[id] = { ...state.pnotes[id], star: !isStar(id) };
    await savePNotes(); state.keepScroll = true; render(); return;
  }
  if (act === 'star-team') {
    const key = leagueKey();
    state.settings.starred = { ...state.settings.starred };
    if (state.settings.starred[key] === state.viewId) delete state.settings.starred[key];
    else state.settings.starred[key] = state.viewId;
    await saveSettings(); render(); return;
  }
  if (act === 'home') { setView(starredTeam()); return; }
  if (act === 'prmode' || act === 'prpos' || act === 'prwho') {
    state.pr[{ prmode: 'mode', prpos: 'pos', prwho: 'who' }[act]] = t.dataset.v;
    state.pr.limit = 50; state.keepScroll = true; render(); return;
  }
  if (act === 'funmode') { state.funMode = t.dataset.v; state.keepScroll = true; render(); return; }
  if (act === 'funjump') { document.getElementById(t.dataset.v)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (act === 'prinj') { state.pr.inj = state.pr.inj === false; state.pr.limit = 50; state.keepScroll = true; render(); return; }
  if (act === 'prmore') { state.pr.limit += 50; state.keepScroll = true; render(); return; }
  if (act === 'nbasort') { state.nbaSort = t.dataset.v; state.keepScroll = true; render(); return; }
  if (act === 'slwk') { if (t.dataset.p !== '') { state.slatePeriod = +t.dataset.p; state.keepScroll = true; render(); } return; }
  if (act === 'trend') { state.trend.mode = t.dataset.v; state.keepScroll = true; render(); return; }
  if (act === 'mdwk') { if (t.dataset.p !== '') { state.mdPeriod = +t.dataset.p; state.keepScroll = true; render(); } return; }
  if (act === 'mdopen') { state.mdOpen = { ...(state.mdOpen || {}), [t.dataset.k]: t.dataset.v === '1' }; state.keepScroll = true; render(); return; }
  if (act === 'wk') { if (t.dataset.p !== '') { state.boardPeriod = +t.dataset.p; state.keepScroll = true; render(); } return; }
  if (act === 'twk') { state.trade.wk = +t.dataset.p; state.keepScroll = true; render(); return; }
  if (act === 'trade-clear') { state.trade.give = []; state.trade.get = []; state.keepScroll = true; render(); return; }
  if (act === 'target') { openFinder('get', +t.dataset.id); return; }
  if (act === 'faway') { openFinder('away', +t.dataset.id); return; }
  if (act === 'fteam') { openFinder('team', +t.dataset.id); return; }
  if (act === 'fmode') {
    if (state.finder.mode !== t.dataset.v) state.finder = { mode: t.dataset.v, arg: null, status: 'idle' };
    state.keepScroll = true; render(); return;
  }
  if (act === 'fpos') { state.finder.arg = t.dataset.v; state.finder.status = 'idle'; runFinder(); return; }
  if (act === 'fopen') {
    const x = state.finder.results[+t.dataset.i];
    if (x) { loadIntoAnalyzer(x); render(); scrollToAnalyzer(); }
    return;
  }
  if (act === 'plock') {
    const id = state.openPlayer;
    state.pnotes[id] = { ...state.pnotes[id], lock: !isLocked(id) };
    await savePNotes(); state.keepScroll = true; render(); return;
  }
  if (act === 'idea') {
    const idea = state.scan?.ideas[+t.dataset.i];
    if (idea) { loadIntoAnalyzer(idea); render(); scrollToAnalyzer(); }
    return;
  }
  if (act === 'rescan') { runTradeScan(true); return; }
  if (act === 'ik' || act === 'it') {
    const f = state.ideaView;
    f[act === 'ik' ? 'kind' : 'type'] = t.dataset.v;
    f.limit = 10; state.keepScroll = true; render(); return;
  }
  if (act === 'more-ideas') { state.ideaView.limit += 10; state.keepScroll = true; render(); return; }
  if (act === 'focus') { const p = +t.dataset.p, on = focusList(); await setFocusList(on.includes(p) ? on.filter(x => x !== p) : [...on, p]); return; }
  if (act === 'focus-opp') {
    const ps = t.dataset.ps.split(',').map(Number), on = focusList();
    await setFocusList(ps.every(p => on.includes(p)) ? on.filter(x => !ps.includes(x)) : [...on, ...ps]);
    return;
  }
  if (act === 'focus-set') { await setFocusList(t.dataset.ps.split(',').map(Number)); return; }
  if (act === 'focus-clear') { await setFocusList([]); return; }
  if (act === 'fplan') { setTab('trade'); document.getElementById('focusplan')?.scrollIntoView({ block: 'start' }); return; }
  if (act === 'focus-edit') { setTab('matchups'); document.getElementById('focus')?.scrollIntoView({ block: 'start' }); return; }
  if (act === 'recap') {
    navigator.clipboard.writeText(recapText()).then(() => toast('Recap copied: paste it in your group chat'), () => toast('Couldn\'t copy. Try again.'));
    return;
  }
  if (act === 'search') { openPalette(); return; }
  if (act === 'refresh') load(true);
  if (act === 'signin') chrome.tabs.create({ url: 'https://www.espn.com/login' });
  if (act === 'expand') chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?full=1') });
  if (act === 'demo') { state.settings.demo = true; await saveSettings(); state.tab = 'overview'; load(); }
  if (act === 'save') {
    const leagueId = document.getElementById('f-league').value.trim().replace(/\D/g, '');
    const season = +document.getElementById('f-season').value.trim() || defaultSeason();
    const team = document.getElementById('f-team');
    const changed = leagueId !== state.settings.leagueId || season !== +state.settings.season;
    Object.assign(state.settings, { leagueId, season, demo: false });
    if (team && !changed) {
      state.settings.starred = { ...state.settings.starred, [leagueKey()]: +team.value };
      state.viewId = +team.value;
    }
    state.settings.espnS2 = document.getElementById('f-s2').value.trim();
    state.settings.swid = document.getElementById('f-swid').value.trim();
    await saveSettings();
    state.tab = 'overview';
    load(true);
  }
});
function setTab(tab) {
  state.tab = tab;
  if (tab !== 'settings' && state.settings.lastTab !== tab) { state.settings.lastTab = tab; saveSettings(); }
  render();
  document.querySelector('main')?.scrollTo(0, 0);
  window.scrollTo(0, 0); // the full-tab view scrolls the page, not <main>
}
function scrollToAnalyzer() {
  const el = document.getElementById('analyzer');
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function setView(id) {
  if (id == null || !state.model?.teams.some(t => t.id === id)) return;
  state.viewId = id; state.openPlayer = null; state.trade.give = []; state.boardPeriod = null; state.finder = null;
  reanalyze(); render();
}
let prTimer;
document.addEventListener('input', e => {
  if (e.target.dataset.act !== 'prq') return;
  state.pr.q = e.target.value; state.pr.limit = 50;
  clearTimeout(prTimer);
  prTimer = setTimeout(() => {
    const pos = e.target.selectionStart;
    state.keepScroll = true; render();
    const box = document.getElementById('prq');
    if (box) { box.focus(); box.setSelectionRange(pos, pos); }
  }, 180);
});
let wiTimer;
document.addEventListener('input', e => {
  if (e.target.dataset.act !== 'wisearch') return;
  (state.whatif ||= { team: state.an.my.id, drop: [], add: [], q: '' }).q = e.target.value;
  clearTimeout(wiTimer);
  wiTimer = setTimeout(() => {
    const pos = e.target.selectionStart;
    state.keepScroll = true; render();
    const box = document.getElementById('wiq');
    if (box) { box.focus(); box.setSelectionRange(pos, pos); }
  }, 180);
});
let noteTimer;
document.addEventListener('input', e => {
  if (e.target.dataset.act !== 'pnote') return;
  const id = state.openPlayer, text = e.target.value;
  state.pnotes[id] = { ...state.pnotes[id], note: text };
  clearTimeout(noteTimer);
  noteTimer = setTimeout(savePNotes, 300);
});
// ---------- quick search (⌘K, Ctrl+K or /): players, teams and pages
// Lives outside #app, so re-renders don't touch it.
const JUMPS = [
  ['Best pickups this week', 'waivers', 'pickups'], ['How this week could go', 'overview', 'weekodds'], ['Who to root for', 'matchups', 'rooting'],
  ['Road to the title', 'playoffs', 'bracket'], ['Trade finder', 'trade', 'finder'], ['Trade analyzer', 'trade', 'analyzer'], ['What if: swap in players', 'waivers', 'whatif'],
  ['Every matchup, day by day', 'matchups', 'mdays'], ['Focus matchups', 'matchups', 'focus'], ['NBA schedule', 'slate', 'nbaweek'],
  ['Schedule luck', 'fun', 'fun-luck'], ['Trade report card', 'fun', 'fun-trades'], ['Season awards', 'fun', 'fun-awards'],
];
// Accents don't matter ("doncic" finds Dončić), and neither do dots or apostrophes.
const plain = t => String(t).normalize('NFD').replace(/[\u0300-\u036f.'’]/g, '').replace(/đ/gi, 'd').toLowerCase();
function paletteItems(q) {
  const m = state.model, words = plain(q).split(/[\s-]+/).filter(Boolean);
  const pages = [...JUMPS.map(([t, tab, id]) => ({ t, sub: TABS.find(x => x[0] === tab)[1], kind: 'Go to', tab, id })), ...TABS.map(([tab, t]) => ({ t, sub: 'Tab', kind: 'Go to', tab }))];
  if (!words.length) return pages.slice(0, 7);
  // Every word must appear; the start of a word beats the middle of one.
  const score = t => {
    const name = plain(t), parts = name.split(/[\s-]+/);
    let s = name.startsWith(words.join(' ')) ? 40 : 0;
    for (const w of words) { if (parts.some(x => x.startsWith(w))) s += 20; else if (name.includes(w)) s += 5; else return 0; }
    return s;
  };
  const teams = m.teams.map(t => ({ t: t.name, sub: `${t.wins}-${t.losses} · view as this team`, kind: 'Team', team: t.id }));
  const players = [...state.index.values()].map(({ p, ownerId }) => ({ t: p.name, sub: `${abbr(p)} · ${p.eligible?.join('/') || p.pos} · ${ownerId == null ? 'free agent' : teamName(ownerId)} · ${f1(val(p))} proj`, kind: 'Player', player: p.id, boost: Math.min(15, val(p) / 4) }));
  return [...pages, ...teams, ...players].map(x => ({ ...x, s: score(x.t) })).filter(x => x.s > 0)
    .sort((a, b) => (b.s + (b.boost ?? 8)) - (a.s + (a.boost ?? 8))).slice(0, 8);
}
let palette = null;
function closePalette() { palette?.el.remove(); palette = null; }
function openPalette() {
  if (palette || !state.model || state.loading) return;
  const el = document.createElement('div');
  el.className = 'pal';
  el.innerHTML = `<div class="pal-box" role="dialog" aria-label="Search"><input type="text" placeholder="Search players, teams, pages…" aria-label="Search players, teams and pages" autocomplete="off" spellcheck="false"><div class="pal-list" role="listbox"></div><div class="pal-foot"><span>↑ ↓ to move</span><span>Enter to open</span><span>Esc to close</span></div></div>`;
  document.body.appendChild(el);
  const input = el.querySelector('input'), list = el.querySelector('.pal-list');
  palette = { el, items: [], i: 0 };
  const draw = () => {
    list.innerHTML = palette.items.map((x, i) => `<div class="pal-i ${i === palette.i ? 'on' : ''}" role="option" aria-selected="${i === palette.i}" data-i="${i}"><span class="pal-k">${x.kind}</span><b>${esc(x.t)}</b><span class="muted small">${esc(x.sub)}</span></div>`).join('') || '<p class="muted small pal-none">Nothing matches. Players show up here if they’re on a roster or among the free agents loaded.</p>';
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const go = x => {
    if (!x) return;
    closePalette();
    if (x.player) { state.openPlayer = x.player; state.keepScroll = true; render(); return; }
    if (x.team) { setView(x.team); toast(`Viewing as ${x.t}`); return; }
    state.openPlayer = null; setTab(x.tab);
    if (x.id) document.getElementById(x.id)?.scrollIntoView({ block: 'start' });
  };
  const search = () => { palette.items = paletteItems(input.value); palette.i = 0; draw(); };
  input.addEventListener('input', search);
  el.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); closePalette(); return; }
    const n = palette.items.length;
    if (e.key === 'Enter') { e.preventDefault(); go(palette.items[palette.i]); return; }
    if (n && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); palette.i = (palette.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; draw(); }
  });
  el.addEventListener('click', e => {
    e.stopPropagation();
    const hit = e.target.closest('[data-i]');
    if (hit) go(palette.items[+hit.dataset.i]); else if (e.target === el) closePalette();
  });
  search();
  input.focus();
}

// Shortcuts: 1–9 switch tabs, ←/→ step weeks, R refreshes, ⌘K or / searches, Esc closes the player panel.
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (e.key === 'Escape' && state.openPlayer != null) { state.openPlayer = null; state.keepScroll = true; render(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, textarea, select')) return;
  if (/^[1-9]$/.test(e.key) && TABS[+e.key - 1]) { setTab(TABS[+e.key - 1][0]); return; }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    document.querySelector(`.arrow[aria-label="${e.key === 'ArrowLeft' ? 'Previous' : 'Next'} week"]:not([disabled]), .arrow[aria-label="${e.key === 'ArrowLeft' ? 'Previous' : 'Next'} slate week"]:not([disabled])`)?.click();
    return;
  }
  if (e.key === '/') { e.preventDefault(); openPalette(); return; }
  if (e.key === 'r' || e.key === 'R') load(true);
});
document.addEventListener('change', async e => {
  const act = e.target.dataset.act;
  if (act === 'view') { setView(+e.target.value); return; }
  if (act === 'partner') { state.trade.partner = +e.target.value; state.trade.get = []; render(); return; }
  if (act === 'injdate') { await setInjCall(state.openPlayer, e.target.value ? { mode: 'out', back: e.target.value } : null); return; }
  if (act === 'farg') { state.finder.arg = e.target.value ? +e.target.value : null; state.finder.status = 'idle'; runFinder(); return; }
  if (act === 'ip') { const v = e.target.value; Object.assign(state.ideaView, { partner: v === 'all' ? 'all' : +v, limit: 10 }); state.keepScroll = true; render(); return; }
  if (e.target.dataset.trade) {
    const side = e.target.dataset.trade, id = +e.target.value;
    const list = state.trade[side];
    state.trade[side] = e.target.checked ? [...list, id] : list.filter(x => x !== id);
    state.keepScroll = true; render(); return;
  }
  if (act === 'basis') { state.settings.basis = e.target.value; await saveSettings(); reanalyze(); render(); }
  if (act === 'inj') { state.wv.showInjured = e.target.checked; state.keepScroll = true; render(); }
  if (act === 'under50') { state.trend.under50 = e.target.checked; state.keepScroll = true; render(); }
  if (act === 'playoffs') { state.settings.playoffs = e.target.checked; await saveSettings(); reanalyze(); render(); toast(e.target.checked ? 'Fantasy playoffs counted' : 'Regular season only: playoffs not counted'); }
  if (act === 'adjust') { state.settings.adjust = e.target.checked; await saveSettings(); reanalyze(); render(); toast(e.target.checked ? 'Teammate usage + rest adjustments on' : 'Adjustments off: raw averages'); }
});

// ---------- boot
(async () => {
  Object.assign(state.settings, (await store.get('settings')) || {});
  if (TABS.some(([k]) => k === state.settings.lastTab) && state.settings.lastTab !== 'settings') state.tab = state.settings.lastTab;
  state.signedIn = await checkSignedIn();
  const fromTab = await detectFromTab();
  if (fromTab && fromTab.leagueId !== state.settings.leagueId) {
    Object.assign(state.settings, { leagueId: fromTab.leagueId, demo: false, teamId: fromTab.teamId ? +fromTab.teamId : null });
    if (fromTab.season) state.settings.season = +fromTab.season;
    await saveSettings();
  } else if (fromTab?.teamId && !state.settings.teamId) state.settings.teamId = +fromTab.teamId;
  if (!isExt && !state.settings.leagueId) state.settings.demo = true;
  if (!state.settings.leagueId && !state.settings.demo) { state.tab = 'settings'; render(); return; }
  load();
})();
