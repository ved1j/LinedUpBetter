// ESPN Fantasy Basketball (game code "fba") API client.
// Runs inside the extension, so requests carry the user's espn.com cookies
// (espn_s2 / SWID) automatically — private leagues work once logged in.

const BASE = 'https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba/seasons';

export const PRO_ABBR = {
  1: 'ATL', 2: 'BOS', 3: 'NOP', 4: 'CHI', 5: 'CLE', 6: 'DAL', 7: 'DEN', 8: 'DET', 9: 'GSW', 10: 'HOU',
  11: 'IND', 12: 'LAC', 13: 'LAL', 14: 'MIA', 15: 'MIL', 16: 'MIN', 17: 'BKN', 18: 'NYK', 19: 'ORL', 20: 'PHI',
  21: 'PHX', 22: 'POR', 23: 'SAC', 24: 'SAS', 25: 'OKC', 26: 'UTA', 27: 'WAS', 28: 'TOR', 29: 'MEM', 30: 'CHA',
};
export const SLOT = {
  0: 'PG', 1: 'SG', 2: 'SF', 3: 'PF', 4: 'C', 5: 'G', 6: 'F', 7: 'SG/SF', 8: 'G/F',
  9: 'PF/C', 10: 'F/C', 11: 'UTIL', 12: 'BE', 13: 'IR',
};
const POS = { 1: 'PG', 2: 'SG', 3: 'SF', 4: 'PF', 5: 'C' };
const SPLIT = { 0: 'season', 1: 'l7', 2: 'l15', 3: 'l30' };
const GP_STAT = '42', MIN_STAT = '40';
export const STAT_NAMES = {
  0: 'PTS', 1: 'BLK', 2: 'STL', 3: 'AST', 4: 'OREB', 5: 'DREB', 6: 'REB', 7: 'EJ', 8: 'FF', 9: 'PF',
  10: 'TF', 11: 'TO', 12: 'DQ', 13: 'FGM', 14: 'FGA', 15: 'FTM', 16: 'FTA', 17: '3PM', 18: '3PA',
  19: 'FG%', 20: 'FT%', 21: '3P%', 37: 'DD', 38: 'TD', 39: 'QD', 40: 'MIN', 41: 'GS', 42: 'GP',
};
// ESPN's standard points-league scoring, used when a league scores by categories.
export const DEFAULT_POINTS = { 0: 1, 17: 1, 14: -1, 13: 2, 16: -1, 15: 1, 6: 1, 3: 2, 2: 4, 1: 4, 11: -2 };

export class EspnError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

// Default transport: fetch from the extension itself. app.js can swap in one that
// runs inside an open fantasy.espn.com tab, where ESPN's own login cookies apply.
const direct = async (url, headers) => {
  const res = await fetch(url, { credentials: 'include', headers });
  return { status: res.status, text: await res.text() };
};
let transport = direct;
export const setTransport = fn => { transport = fn || direct; };

async function getJSON(url, filter) {
  const headers = { Accept: 'application/json' };
  if (filter) headers['X-Fantasy-Filter'] = JSON.stringify(filter);
  let res;
  try {
    res = await transport(url, headers);
  } catch {
    throw new EspnError('network', 'Could not reach ESPN. Check your connection and try again.');
  }
  if (res.status === 401 || res.status === 403) {
    throw new EspnError('auth', 'This league is private. Log in at espn.com in this Chrome profile, then hit refresh.');
  }
  if (res.status === 404) throw new EspnError('notfound', 'League not found. Double-check the league ID and season.');
  if (res.status < 200 || res.status >= 300) throw new EspnError('http', `ESPN returned an error (${res.status}). Try again in a minute.`);
  const text = res.text;
  try { return JSON.parse(text); } catch {
    throw new EspnError('auth', 'ESPN sent back a login page instead of data. Log in at espn.com and refresh.');
  }
}

// Recent fantasy news for one player from ESPN's public news feed (no login needed).
// RotoWire fantasy blurbs come first; video clips and articles fill in after.
export async function fetchPlayerNews(playerId, limit = 4) {
  const res = await fetch(`https://site.api.espn.com/apis/fantasy/v2/games/fba/news/players?days=30&limit=15&playerId=${playerId}`);
  if (!res.ok) throw new Error(`News unavailable (${res.status})`);
  const data = await res.json();
  // DOMParser never runs scripts or loads images, so stripping markup this way is safe.
  const text = html => new DOMParser().parseFromString(String(html || ''), 'text/html').body.textContent.replace(/\s+/g, ' ').trim();
  const items = (data.feed || []).map(x => ({
    id: x.id, type: x.type, headline: text(x.headline), story: text(x.story || x.description),
    published: x.published || x.lastModified || null, link: x.links?.web?.href || null,
  }));
  return [...items.filter(x => x.type === 'Rotowire'), ...items.filter(x => x.type !== 'Rotowire')].slice(0, limit);
}

