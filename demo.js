// Sample league in the same shape loadLeague() returns, so every tab works without an ESPN account.
import { PRO_ABBR, DEFAULT_POINTS } from './api.js';

const FIRST = ['Jalen', 'Marcus', 'Devin', 'Tyrese', 'Andre', 'Malik', 'Jordan', 'Cam', 'Darius', 'Isaiah', 'Kris', 'Trey', 'Miles', 'Nico', 'Theo', 'Rico', 'Dante', 'Zion', 'Corey', 'Luka', 'Shai', 'Evan', 'Bam', 'Jaden', 'Keon', 'Amari', 'Xavier', 'Quentin', 'Bryce', 'Omar'];
const LAST = ['Hale', 'Brooks', 'Carter', 'Vance', 'Ellis', 'Monroe', 'Price', 'Fields', 'Reyes', 'Holt', 'Banks', 'Sutton', 'Grant', 'Pierce', 'Wade', 'Mercer', 'Dawson', 'Okafor', 'Lindqvist', 'Barros', 'Kimura', 'Nash', 'Rowe', 'Tate', 'Whitfield', 'Quarles', 'Ibeh', 'Santos', 'Lowry', 'Fox'];
const TEAMS = ['Dunk Dynasty', 'Pick & Roll Tide', 'Splash Zone', 'The Glass Cleaners', 'Fast Break Fiends', 'Triple Double Trouble', 'Bench Mob', 'Brick City', 'Euro Steppers', 'Box Out Bandits'];
const POS = ['PG', 'SG', 'SF', 'PF', 'C'];
// Lineup slots each base position can fill (PG=0, SG=1, SF=2, PF=3, C=4, G=5, F=6,
// SG/SF=7, G/F=8, PF/C=9, F/C=10, UTIL=11).
const POS_SLOTS = { PG: [0, 5, 11], SG: [1, 5, 7, 8, 11], SF: [2, 6, 7, 8, 11], PF: [3, 6, 9, 10, 11], C: [4, 9, 10, 11] };
const ELIG = { PG: ['PG', 'SG'], SG: ['PG', 'SG', 'SF'], SF: ['SG', 'SF', 'PF'], PF: ['SF', 'PF'], C: ['PF', 'C'] };

export function makeDemo() {
  let seed = 7;
  const r = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const rand = (a, b) => a + (b - a) * r();
  const int = (a, b) => Math.floor(rand(a, b + 1));
  const pick = a => a[int(0, a.length - 1)];

  const REG = 20, PO = 3, total = (REG + PO) * 7;
  const periods = {};
  for (let i = 1; i <= REG + PO; i++) periods[i] = Array.from({ length: 7 }, (_, k) => (i - 1) * 7 + k + 1);
  const currentPeriod = 5, currentSP = (currentPeriod - 1) * 7 + 3;
  const d1 = new Date(); d1.setHours(12); d1.setDate(d1.getDate() - (currentSP - 1));

  const proTeams = {};
  for (let id = 1; id <= 30; id++) proTeams[id] = { abbrev: PRO_ABBR[id], name: '', games: {} };
  for (let sp = 1; sp <= total; sp++) {
    const ids = Array.from({ length: 30 }, (_, i) => i + 1).sort(() => r() - 0.5);
    const n = int(3, 13);
    for (let j = 0; j < n; j++) {
      const [a, b] = [ids[2 * j], ids[2 * j + 1]];
      proTeams[a].games[sp] = { opp: b, home: true };
      proTeams[b].games[sp] = { opp: a, home: false };
    }
  }

  let pid = 1;
  const usedNames = new Set();
  const player = (base, extra) => {
    let name;
    do name = `${pick(FIRST)} ${pick(LAST)}`; while (usedNames.has(name));
    usedNames.add(name);
    const pos = pick(POS);
    const inj = r();
    const gp = 0; // set below from the team's real games played
    const l15 = base * rand(0.78, 1.25);
    return {
      id: pid++, name, proTeamId: int(1, 30), pos, eligible: ELIG[pos], slots: [...new Set(ELIG[pos].flatMap(x => POS_SLOTS[x]))],
      injury: inj < 0.05 ? 'OUT' : inj < 0.11 ? 'DAY_TO_DAY' : 'ACTIVE',
      outForSeason: false, injuryType: null, returnDate: null, returnSP: null,
      owned: null, ownedChange: null, newsAt: null, adp: null, auction: null, espnRank: null,
      slot: null, status: null, acqType: null, acqDate: null,
      stats: {
        season: { avg: +base.toFixed(1), gp },
        l7: { avg: +(base * rand(0.7, 1.3)).toFixed(1), gp: int(2, 4) },
        l15: { avg: +l15.toFixed(1), gp: int(5, 8) },
        l30: { avg: +((base + l15) / 2).toFixed(1), gp },
        proj: { avg: +(base * rand(0.92, 1.08)).toFixed(1), gp: 70 },
        prev: { avg: +(base * rand(0.85, 1.1)).toFixed(1), gp: int(50, 80) },
      },
      ...extra,
    };
  };
  // Games played consistent with the schedule: regulars play ~85–100% of team games.
  const teamPlayed = id => Object.keys(proTeams[id].games).filter(sp => +sp < currentSP).length;
  const setGp = p => {
    const g = Math.round(teamPlayed(p.proTeamId) * rand(0.85, 1));
    for (const k of ['season', 'l30']) p.stats[k].gp = g;
    p.stats.l15.gp = Math.min(g, int(5, 8));
  };
  const TYPES = ['Ankle', 'Knee', 'Hamstring', 'Back', 'Calf', 'Wrist'];
  // Injured players get ESPN-style return info: most have an expected date.
  const injure = p => {
    p.injury = 'OUT';
    p.injuryType = pick(TYPES);
    if (r() < 0.75) {
      p.returnSP = currentSP + int(1, 24);
      const d = new Date(d1); d.setDate(d.getDate() + p.returnSP - 1);
      p.returnDate = d.toLocaleDateString('en-CA');
    }
  };

  // Snake-draft 14 players onto each of 10 teams.
  const values = Array.from({ length: 140 }, () => 14 + 38 * r() ** 1.6).sort((a, b) => b - a);
  const teams = TEAMS.map((name, i) => ({
    id: i + 1, name, abbrev: name.split(' ').map(w => w[0]).join('').slice(0, 4).toUpperCase(),
    owners: [], wins: 0, losses: 0, ties: 0, pf: 0, pa: 0, seed: null, acq: { [currentPeriod]: int(0, 3) },
    moves: { adds: null, drops: null, trades: null, ir: null, lineup: null }, roster: [],
  }));
  values.forEach((v, i) => {
    const round = Math.floor(i / 10), k = i % 10;
    teams[round % 2 ? 9 - k : k].roster.push(player(v, { owned: +rand(55, 100).toFixed(1), ownedChange: +rand(-2, 2).toFixed(1) }));
  });
  const SLOTS = [0, 1, 2, 3, 4, 5, 6, 11, 11, 11, 12, 12, 12, 13];
  for (const t of teams) t.roster.forEach(setGp);
  for (const t of teams) {
    t.roster.sort(() => r() - 0.5);
    t.roster.forEach((p, i) => { p.slot = SLOTS[i]; });
    injure(t.roster.find(p => p.slot === 13));
    for (const p of t.roster) if (p.injury === 'OUT' && !p.injuryType) injure(p);
  }

  const freeAgents = Array.from({ length: 160 }, () => player(6 + 22 * r() ** 1.4, {
    owned: +rand(0, 45).toFixed(1), ownedChange: +rand(-4, 9).toFixed(1), status: r() < 0.15 ? 'WAIVERS' : 'FREEAGENT',
  }));
  freeAgents.forEach(setGp);
  // Draft position / ESPN rank from last season (with some noise), like real ADP.
  [...teams.flatMap(t => t.roster), ...freeAgents]
    .sort((a, b) => (b.stats.prev.avg + rand(-4, 4)) - (a.stats.prev.avg + rand(-4, 4)))
    .forEach((p, i) => { p.espnRank = i + 1; p.adp = i < 170 ? +((i + 1) * rand(0.85, 1.2)).toFixed(1) : null; p.auction = Math.max(0, +(60 - i * 0.45).toFixed(1)); });
  for (const p of freeAgents) if (p.injury === 'OUT') injure(p);

  // Round-robin schedule (circle method).
  const matchups = [];
  const ids = teams.map(t => t.id);
  for (let wk = 1; wk <= REG; wk++) {
    const rot = [ids[0], ...ids.slice(1).map((_, i) => ids[1 + ((i + wk - 1) % 9)])];
    for (let j = 0; j < 5; j++) {
      const home = rot[j], away = rot[9 - j];
      let hp = 0, ap = 0, winner = 'UNDECIDED';
      if (wk < currentPeriod) {
        hp = Math.round(rand(950, 1400)); ap = Math.round(rand(950, 1400));
        winner = hp > ap ? 'HOME' : 'AWAY';
        const H = teams[home - 1], Aw = teams[away - 1];
        H.pf += hp; H.pa += ap; Aw.pf += ap; Aw.pa += hp;
        if (hp > ap) { H.wins++; Aw.losses++; } else { Aw.wins++; H.losses++; }
      } else if (wk === currentPeriod) {
        hp = Math.round(rand(330, 480)); ap = Math.round(rand(330, 480));
      }
      // Points per day so far this week (deterministic split, so the rest of the demo doesn't change).
      const split = (pts, tid) => {
        const played = (wk === currentPeriod ? periods[wk] : []).filter(sp => sp < currentSP);
        if (!played.length) return null;
        const w = played.map(sp => 2 + ((sp * 7 + tid * 3) % 5));
        const tot = w.reduce((a, b) => a + b, 0);
        return Object.fromEntries(played.map((sp, i) => [sp, Math.round(pts * w[i] / tot)]));
      };
      matchups.push({ period: wk, home: { teamId: home, pts: hp, byDay: split(hp, home) }, away: { teamId: away, pts: ap, byDay: split(ap, away) }, winner });
    }
  }

  // How each rostered player was acquired (separate RNG: the rest of the demo is unchanged).
  // Most were drafted the day before the season; a few came off waivers; three trades.
  let seed2 = 99;
  const r2 = () => ((seed2 = (seed2 * 1664525 + 1013904223) >>> 0) / 4294967296);
  const int2 = (a, b) => Math.floor(a + (b - a + 1) * r2());
  const at = sp => { const d = new Date(d1); d.setDate(d.getDate() + sp - 1); d.setHours(int2(8, 22), int2(0, 59), 0, 0); return d.getTime(); };
  const draftDay = at(0);
  for (const t of teams) {
    for (const p of t.roster) { p.acqType = 'DRAFT'; p.acqDate = draftDay; }
    const adds = int2(1, 4);
    t.roster.slice().sort((a, b) => a.stats.season.avg - b.stats.season.avg).slice(0, adds)
      .forEach(p => { p.acqType = 'ADD'; p.acqDate = at(int2(2, currentSP - 1)); });
    t.moves = { adds: adds + int2(0, 14), drops: adds + int2(0, 14), trades: 0, ir: int2(0, 4), lineup: int2(8, 70) };
  }
  const trades = [];
  for (const [a, b, ga, gb] of [[1, 6, 1, 2], [3, 9, 1, 1], [4, 7, 2, 1]]) {
    const when = at(int2(4, currentSP - 2));
    const pickN = (t, n) => t.roster.filter(p => p.acqType === 'DRAFT' && p.slot !== 13).sort(() => r2() - 0.5).slice(0, n);
    const gotA = pickN(teams[a - 1], ga), gotB = pickN(teams[b - 1], gb);
    for (const p of [...gotA, ...gotB]) { p.acqType = 'TRADE'; p.acqDate = when; }
    trades.push({ at: when, moves: [...gotA.map(p => ({ id: p.id, from: b, to: a })), ...gotB.map(p => ({ id: p.id, from: a, to: b }))] });
    teams[a - 1].moves.trades++; teams[b - 1].moves.trades++;
  }
  // Two that have moved on since: team 1 also got a player it later dropped, and the
  // player team 3 got from team 9 had come to team 9 from team 5 in an earlier trade.
  const dropped = freeAgents.slice().sort((x, y) => y.stats.season.avg - x.stats.season.avg)[2];
  trades[0].moves.push({ id: dropped.id, from: 6, to: 1 });
  const flipped = trades[1].moves.find(x => x.to === 3).id;
  const back = teams[4].roster.find(p => p.acqType === 'DRAFT' && p.slot !== 13);
  const early = Math.min(trades[1].at - 2 * 864e5, at(6));
  Object.assign(back, { acqType: 'TRADE', acqDate: early });
  trades.push({ at: early, moves: [{ id: flipped, from: 5, to: 9 }, { id: back.id, from: 9, to: 5 }] });
  teams[4].moves.trades++; teams[8].moves.trades++;

  // Minutes per split and game logs (separate RNG, so everything above stays the same).
  // Each player gets a usual minutes load, a few games cut short, the odd freak night, and
  // some players a recent role change, so the smart blend has something to chew on.
  let seed3 = 7;
  const r3 = () => ((seed3 = (seed3 * 1664525 + 1013904223) >>> 0) / 4294967296);
  let logStart = Infinity;
  for (const p of [...teams.flatMap(t => t.roster), ...freeAgents]) {
    const avg = p.stats.season.avg, gp = p.stats.season.gp;
    const M = Math.max(10, Math.min(37, 10 + avg * 0.55));
    const role = r3() < 0.15 ? (r3() < 0.5 ? 1.25 : 0.75) : 1; // minutes lately vs before
    const teamGames = Object.keys(proTeams[p.proTeamId].games).map(Number).filter(sp => sp < currentSP).sort((a, b) => a - b);
    const played = teamGames.filter(() => r3() < gp / Math.max(1, teamGames.length)).slice(-20);
    p.log = played.map((sp, i) => {
      const recent = i >= played.length - 6;
      let min = Math.min(40, M * (recent ? role : 1)) * (0.88 + 0.24 * r3());
      if (r3() < 0.04) min *= 0.3; // left early
      let pts = (avg / M) * min * (0.75 + 0.5 * r3());
      if (r3() < 0.03) pts *= 2.1; // freak night
      return [sp, Math.round(pts * 10) / 10, Math.round(Math.min(48, min) * 10) / 10];
    });
    if (p.log.length) logStart = Math.min(logStart, p.log[0][0]);
    p.logChecked = true;
    for (const k of ['season', 'l30', 'l15', 'l7']) if (p.stats[k]) p.stats[k].min = Math.round(Math.min(40, M * (k === 'season' ? 1 : role)) * 10) / 10;
  }

  return {
    demo: true, leagueId: 'demo', season: 2027, name: 'Demo League', logStart: Number.isFinite(logStart) ? logStart : null,
    currentSP, currentPeriod, regularPeriods: REG, playoffTeamCount: 6,
    periods, starters: 10, slotCounts: { 0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 11: 3, 12: 3, 13: 1 },
    acqLimit: 4, day1: d1.toLocaleDateString('en-CA'),
    scoringType: 'H2H_POINTS', pointsEstimate: false, playoffRoundLength: 1, playoffSeeding: 'H2H_RECORD',
    scoring: Object.entries(DEFAULT_POINTS).map(([statId, points]) => ({ statId: +statId, points })),
    teams, matchups, freeAgents, poolFAs: null, proTeams, myTeamId: 1, trades, tradePlayers: [],
  };
}