// opts.logs: game logs from an earlier load (see addGameLogs) to reuse instead of refetching.
// opts.tradeHist: trades already looked up in past rosters (see addTrades).
export async function loadLeague({ leagueId, season }, opts = {}) {
  season = +season;
  const leagueUrl = `${BASE}/${season}/segments/0/leagues/${leagueId}`;
  const faFilter = {
    players: {
      filterStatus: { value: ['FREEAGENT', 'WAIVERS'] },
      filterSlotIds: { value: [0, 1, 2, 3, 4, 5, 6, 11] },
      limit: 200,
      sortPercOwned: { sortPriority: 1, sortAsc: false },
      sortDraftRanks: { sortPriority: 100, sortAsc: true, value: 'STANDARD' },
    },
  };
  const [league, pro, fa] = await Promise.all([
    getJSON(`${leagueUrl}?view=mSettings&view=mTeam&view=mRoster&view=mMatchupScore&view=mStatus`),
    getJSON(`${BASE}/${season}?view=proTeamSchedules_wl`),
    getJSON(`${leagueUrl}?view=kona_player_info`, faFilter),
  ]);
  const model = normalize(league, pro, fa, season, leagueId);
  const feed = fetchTradeFeed(leagueUrl);
  await Promise.all([addInjuryReturns(model, leagueUrl), addMarketData(model, leagueUrl), applyTodaysLineups(model, leagueUrl), addLiveGames(model)]);
  const cardTrades = await addGameLogs(model, leagueUrl, opts.logs || null);
  try {
    await addTrades(model, leagueUrl, [...await feed, ...cardTrades], opts.tradeHist || {});
  } catch (e) {
    console.warn('Trade history unavailable', e);
    model.trades ||= [];
  }
  return model;
}

// ESPN keeps a separate lineup for every day. Ask for today's explicitly, so "who's
// starting" matches the TODAY view on ESPN instead of another day's lineup.
async function applyTodaysLineups(model, leagueUrl) {
  try {
    const data = await getJSON(`${leagueUrl}?view=mRoster&scoringPeriodId=${model.currentSP}`);
    for (const t of data.teams || []) {
      const team = model.teams.find(x => x.id === t.id);
      if (!team) continue;
      const slotOf = new Map((t.roster?.entries || []).map(e => [e.playerId, e.lineupSlotId]));
      for (const p of team.roster) if (slotOf.has(p.id)) p.slot = slotOf.get(p.id);
      // Today's box score so far (minutes and fantasy points), for in-game projections.
      for (const e of t.roster?.entries || []) {
        const p = team.roster.find(x => x.id === e.playerId);
        const st = (e.playerPoolEntry?.player?.stats || []).find(s => s.statSplitTypeId === 5 && s.statSourceId === 0 && s.scoringPeriodId === model.currentSP);
        if (!p || !st) continue;
        const min = Number(st.stats?.[MIN_STAT]);
        p.today = { min: Number.isFinite(min) ? min : 0, pts: Number.isFinite(st.appliedTotal) ? st.appliedTotal : null };
      }
    }
    model.lineupDay = model.currentSP;
  } catch (e) {
    console.warn("Couldn't load today's lineups; using the default roster view", e);
  }
}

// Game logs: each game's fantasy points and minutes this season, from ESPN's player
// card, for every rostered player and the top free agents. The smart blend uses them for
// recent minutes, outlier games and games cut short. Optional: without them it uses the
// split averages. Shape: logs[playerId] = [[scoringPeriodId, points, minutes], ...].
// The cards also list the trades each player was in, returned for addTrades.
const LOG_PERIODS = 40;
async function addGameLogs(model, leagueUrl, cached) {
  const players = [...model.teams.flatMap(t => t.roster), ...model.freeAgents.slice(0, 80)];
  const trades = cached?.trades || [];
  let logs = cached?.logs || null, start = cached?.start || null;
  if (!logs) {
    logs = {};
    const ids = [...new Set(players.map(p => p.id))];
    const ptsOf = new Map(model.scoring.map(x => [String(x.statId), x.points]));
    try {
      for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80);
        const data = await getJSON(`${leagueUrl}?view=kona_playercard`, {
          players: { filterIds: { value: chunk }, limit: chunk.length, filterStatsForTopScoringPeriodIds: { value: LOG_PERIODS, additionalValue: [`00${model.season}`] } },
        });
        for (const e of data.players || []) {
          const pl = e.player;
          if (!pl) continue;
          for (const t of e.transactions || pl.transactions || []) {
            if (!/^TRADE_(ACCEPT|UPHOLD)$/.test(t.type) || t.status !== 'EXECUTED') continue;
            const moves = (t.items || []).filter(x => x.type === 'TRADE').map(x => ({ id: x.playerId, from: x.fromTeamId, to: x.toTeamId }));
            if (moves.length) trades.push({ at: t.processDate || t.acceptedDate || t.proposedDate, moves });
          }
          const games = [];
          for (const s of pl.stats || []) {
            if (s.statSplitTypeId !== 5 || s.statSourceId !== 0 || s.seasonId !== model.season || !(s.scoringPeriodId < model.currentSP)) continue;
            const min = Number(s.stats?.[MIN_STAT]);
            if (!(min > 0)) continue;
            let fp = !model.pointsEstimate && Number.isFinite(s.appliedTotal) ? s.appliedTotal : null;
            if (fp == null) { fp = 0; for (const [k, raw] of Object.entries(s.stats || {})) { const v = Number(raw); if (ptsOf.has(k) && Number.isFinite(v)) fp += ptsOf.get(k) * v; } }
            games.push([s.scoringPeriodId, Math.round(fp * 10) / 10, Math.round(min * 10) / 10]);
          }
          if (games.length) logs[pl.id] = games.sort((a, b) => a[0] - b[0]);
        }
      }
      const firsts = Object.values(logs).map(g => g[0][0]);
      start = firsts.length ? Math.min(...firsts) : null;
    } catch (e) {
      console.warn('Game logs unavailable', e);
      logs = {}; start = null;
    }
  }
  if (!start) return trades;
  for (const p of players) { p.log = logs[p.id] || null; p.logChecked = true; }
  model.logStart = start;
  model.gameLogs = { logs, start, trades, at: cached?.at || Date.now(), fresh: !cached };
  return trades;
}

// ---- Trades made this season, with everyone who was in them
// Rosters only show who's still there: a traded player who was later dropped or traded
// again would vanish from the deal. So the deals come from ESPN's league activity feed and
// its player cards (either one lists every player and both teams). A trade that rosters
// show but neither source does is looked up in the rosters from around that day.
const TRADED = 244; // "traded" in the activity feed
async function fetchTradeFeed(leagueUrl) {
  try {
    const data = await getJSON(`${leagueUrl}/communication/?view=kona_league_communication`, {
      topics: {
        filterType: { value: ['ACTIVITY_TRANSACTIONS'] }, limit: 100, limitPerMessageSet: { value: 25 }, offset: 0,
        sortMessageDate: { sortPriority: 1, sortAsc: false }, sortFor: { sortPriority: 2, sortAsc: false },
        filterIncludeMessageTypeIds: { value: [TRADED] },
      },
    });
    return (data.topics || []).map(t => ({
      at: t.date,
      moves: (t.messages || []).filter(x => x.messageTypeId === TRADED).map(x => ({ id: x.targetId, from: x.from, to: x.to })),
    }));
  } catch (e) {
    console.warn('League activity feed unavailable', e);
    return [];
  }
}

// Sets model.trades = [{ at, moves: [{ id, from, to }] }], newest first (from is null when
// only rosters know about a deal), and model.tradePlayers: traded players who are no
// longer on a roster or in the free-agent list.
export async function addTrades(model, leagueUrl, found, hist = {}) {
  const teamIds = new Set(model.teams.map(t => t.id));
  const on = new Map(model.teams.flatMap(t => t.roster.map(p => [p.id, { p, team: t.id }])));
  const DAY = 864e5, deals = [];
  const pairOf = x => [x.from, x.to].sort((a, b) => a - b).join('-');
  const sameMove = (a, b) => a.id === b.id && a.from === b.from && a.to === b.to;
  // The same deal can come from both sources, or split over two messages: merge it.
  const add = (at, moves) => {
    if (!Number.isFinite(at)) return;
    for (const x of moves) {
      if (!x.id || !teamIds.has(x.from) || !teamIds.has(x.to) || x.from === x.to) continue;
      const pair = pairOf(x);
      let d = deals.find(d => d.pair === pair && Math.abs(d.at - at) <= 10 * DAY && moves.some(y => d.moves.some(z => sameMove(y, z))))
        || deals.find(d => d.pair === pair && Math.abs(d.at - at) <= 5 * 60e3);
      if (!d) deals.push(d = { at, pair, moves: [] });
      d.at = Math.max(d.at, at); // when it went through, not when it was accepted
      if (!d.moves.some(z => sameMove(x, z))) d.moves.push({ id: x.id, from: x.from, to: x.to });
    }
  };
  for (const t of found) add(t.at, t.moves);
  // Vetoed or still pending: someone in it never left the team that was trading them.
  const real = d => !d.moves.some(x => { const o = on.get(x.id); return o && o.team === x.from && o.p.acqDate && o.p.acqDate < d.at; });
  const known = deals.filter(real);
  deals.length = 0;
  deals.push(...known);

  // Players on a roster by trade that no deal explains, grouped by when they arrived.
  const explained = (p, to) => deals.some(d => Math.abs(d.at - p.acqDate) <= 10 * DAY && d.moves.some(x => x.id === p.id && x.to === to));
  const groups = [];
  const arrivals = [...on.values()].filter(x => x.p.acqType === 'TRADE' && x.p.acqDate && !explained(x.p, x.team)).sort((a, b) => a.p.acqDate - b.p.acqDate);
  for (const x of arrivals) {
    const g = groups[groups.length - 1];
    if (g && x.p.acqDate - g.at <= 5 * 60e3) g.items.push(x); else groups.push({ at: x.p.acqDate, items: [x] });
  }
  if (groups.length) {
    const memo = new Map();
    const rosterOn = sp => {
      if (!memo.has(sp)) memo.set(sp, getJSON(`${leagueUrl}?view=mRoster&scoringPeriodId=${sp}`).then(d => new Map((d.teams || []).flatMap(t => (t.roster?.entries || []).map(e => [e.playerId, { team: t.id, e }])))));
      return memo.get(sp);
    };
    for (const g of groups.reverse().slice(0, 12)) {
      try {
        if (!hist[g.at]) {
          const sp = Math.floor((g.at - new Date(model.day1 + 'T00:00:00').getTime()) / DAY) + 1;
          if (sp < 2) continue; // before the season: nothing earlier to compare with
          const [a, b] = await Promise.all([rosterOn(sp - 1), rosterOn(Math.min(model.currentSP, sp + 1))]);
          const pairs = new Set(g.items.filter(x => a.has(x.p.id)).map(x => pairOf({ from: a.get(x.p.id).team, to: x.team })));
          const moves = [];
          for (const [id, now] of b) {
            const was = a.get(id);
            if (!was || was.team === now.team || !pairs.has(pairOf({ from: was.team, to: now.team }))) continue;
            if (now.e.acquisitionType && now.e.acquisitionType !== 'TRADE') continue;
            if (now.e.acquisitionDate && Math.abs(now.e.acquisitionDate - g.at) > 5 * 60e3) continue;
            moves.push({ id, from: was.team, to: now.team });
          }
          hist[g.at] = moves;
        }
        add(g.at, hist[g.at]);
      } catch (e) {
        console.warn("Couldn't look up past rosters for a trade", e);
      }
    }
    // Still unexplained: all we know is who arrived.
    for (const g of groups) {
      const rest = g.items.filter(x => !explained(x.p, x.team));
      if (rest.length) deals.push({ at: g.at, moves: rest.map(x => ({ id: x.p.id, from: null, to: x.team })) });
    }
    model.tradeHist = hist;
  }
  model.trades = deals.map(({ at, moves }) => ({ at, moves })).sort((a, b) => b.at - a.at);

  // Traded players who've since left every roster and aren't among the top free agents.
  const have = new Set([...on.keys(), ...model.freeAgents.map(p => p.id)]);
  const need = [...new Set(model.trades.flatMap(d => d.moves.map(x => x.id)))].filter(id => !have.has(id));
  model.tradePlayers = [];
  if (!need.length) return;
  try {
    const pts = Object.fromEntries(model.scoring.map(x => [x.statId, x.points]));
    const data = await getJSON(`${leagueUrl}?view=kona_player_info`, { players: { filterIds: { value: need }, limit: need.length } });
    model.tradePlayers = (data.players || []).map(e => normPlayer(e.player, { status: e.status, season: model.season, pts })).filter(Boolean);
    await addInjuryReturns(model, leagueUrl, model.tradePlayers);
  } catch (e) {
    console.warn("Couldn't load some traded players", e);
  }
}

// Live NBA games today from ESPN's public scoreboard: state (pre / in / post), period,
// clock and score margin by NBA team, for in-game projections and the week rollover.
// Only fetched while a game is on; optional.
async function addLiveGames(model) {
  const now = Date.now();
  const today = Object.values(model.proTeams).map(t => t.games?.[model.currentSP]).filter(Boolean);
  if (!today.some(g => g.start && g.start <= now + 10 * 60e3 && g.start + 5 * 3600e3 > now)) return;
  try {
    const ymd = shiftISO(model.day1, model.currentSP - 1).replace(/-/g, '');
    const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${ymd}`);
    if (!res.ok) return;
    const data = await res.json();
    const games = {};
    for (const ev of data.events || []) {
      const c = ev.competitions?.[0], st = c?.status || ev.status || {};
      const [a, b] = c?.competitors || [];
      const ia = +a?.team?.id, ib = +b?.team?.id;
      // Same team ids as fantasy; only trust a pairing our own schedule agrees with.
      if (!ia || !ib || model.proTeams[ia]?.games?.[model.currentSP]?.opp !== ib) continue;
      const base = { state: st.type?.state || null, done: !!st.type?.completed, period: +st.period || 0, clock: +st.clock || 0 };
      games[ia] = { ...base, margin: (+a.score || 0) - (+b.score || 0) };
      games[ib] = { ...base, margin: (+b.score || 0) - (+a.score || 0) };
    }
    if (Object.keys(games).length) model.live = { at: now, sp: model.currentSP, games };
  } catch (e) {
    console.warn('Live NBA scoreboard unavailable', e);
  }
}

// Draft position, auction value and ESPN rank ("name value") come with ESPN's player
// views. Free agents already have them; fetch them once for rostered players that don't.
async function addMarketData(model, leagueUrl) {
  const need = model.teams.flatMap(t => t.roster).filter(p => p.adp == null && p.espnRank == null);
  if (!need.length) return;
  try {
    const ids = [...new Set(need.map(p => p.id))];
    const data = await getJSON(`${leagueUrl}?view=kona_player_info`, { players: { filterIds: { value: ids }, limit: ids.length } });
    const byId = new Map((data.players || []).map(e => [e.id ?? e.player?.id, e.player]));
    for (const p of need) {
      const x = byId.get(p.id);
      if (!x) continue;
      p.adp = x.ownership?.averageDraftPosition || null;
      p.auction = x.ownership?.auctionValueAverage ?? null;
      p.espnRank = x.draftRanksByRankType?.STANDARD?.rank || null;
    }
  } catch (e) {
    console.warn('Draft/market data unavailable', e);
  }
}

// Expected return dates only come with ESPN's player-card view, so fetch it once for
// every injured player in the league and the free-agent pool. Optional: if it fails,
// projections fall back to status-only rules.
async function addInjuryReturns(model, leagueUrl, list = null) {
  const injured = (list || [...model.teams.flatMap(t => t.roster), ...model.freeAgents]).filter(p => p.injury && p.injury !== 'ACTIVE');
  if (!injured.length) return;
  try {
    const data = await getJSON(`${leagueUrl}?view=kona_playercard`, {
      players: { filterIds: { value: [...new Set(injured.map(p => p.id))] }, filterStatsForTopScoringPeriodIds: { value: 1 } },
    });
    const byId = new Map((data.players || []).map(e => [e.id ?? e.player?.id, e.player?.injuryDetails]));
    const d1 = new Date(model.day1 + 'T12:00:00');
    for (const p of injured) {
      const det = byId.get(p.id);
      if (!det) continue;
      p.outForSeason = !!det.outForSeason;
      p.injuryType = det.type || null;
      const r = det.expectedReturnDate;
      if (Array.isArray(r) && r.length >= 3) {
        const back = new Date(r[0], r[1] - 1, r[2], 12);
        p.returnDate = back.toLocaleDateString('en-CA');
        p.returnSP = Math.round((back - d1) / 864e5) + 1;
      }
    }
  } catch (e) {
    console.warn('Injury return dates unavailable', e);
  }
}

const etDate = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
function shiftISO(iso, days) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString('en-CA');
}

function normalize(L, P, F, season, leagueId) {
  const S = L.settings || {};
  // Score players with the league's own points per stat. Category leagues get ESPN's
  // standard points scoring as an estimate.
  const scoringType = S.scoringSettings?.scoringType || 'H2H_POINTS';
  const items = S.scoringSettings?.scoringItems || [];
  const isPoints = /POINTS/.test(scoringType) && items.length > 0;
  const pts = {};
  if (isPoints) for (const it of items) pts[it.statId] = (pts[it.statId] || 0) + it.points;
  else Object.assign(pts, DEFAULT_POINTS);
  const slotCounts = S.rosterSettings?.lineupSlotCounts || {};
  const starters = Object.entries(slotCounts)
    .filter(([k]) => +k !== 12 && +k !== 13)
    .reduce((a, [, v]) => a + v, 0) || 10;
  const sched = S.scheduleSettings || {};

  // NBA schedule: proTeams[id].games[scoringPeriodId] = { opp, home }
  const proTeams = {};
  let anchor = null; // earliest (scoringPeriod, date) pair, used to map periods -> calendar days
  for (const t of P.settings?.proTeams || []) {
    if (!t.id) continue;
    const games = {};
    for (const [spk, list] of Object.entries(t.proGamesByScoringPeriod || {})) {
      const g = list?.[0];
      if (!g) continue;
      const home = g.homeProTeamId === t.id;
      games[spk] = { opp: home ? g.awayProTeamId : g.homeProTeamId, home, start: g.date || null };
      if (g.date && (!anchor || +spk < anchor.sp)) anchor = { sp: +spk, date: g.date };
    }
    proTeams[t.id] = { abbrev: (t.abbrev || PRO_ABBR[t.id] || '').toUpperCase(), name: `${t.location || ''} ${t.name || ''}`.trim(), games };
  }
  const day1 = anchor ? shiftISO(etDate(anchor.date), -(anchor.sp - 1)) : new Date().toLocaleDateString('en-CA');

  const teams = (L.teams || []).map(t => {
    const rec = t.record?.overall || {};
    return {
      id: t.id,
      name: t.name || `${t.location || ''} ${t.nickname || ''}`.trim() || `Team ${t.id}`,
      abbrev: t.abbrev || '',
      logo: t.logo || null,
      owners: t.owners || (t.primaryOwner ? [t.primaryOwner] : []),
      wins: rec.wins || 0, losses: rec.losses || 0, ties: rec.ties || 0,
      pf: rec.pointsFor || t.points || 0, pa: rec.pointsAgainst || 0,
      seed: t.playoffSeed || null,
      acq: t.transactionCounter?.matchupAcquisitionTotals || {},
      // Season move counts (for the Fun tab); null when ESPN doesn't send them.
      moves: {
        adds: t.transactionCounter?.acquisitions ?? null, drops: t.transactionCounter?.drops ?? null,
        trades: t.transactionCounter?.trades ?? null, ir: t.transactionCounter?.moveToIR ?? null,
        lineup: t.transactionCounter?.moveToActive ?? null,
      },
      roster: (t.roster?.entries || [])
        .map(e => normPlayer(e.playerPoolEntry?.player, { slot: e.lineupSlotId, season, pts, acqType: e.acquisitionType, acqDate: e.acquisitionDate }))
        .filter(Boolean),
    };
  });

  const side = s => s && { teamId: s.teamId, pts: s.totalPointsLive ?? s.totalPoints ?? 0,
    // Points per day (scoring period) so far, when ESPN sends them.
    byDay: s.pointsByScoringPeriod && typeof s.pointsByScoringPeriod === 'object'
      ? Object.fromEntries(Object.entries(s.pointsByScoringPeriod).map(([k, v]) => [+k, +v || 0])) : null };
  const matchups = (L.schedule || []).map(m => ({
    period: m.matchupPeriodId,
    home: side(m.home),
    away: side(m.away),
    winner: m.winner,
    tier: m.playoffTierType || null, // NONE (regular season), WINNERS_BRACKET, *_CONSOLATION_LADDER
  }));

  const freeAgents = (F.players || [])
    .map(e => normPlayer(e.player, { status: e.status, season, pts }))
    .filter(Boolean);

  const periods = buildPeriods(sched.matchupPeriods || {}, proTeams, day1);
  const currentSP = L.scoringPeriodId || L.status?.latestScoringPeriod || 1;
  const currentPeriod = L.status?.currentMatchupPeriod || 1;
  applyPlayedDays(periods, L.schedule, currentPeriod, day1);
  // If our rebuilt calendar disagrees with ESPN about which matchup today is in,
  // trust ESPN's period number and use the rebuilt days that contain today.
  if (periods[currentPeriod] && !periods[currentPeriod].includes(currentSP)) {
    const hit = Object.values(periods).find(days => days.includes(currentSP));
    if (hit) periods[currentPeriod] = hit;
  }

  return {
    demo: false,
    leagueId: String(leagueId),
    season,
    name: S.name || `League ${leagueId}`,
    currentSP,
    currentPeriod,
    regularPeriods: sched.matchupPeriodCount || Object.keys(periods).length,
    playoffTeamCount: sched.playoffTeamCount || 4,
    periods,
    starters,
    slotCounts,
    acqLimit: S.acquisitionSettings?.matchupAcquisitionLimit ?? -1,
    scoringType,
    pointsEstimate: !isPoints,
    scoring: Object.entries(pts).map(([statId, points]) => ({ statId: +statId, points })).filter(x => x.points),
    playoffRoundLength: sched.playoffMatchupPeriodLength || 1,
    playoffSeeding: sched.playoffSeedingRule || '',
    playoffReseed: !!sched.playoffReseed,
    day1,
    teams,
    matchups,
    freeAgents,
    poolFAs: null, // set on the analysis copy (all free agents, incl. hidden ones)
    lineupDay: null, // scoring period the lineup slots are for (set by applyTodaysLineups)
    proTeams,
    myTeamId: null,
  };
}

// ESPN basketball's matchupPeriods maps each matchup to fantasy *week* numbers
// (e.g. {1:[1], ..., 21:[22,23]}), not days. ESPN doesn't expose week -> day, so we
// rebuild it: Mon–Sun weeks from opening night (the opening week is its own matchup,
// even if it's short), then merge the All-Star break week and the lightest weeks into
// their neighbours until the count matches. Leagues whose map already lists days
// (values far above the number of weeks) are used as-is. Days a league has actually
// played override all of this (see applyPlayedDays).
function buildPeriods(matchupPeriods, proTeams, day1) {
  const gameDays = new Set();
  for (const t of Object.values(proTeams)) for (const sp of Object.keys(t.games)) gameDays.add(+sp);
  const lastSP = Math.max(0, ...gameDays);
  const units = Math.max(0, ...Object.values(matchupPeriods).flat().map(Number));
  if (!lastSP || !units) return {};
  if (units > 40) {
    return Object.fromEntries(Object.entries(matchupPeriods).map(([id, l]) => [id, l.map(Number)]));
  }

  const weekday = new Date(day1 + 'T12:00:00').getDay(); // 0 = Sunday
  const weeks = [];
  let cur = [];
  for (let sp = 1; sp <= lastSP; sp++) {
    cur.push(sp);
    if ((weekday + sp - 1) % 7 === 0) { weeks.push(cur); cur = []; } // ends on Sunday
  }
  if (cur.length) weeks.push(cur);

  const games = w => w.filter(sp => gameDays.has(sp)).length;
  if (weeks.length > units) {
    // All-Star break: the longest run of days with no NBA games, searched only from
    // mid-January on (December has holes where NBA Cup games aren't scheduled yet).
    const start = new Date(day1 + 'T12:00:00');
    const midJan = new Date(start.getFullYear() + 1, 0, 15, 12);
    const fromSP = Math.max(1, Math.round((midJan - start) / 864e5) + 1);
    let best = { len: 0, sp: 0 }, run = 0;
    for (let sp = fromSP; sp <= lastSP; sp++) {
      run = gameDays.has(sp) ? 0 : run + 1;
      if (run > best.len) best = { len: run, sp: sp - run + 1 };
    }
    const i = weeks.findIndex(w => w.includes(best.sp));
    if (best.len >= 3 && i >= 1 && i < weeks.length - 1) weeks.splice(i, 2, [...weeks[i], ...weeks[i + 1]]);
  }
  while (weeks.length > units) {
    // Lightest remaining week (never the opening week) joins the week after it.
    let i = 1;
    for (let k = 1; k < weeks.length - 1; k++) if (games(weeks[k]) < games(weeks[i])) i = k;
    weeks.splice(i, 2, [...weeks[i], ...weeks[i + 1]]);
  }

  const periods = {};
  for (const [id, list] of Object.entries(matchupPeriods)) {
    periods[id] = list.flatMap(u => weeks[u - 1] || []);
  }
  return periods;
}

// Ground truth from the league itself: every matchup ESPN has scored lists the days it
// covered (pointsByScoringPeriod). Finished matchups get exactly those days; the current
// one keeps its real start and runs to the estimated end (or the Sunday after today).
function applyPlayedDays(periods, schedule, currentPeriod, day1) {
  const seen = {};
  for (const m of schedule || []) {
    for (const side of [m.home, m.away]) {
      for (const k of Object.keys(side?.pointsByScoringPeriod || {})) (seen[m.matchupPeriodId] ||= new Set()).add(+k);
    }
  }
  const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
  const sundayOnOrAfter = sp => {
    const wd = new Date(day1 + 'T12:00:00');
    wd.setDate(wd.getDate() + sp - 1);
    return sp + ((7 - wd.getDay()) % 7);
  };
  for (const [id, set] of Object.entries(seen)) {
    const days = [...set].sort((a, b) => a - b);
    if (!days.length) continue;
    const first = days[0], last = days[days.length - 1];
    if (+id < currentPeriod) periods[id] = range(first, last);
    else if (+id === currentPeriod) {
      const guess = periods[id] || [];
      const end = guess.length && guess[0] === first ? guess[guess.length - 1] : sundayOnOrAfter(last);
      periods[id] = range(first, Math.max(end, last));
    }
  }
}

function normPlayer(p, { slot = null, status = null, season, pts, acqType = null, acqDate = null }) {
  if (!p) return null;
  const stats = {};
  for (const s of p.stats || []) {
    let key = null;
    if (s.seasonId === season && s.statSourceId === 0) key = SPLIT[s.statSplitTypeId];
    else if (s.seasonId === season && s.statSourceId === 1 && s.statSplitTypeId === 0) key = 'proj';
    else if (s.seasonId === season - 1 && s.statSourceId === 0 && s.statSplitTypeId === 0) key = 'prev';
    if (!key || stats[key]) continue;
    const gp = Number(s.stats?.[GP_STAT]) || 0;
    // Compute from per-game averages with the league's scoring when we can, so every
    // number matches this league's rules; ESPN's own appliedAverage is the fallback.
    // Only scored stats count, and ESPN sends ratio stats as the string "Infinity" when a
    // player has no turnovers — skip anything that isn't a finite number.
    let avg = null;
    if (s.averageStats && Object.keys(s.averageStats).length) {
      avg = 0;
      for (const [k, raw] of Object.entries(s.averageStats)) {
        const v = Number(raw);
        if (pts[k] && Number.isFinite(v)) avg += pts[k] * v;
      }
    }
    if (avg == null || !Number.isFinite(avg)) avg = Number.isFinite(s.appliedAverage) ? s.appliedAverage : null;
    if (avg == null && Number.isFinite(s.appliedTotal) && gp) avg = s.appliedTotal / gp;
    if (avg == null || (key !== 'proj' && !gp && !avg)) continue;
    const min = Number(s.averageStats?.[MIN_STAT]);
    stats[key] = { avg: Math.round(avg * 10) / 10, gp, min: Number.isFinite(min) && min > 0 ? Math.round(min * 10) / 10 : null };
  }
  return {
    id: p.id,
    name: p.fullName || `${p.firstName || ''} ${p.lastName || ''}`.trim(),
    proTeamId: p.proTeamId,
    pos: POS[p.defaultPositionId] || '',
    eligible: (p.eligibleSlots || []).filter(x => x <= 4).map(x => SLOT[x]),
    slots: (p.eligibleSlots || []).filter(x => x < 12),
    injury: p.injuryStatus || (p.injured ? 'OUT' : 'ACTIVE'),
    owned: p.ownership?.percentOwned ?? null,
    outForSeason: false, injuryType: null, returnDate: null, returnSP: null, // filled by addInjuryReturns
    adp: p.ownership?.averageDraftPosition || null,
    auction: p.ownership?.auctionValueAverage ?? null,
    espnRank: p.draftRanksByRankType?.STANDARD?.rank || null,
    newsAt: p.lastNewsDate || null,
    ownedChange: p.ownership?.percentChange ?? null,
    slot,
    status,
    // How and when the current team got them: DRAFT, ADD (waivers / free agency) or TRADE.
    acqType: acqType || null,
    acqDate: Number.isFinite(acqDate) ? acqDate : null,
    stats,
  };
}
