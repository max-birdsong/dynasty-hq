// Builds the full model for every league: rosters, picks, FC + TAT values, projections, simulation, power rankings.
import * as api from './api.js';
import { state, settings, save, nick, latestTat, recordHistory } from './state.js';
import { parseLines, tierValues, valueRows, normName } from './tatparse.js';
import { startSlots, neededPositions, scoreStats, bestLineup } from './lineup.js';
import { simulate, DEFAULT_PARAMS } from './sim.js';
import { calibrate } from './calib.js';
import { pool, sum } from './util.js';
import { cget, cset } from './db.js';

export const M = { ready: false, leagues: [], players: {}, season: null, week: 1, errors: [], projSource: 'sleeper' };
const ORD = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 5: '5th' };
const INJ_OUT = new Set(['IR', 'PUP', 'Sus', 'NA', 'DNR', 'COV']);

export const isPick = k => k.startsWith('k:');
export const pid = k => k.slice(2);

// ---------------- loading ----------------
export async function loadAll(progress = () => {}) {
  M.errors = [];
  // calculator values (KTC / FC / DP / FantasyPros): trade verdicts, and DP value feeds future win equity
  const calcsP = fetch('data/calcs.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
  progress('Sleeper state');
  const st = await api.nflState();
  M.season = st.league_season || st.season;
  M.week = st.season_type === 'regular' ? Math.max(1, st.week || 1) : st.season_type === 'post' ? 18 : 1;
  M.seasonType = st.season_type;

  progress('Finding your leagues');
  const me = await api.userByName(settings().username);
  if (!me) throw new Error(`Sleeper user "${settings().username}" not found`);
  M.me = me;
  const leagues = (await api.userLeagues(me.user_id, M.season)).filter(l => !settings().hidden.includes(l.league_id));

  progress('Player database');
  M.players = await api.players();

  progress('Pick value curve');
  M.slotShape = await loadSlotShape();
  progress('FantasyCalc values');
  const formats = new Map();
  for (const l of leagues) {
    const f = fmtOf(l);
    if (!formats.has(f.key)) formats.set(f.key, f);
  }
  formats.set('12-2-1', { key: '12-2-1', numTeams: 12, numQbs: 2, ppr: 1 }); // Sanderson's own format
  M.fc = {};
  await pool([...formats.values()], 3, async f => {
    try { M.fc[f.key] = indexFc(await api.fcValues(f.numTeams, f.numQbs, f.ppr)); }
    catch (e) { M.errors.push('FantasyCalc ' + f.key + ': ' + e.message); M.fc[f.key] = indexFc([]); }
  });

  progress('Projections');
  await loadProjections(leagues);

  progress('League data');
  M.leagues = (await pool(leagues, 3, l => buildLeague(l).catch(e => { M.errors.push(l.name + ': ' + e.message); return null; }))).filter(Boolean);
  M.leagues.sort((a, b) => a.nick.localeCompare(b.nick));

  applyTat();
  progress('Calibrating simulator on your leagues');
  const sources = M.leagues.map(L => ({ id: L.id, season: L.season, scoring: L.scoring, slots: L.slots, pastMatchups: L.pastMatchups, proj: M.projPast, current: true }));
  progress('Loading last season for calibration');
  try { sources.push(...await previousSeasons(M.leagues)); } catch (e) { console.warn('previous seasons', e); }
  M.calib = calibrate(sources, M.players, posOf);
  progress('Simulating seasons');
  // season simulations are reused until something they depend on changes (rosters, records, projections, settings)
  for (const L of M.leagues) {
    const key = `sim:${L.id}:${simFp(L)}`, hit = await cget(key).catch(() => null);
    if (hit) { L.sim = hit; assignPickSlots(L); }
    else { runSim(L); cset(key, L.sim).catch(() => {}); }
    await new Promise(r => setTimeout(r, 0)); // keep the page responsive between leagues
  }
  // fitted playoff luck is cached per NFL week (it barely moves); refit in the background when a new week starts
  const cached = settings().sim.playoffFit;
  if (cached && cached.key === `${M.season}-${M.week}` && cached.check?.model) M.seedCheck = cached.check;
  else M.needsPlayoffFit = true;
  for (const L of M.leagues) { computePower(L); snapshotHistory(L); }
  await mergeSnapshots().catch(() => {});
  if (!M.calcs?.dp) M.calcs = (await calcsP) || M.calcs;
  M.ready = true;
  M.loadedAt = new Date();
  return M;
}

function fmtOf(l) {
  const sf = (l.roster_positions || []).includes('SUPER_FLEX') || (l.roster_positions || []).filter(p => p === 'QB').length > 1;
  const ppr = l.scoring_settings?.rec ?? 1;
  const numTeams = l.total_rosters || l.settings?.num_teams || 12;
  return { key: `${numTeams}-${sf ? 2 : 1}-${ppr}`, numTeams, numQbs: sf ? 2 : 1, ppr };
}

function indexFc(arr) {
  const byId = new Map(), picks = new Map(), byName = new Map();
  for (const x of arr || []) {
    const p = x.player || {};
    if (p.position === 'PICK') { picks.set(p.name, x.value); continue; }
    const rec = { fcId: p.id, value: x.value, name: p.name, pos: p.position, age: p.maybeAge, team: p.maybeTeam, trend: x.trend30Day, rank: x.overallRank, redraft: x.redraftValue };
    if (p.sleeperId) byId.set(String(p.sleeperId), rec);
    byName.set(normName(p.name) + '|' + p.position, p.sleeperId ? String(p.sleeperId) : null);
  }
  return { byId, picks, byName };
}

// ---------------- projections ----------------
async function loadProjections(leagues) {
  const pos = new Set();
  for (const l of leagues) neededPositions(l.roster_positions || []).forEach(p => pos.add(p));
  const positions = [...pos];
  M.positions = positions;
  M.lastWeek = 17;
  M.proj = {};
  const weeks = [];
  for (let w = M.week; w <= M.lastWeek; w++) weeks.push(w);
  const res = await pool(weeks, 4, w => api.weekProjections(M.season, w, positions));
  weeks.forEach((w, i) => { if (res[i]) M.proj[w] = res[i]; });
  M.projSource = Object.keys(M.proj).length ? 'sleeper' : 'average';
  // projections for weeks already played, used to calibrate the simulator
  M.projPast = {};
  const past = []; for (let w = 1; w < M.week; w++) past.push(w);
  const pr = await pool(past, 4, w => api.weekProjections(M.season, w, positions, 30 * 86400e3).catch(() => null));
  past.forEach((w, i) => { if (pr[i]) M.projPast[w] = pr[i]; });
}

function posOf(id) {
  const p = M.players[id];
  if (!p) return [];
  return p.fantasy_positions?.length ? p.fantasy_positions : [p.position];
}

// Last season's leagues (linked through previous_league_id): far more data for calibrating the simulator,
// and full 14-week regular seasons, which matter most for measuring season-long error. Cached for a year.
async function previousSeasons(leagues) {
  const YEAR = 365 * 86400e3;
  const prevSeason = +M.season - 1;
  const prevs = leagues.map(L => L.lg.previous_league_id).filter(id => id && id !== '0');
  if (!prevs.length) return [];
  const lgs = (await pool(prevs, 3, id => api.league(id).catch(() => null))).filter(Boolean);
  const maxWeek = Math.max(...lgs.map(l => (l.settings?.playoff_week_start || 15) - 1));
  const weeks = Array.from({ length: maxWeek }, (_, i) => i + 1);
  const projArr = await pool(weeks, 4, w => api.weekProjections(prevSeason, w, M.positions, YEAR).catch(() => null));
  const proj = {}; weeks.forEach((w, i) => { if (projArr[i]) proj[w] = projArr[i]; });
  if (!Object.keys(proj).length) return [];
  const out = [];
  for (const l of lgs) {
    // your record last season, for the "one-year reload" check
    const cur = leagues.find(L => L.lg.previous_league_id === l.league_id);
    const ros = cur ? await api.rosters(l.league_id).catch(() => []) : [];
    const mineR = ros.find(r => r.owner_id === M.me.user_id);
    if (cur && mineR) { const s = mineR.settings || {}, g = (s.wins || 0) + (s.losses || 0) + (s.ties || 0); cur.prevRecord = { wins: s.wins || 0, losses: s.losses || 0, winPct: g ? (s.wins + 0.5 * (s.ties || 0)) / g : 0.5 }; }
    const n = (l.settings?.playoff_week_start || 15) - 1;
    const ws = Array.from({ length: n }, (_, i) => i + 1);
    const mus = await pool(ws, 4, w => api.matchups(l.league_id, w, true).catch(() => []));
    const pastMatchups = {}; ws.forEach((w, i) => { if (mus[i]?.length) pastMatchups[w] = mus[i]; });
    out.push({ id: l.league_id, season: String(prevSeason), scoring: l.scoring_settings || {}, slots: startSlots(l.roster_positions || []), pastMatchups, proj, current: false });
  }
  return out;
}

// ---------------- leagues ----------------
async function buildLeague(lg) {
  const id = lg.league_id;
  const [ros, us, tp] = await Promise.all([api.rosters(id), api.users(id), api.tradedPicks(id)]);
  const f = fmtOf(lg);
  const L = {
    id, lg, name: lg.name, nick: nick(id, lg.name), season: lg.season, fmt: f, fc: M.fc[f.key] || indexFc([]),
    numTeams: ros.length, slots: startSlots(lg.roster_positions || []), rosterSize: (lg.roster_positions || []).filter(p => p !== 'IR').length, scoring: lg.scoring_settings || {},
    playoffStart: lg.settings?.playoff_week_start || 15, playoffTeams: lg.settings?.playoff_teams || 6,
    median: lg.settings?.league_average_match === 1, draftRounds: lg.settings?.draft_rounds || 4,
    draftOrder: settings().draftOrder?.[id] || 'maxpf',
    tradeDeadline: lg.settings?.trade_deadline, tp,
  };
  const uById = Object.fromEntries(us.map(u => [u.user_id, u]));
  L.users = uById;
  L.teams = ros.map(r => {
    const u = uById[r.owner_id] || {};
    const s = r.settings || {};
    return {
      rid: r.roster_id, ownerId: r.owner_id, coOwners: r.co_owners || [],
      owner: u.display_name || 'Orphan', teamName: u.metadata?.team_name || u.display_name || 'Team ' + r.roster_id,
      avatar: u.avatar, players: (r.players || []).map(String), reserve: r.reserve || [], taxi: r.taxi || [],
      wins: s.wins || 0, losses: s.losses || 0, ties: s.ties || 0,
      fpts: (s.fpts || 0) + (s.fpts_decimal || 0) / 100, fptsAgainst: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100,
      ppts: (s.ppts || 0) + (s.ppts_decimal || 0) / 100,
      isMe: r.owner_id === M.me.user_id || (r.co_owners || []).includes(M.me.user_id),
    };
  });
  L.byRid = Object.fromEntries(L.teams.map(t => [t.rid, t]));
  L.me = L.teams.find(t => t.isMe);

  // draft picks currently owned
  const yrs = pickYears(L);
  L.pickYears = yrs;
  for (const t of L.teams) t.picks = [];
  for (const y of yrs) for (let rd = 1; rd <= L.draftRounds; rd++) for (const t of L.teams) {
    const tr = tp.find(x => String(x.season) === String(y) && x.round === rd && x.roster_id === t.rid);
    const owner = tr ? tr.owner_id : t.rid;
    L.byRid[owner]?.picks.push(`k:${y}:${rd}:${t.rid}`);
  }

  // schedule + past weekly scores
  const weeks = [];
  for (let w = 1; w < L.playoffStart; w++) weeks.push(w);
  const mus = await pool(weeks, 4, w => api.matchups(id, w, w < M.week - 1).catch(() => []));
  L.schedule = {}; L.pastPts = {}; L.pastMatchups = {};
  weeks.forEach((w, i) => {
    const arr = mus[i] || [];
    if (w >= M.week) {
      const g = {};
      for (const m of arr) if (m.matchup_id != null) (g[m.matchup_id] ||= []).push(m.roster_id);
      L.schedule[w] = Object.values(g).map(p => [p[0], p[1] ?? null]);
    } else {
      L.pastMatchups[w] = arr;
      for (const m of arr) for (const [pl, pts] of Object.entries(m.players_points || {})) {
        (L.pastPts[pl] ||= []).push(pts);
      }
    }
  });
  L.regWeeks = weeks.filter(w => w >= M.week);
  // finished playoff weeks: real scores, so the simulator replays what already happened instead of guessing it
  L.actual = {};
  const done = []; for (let w = L.playoffStart; w < M.week && w <= M.lastWeek; w++) done.push(w);
  const pm = await pool(done, 4, w => api.matchups(id, w, true).catch(() => []));
  done.forEach((w, i) => { const a = {}; for (const m of pm[i] || []) a[m.roster_id] = m.points || 0; if (Object.keys(a).length) L.actual[w] = a; });
  computeWeekly(L);
  return L;
}

function pickYears(L) {
  const s = +L.season;
  const yrs = new Set([s + 1, s + 2]);
  for (const x of L.tp) if (+x.season > s) yrs.add(+x.season);
  if (L.lg.status === 'pre_draft' || L.lg.status === 'drafting') yrs.add(s);
  return [...yrs].sort().filter(y => y <= s + 3);
}

// points per player per week for this league
export function playerWeekPts(L, id, w) {
  const p = M.players[id];
  if (!p) return 0;
  const proj = M.proj[w];
  if (proj) return scoreStats(proj[id], L.scoring, p.position);
  if (INJ_OUT.has(p.injury_status) || (w === M.week && p.injury_status === 'Out')) return 0;
  const a = L.pastPts[id];
  return a && a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
}

export function teamWeekly(L, ids) {
  const out = {};
  for (let w = M.week; w <= M.lastWeek; w++) {
    const pts = {};
    for (const id of ids) pts[id] = playerWeekPts(L, id, w);
    out[w] = bestLineup(ids, pts, posOf, L.slots).total;
  }
  return out;
}

// For the injury model, per week: the players who matter (starters plus the best bench options), their projected
// points, each starter's value over his replacement, and the healthy lineup total.
export function teamInj(L, ids) {
  const out = {};
  const k = L.slots.length + 6;
  for (let w = M.week; w <= M.lastWeek; w++) {
    const pts = {};
    for (const id of ids) pts[id] = playerWeekPts(L, id, w);
    const cand = ids.filter(id => pts[id] > 0).sort((a, b) => pts[b] - pts[a]).slice(0, k);
    const best = bestLineup(cand, pts, posOf, L.slots);
    const drops = {}, pos = {};
    for (const id of cand) pos[id] = M.players[id]?.position || 'WR';
    for (const s of best.starters) drops[s] = Math.max(0, best.total - bestLineup(cand.filter(x => x !== s), pts, posOf, L.slots).total);
    out[w] = { cand, pts, pos, starters: best.starters, drops, total: best.total };
  }
  return out;
}

function computeWeekly(L) {
  L.weekly = {}; L.inj = {};
  for (const t of L.teams) { L.weekly[t.rid] = teamWeekly(L, t.players); L.inj[t.rid] = teamInj(L, t.players); }
}

export function startersNow(L, ids) {
  const w = Math.min(Math.max(M.week, 1), M.lastWeek);
  const pts = {}; for (const id of ids) pts[id] = playerWeekPts(L, id, w);
  return bestLineup(ids, pts, posOf, L.slots);
}

// ---------------- simulation ----------------
export function simInput(L, weeklyOverride = {}, injOverride = {}) {
  const adj = {};
  if (settings().sim.teamAdj && M.calib?.ok) for (const t of L.teams) adj[t.rid] = M.calib.teamAdj[L.id + ':' + t.rid]?.adj || 0;
  return {
    teams: L.teams.map(t => ({ rid: t.rid, wins: t.wins, losses: t.losses, ties: t.ties, fpts: t.fpts, ppts: t.ppts })),
    draftOrder: L.draftOrder,
    weekly: { ...L.weekly, ...weeklyOverride }, inj: { ...L.inj, ...injOverride }, adj,
    lineupFn: (ids, pts) => bestLineup(ids, pts, posOf, L.slots).total,
    schedule: L.schedule, regWeeks: L.regWeeks, firstWeek: M.week, actual: L.actual,
    playoffStart: L.playoffStart, playoffTeams: L.playoffTeams, median: L.median,
  };
}
export function simParams() {
  const s = settings().sim;
  const base = M.calib?.ok && s.useCalibration ? M.calib.params : { ...DEFAULT_PARAMS, sdWeek: s.sdWeek, sdSeason: s.sdSeason };
  // Calibration uses each week's final pre-game projections. Projecting week 15 from today is less accurate than that,
  // so add a forecast-horizon error on top of whatever season-long error the data shows.
  const horizon = s.horizonSd ?? 0.05;
  return { ...base, baseRateWeight: s.baseRateWeight ?? 0, measuredSeason: base.sdSeason, horizon, sdSeason: Math.sqrt(base.sdSeason ** 2 + horizon ** 2), injRates: { ...DEFAULT_PARAMS.injRates, ...(s.injRates || {}) }, injRecover: s.injRecover };
}
// fingerprints: everything a league's simulation (and, with values, its plan) depends on
function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
export function simFp(L) {
  const S = settings();
  const noFit = (k, v) => k === 'playoffFit' ? undefined : v; // the background seed check writes here; it isn't an input
  return hash(JSON.stringify(['sim2', L.actual, M.week, L.season, S.simRuns, S.sim, S.draftOrder?.[L.id], simParams(),
    L.teams.map(t => [t.rid, t.wins, t.losses, t.ties, Math.round(t.fpts || 0), Math.round(t.ppts || 0), [...t.players].sort().join(',')]),
    Object.entries(L.weekly || {}).map(([r, w]) => [r, Object.values(w).map(x => Math.round(x || 0))])], noFit));
}
export function planFp(L) {
  const S = settings();
  return hash('plan11' + simFp(L) + JSON.stringify([S.leagueMode?.[L.id], S.rules, S.titleAuto, S.titleWorth, S.classes, S.sandersonB2, M.tatSet?.id, L.teams.map(t => [t.rid, Math.round((t.tatTotal || 0) / 100), Math.round((t.fcTotal || 0) / 100), t.picks.join(',')])]));
}

export function runSim(L) {
  L.sim = simulate(simInput(L), { runs: settings().simRuns, params: simParams(), seed: 777 });
  assignPickSlots(L);
}

// Check against real leagues (a test, not an adjustment): in 900 real-money 12-team leagues with 6-team playoffs and
// 2 byes, each bye seed won the title ~29% of the time and each of seeds 3-6 ~10%. The simulator produces seeds too,
// so we ask it the same question on your leagues and show both numbers side by side.
const REAL = { bye: 0.29, non: 0.10 };
async function seedRates(leagues, params, runs) {
  let bye = 0, non = 0, k = 0;
  for (const L of leagues) {
    await new Promise(r => setTimeout(r, 0)); // keep the page responsive
    const r = simulate(simInput(L), { runs, params, seed: 99 });
    const st = r._seedTitle;
    bye += (st[1] + st[2]) / 2; non += (st[3] + st[4] + st[5] + st[6]) / 4; k++;
  }
  return k ? { bye: bye / k, non: non / k, leagues: k } : null;
}
export async function fitPlayoffVariance() {
  const std = M.leagues.filter(L => L.playoffTeams === 6).slice(0, 6);
  if (!std.length) { M.seedCheck = null; return; }
  const r = await seedRates(std, { ...simParams(), baseRateWeight: 0 }, 600);
  M.seedCheck = { model: r, real: REAL, leagues: std.length };
  settings().sim.playoffFit = { key: `${M.season}-${M.week}`, check: M.seedCheck };
  save({ settingsChanged: false });
}

function assignPickSlots(L) {
  // projected next-year draft slot of each team's own pick, from the simulated seasons
  L.draftSlot = {}; L.slotDist = {};
  for (const t of L.teams) { L.draftSlot[t.rid] = L.sim[t.rid].slot; L.slotDist[t.rid] = L.sim[t.rid].slotDist; }
}

// Where a team's pick looks like it will land just from today's standings: what its owner and the market see
export function impliedSlot(L, rid) {
  const order = [...L.teams].sort((a, b) => (a.winPct - b.winPct) || (a.fpts - b.fpts));
  return order.findIndex(t => t.rid === +rid) + 1;
}
// Pick values are a power law: 1.01 is worth far more than 1.04, which is worth a bit more than 1.06.
// FantasyCalc only prices Early/Mid/Late, so within each third we apply the slot-by-slot shape of
// DynastyProcess's rookie pick values (latest class), keeping the market's level for each third.
async function loadSlotShape() {
  try {
    const dp = await fetch('data/history/dp-values.json', { cache: 'no-cache' }).then(r => r.json());
    const K = dp.picks.sf, i = dp.dates.length - 1;
    const years = [...new Set(Object.keys(K).map(k => (k.match(/^(\d{4}) Pick 1\.01$/) || [])[1]).filter(Boolean))].sort();
    const out = {};
    for (const rd of [1, 2]) {
      for (const y of years.reverse()) {
        const v = Array.from({ length: 12 }, (_, s) => (K[`${y} Pick ${rd}.${String(s + 1).padStart(2, '0')}`] || [])[i] || 0);
        if (v.every(x => x > 0)) {
          const shape = v.map((x, s) => { const t = Math.floor(s / 4); const m = (v[t * 4] + v[t * 4 + 1] + v[t * 4 + 2] + v[t * 4 + 3]) / 4; return x / m; });
          out[rd] = shape; break;
        }
      }
      years.reverse();
    }
    return out;
  } catch { return {}; }
}
function tierValue(L, y, ord, s) {
  const n = L.numTeams, g = L.fc.picks.get(`${y} ${ord}`);
  const base = L.fc.picks.get(`${y} ${ord} (${s <= n / 3 ? 'Early' : s <= 2 * n / 3 ? 'Mid' : 'Late'})`) ?? g ?? 0;
  const rd = ord === '1st' ? 1 : ord === '2nd' ? 2 : 0;
  const shape = M.slotShape?.[rd];
  if (!shape) return base;
  // position of slot s on the 12-slot curve, keeping thirds aligned
  const third = s <= n / 3 ? 0 : s <= 2 * n / 3 ? 1 : 2;
  const lo = third === 0 ? 1 : Math.floor(third * n / 3) + 1, hi = Math.floor((third + 1) * n / 3);
  const frac = hi > lo ? (s - lo) / (hi - lo) : 0.5;
  const p = third * 4 + frac * 3, a = Math.floor(p), b = Math.min(11, a + 1);
  return base * (shape[a] + (shape[b] - shape[a]) * (p - a));
}

// Sanderson's slot curve for 1st-round picks, in base 1sts (from "Tearing Down your Dynasty Team"). The 1.01 depends
// on the class: 4 base 1sts in an elite class (his number for the Caleb Williams class), 3 in a normal one, 2.5 in a
// weak one. This is YOUR valuation of a pick, while FantasyCalc's early/mid/late prices remain the market's view.
// What a title is worth, in Sanderson points, worked out from the league's own values.
// Long-term value turns into titles over the next few seasons: a team's title chances rise roughly with its share of
// league value to the power alpha (alpha fitted across your leagues: how top-heavy title odds are by value share).
// The marginal titles per point of value, summed over an effective horizon of a few seasons, gives the exchange
// rate. Typical result: a title is worth tens of base 1sts, so 1% of title odds ≈ a few tenths of a 1st.
const TITLE_HORIZON = 4; // seasons over which today's value keeps buying title chances (decaying, via trades)
let _alpha = null;
export function titleAlpha() {
  if (_alpha) return _alpha;
  const xs = [], ys = [];
  for (const L of M.leagues) {
    const tot = L.teams.reduce((s, t) => s + (t.tatTotal || t.fcTotal || 0), 0);
    if (!tot) continue;
    for (const t of L.teams) { const sh = (t.tatTotal || t.fcTotal || 0) / tot; if ((t.title ?? 0) >= 0.01 && sh > 0) { xs.push(Math.log(sh * L.teams.length)); ys.push(Math.log(t.title * L.teams.length)); } }
  }
  if (xs.length < 12) return 2;
  const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
  const b = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / Math.max(1e-9, xs.reduce((s, x) => s + (x - mx) ** 2, 0));
  _alpha = Math.max(1, Math.min(4, b || 2));
  return _alpha;
}
export function resetTitleWorth() { _alpha = null; }
export function titleWorthFor(L) {
  const S = settings();
  if (S.titleAuto === false) return S.titleWorth ?? 4500;
  const n = L.teams.length, vbar = L.teams.reduce((s, t) => s + (t.tatTotal || t.fcTotal || 0), 0) / n, p = 1 / n;
  if (!vbar) return S.titleWorth ?? 4500;
  return vbar / (TITLE_HORIZON * titleAlpha() * p * (1 - p));
}

export const CLASS_TOP = { weak: 2.5, normal: 3, strong: 4 };
// Sanderson's scale below one base 1st, in base 1sts: late 1st = 0.75 (his slot curve), base 2nd from Settings
// (default 0.33, a third of a 1st), and every half-round below steps down by the same ratio.
const SCALE_KEYS = ['L1', 'E2', 'B2', 'L2', 'E3', 'B3', 'L3', 'R4'];
export function sandersonScale() {
  const b2 = settings().sandersonB2 ?? 0.33, l1 = 0.75, r = Math.sqrt(b2 / l1);
  return Object.fromEntries(SCALE_KEYS.map((k, i) => [k, l1 * r ** i]));
}
export const DEFAULT_CLASSES = { 2027: 'normal' }; // Sanderson, Nov 20 2026 mailbag: 1.01 = 3 1sts; class weakened (Coleman, Manning) beyond Jeremiah Smith
export const classOf = y => settings().classes?.[y] ?? DEFAULT_CLASSES[y] ?? 'normal';
const SANDERSON_1ST = [3, 2, 2, 1.5, 1.5, 1, 1, 1, 0.75, 0.75, 0.75, 0.75];
// his latest explicit numbers for a class override the generic curve (slot 1 still follows the class setting)
const SANDERSON_1ST_BY_YEAR = {
  2027: [3, 1.5, 1.4, 1.25, 1, 1, 1, 1, 0.75, 0.75, 0.75, 0.75], // Nov 20 2026 mailbag: 1.02-1.04 = 1.25-1.5, mid = base, late = late
};
export function sandersonSlotValue(L, y, ord, s) {
  const B = L.fc.picks.get(`${y} 1st`) ?? M.fc['12-2-1']?.picks.get(`${y} 1st`) ?? 0;
  if (ord !== '1st') {
    // 2nd and 3rd rounds: early / base / late from Sanderson's scale, interpolated by slot; 4th and later flat
    const sc = sandersonScale(), n = L.numTeams, p = n > 1 ? (s - 1) / (n - 1) : 0.5;
    const pre = ord === '2nd' ? ['E2', 'B2', 'L2'] : ord === '3rd' ? ['E3', 'B3', 'L3'] : null;
    if (!pre) return B * sc.R4 * (ord === '4th' ? 1 : 0.6);
    const [e, b, l] = pre.map(k => sc[k]);
    return B * (p <= 0.5 ? e + (b - e) * Math.max(0, (p - 1 / 6) / (1 / 3)) : b + (l - b) * Math.min(1, (p - 0.5) / (1 / 3)));
  }
  const curve = (SANDERSON_1ST_BY_YEAR[y] || SANDERSON_1ST).slice(); curve[0] = CLASS_TOP[classOf(y)] ?? 3;
  const n = L.numTeams, p = n > 1 ? (s - 1) * 11 / (n - 1) : 0, a = Math.floor(p), b = Math.min(11, a + 1);
  return B * (curve[a] + (curve[b] - curve[a]) * (p - a));
}

// Base value thesis: a pick whose slot is uncertain is worth the average over its possible slots, which is more
// than the value of its middle slot because pick value is convex.
export function spreadValue(L, y, ord, center, sd) {
  const n = L.numTeams; let w = 0, v = 0;
  for (let s = 1; s <= n; s++) { const p = Math.exp(-0.5 * ((s - center) / sd) ** 2); w += p; v += p * sandersonSlotValue(L, y, ord, s); }
  return v / w;
}

// Where a team's pick the year after next is likely to land: rank teams by roster value a year from now
// (Sanderson value, discounted for age), weakest first
// share of value a player keeps over the next year, by position and age (at the start of that year). Measured, not
// guessed: DynastyProcess values every November 2019-2025 against the next November, value-weighted, each year
// rescaled to the same total, players who fell out of the rankings counted as zero, ages smoothed over +-1 year (about 900 player-seasons).
// Splitting further (value rank, years in the league, last year's trend) did not predict better out of sample.
// The average rosterable player keeps 84%: busts and decline are refilled by each new rookie class (picks).
export const KEEP = {
  QB: { 21: 0.9, 22: 0.97, 23: 0.98, 24: 0.93, 25: 0.91, 26: 0.91, 27: 0.86, 28: 0.84, 29: 0.9, 30: 0.91, 31: 0.87, 32: 0.79, 33: 0.64, 34: 0.56, 35: 0.54 },
  RB: { 21: 0.93, 22: 0.86, 23: 0.81, 24: 0.81, 25: 0.83, 26: 0.73, 27: 0.55, 28: 0.49 },
  WR: { 21: 1.08, 22: 1.06, 23: 1.0, 24: 0.94, 25: 0.87, 26: 0.79, 27: 0.72, 28: 0.69, 29: 0.61, 30: 0.47, 31: 0.37, 32: 0.36 },
  TE: { 22: 1.01, 23: 1.03, 24: 1.01, 25: 0.95, 26: 0.83, 27: 0.69, 28: 0.6, 29: 0.58 },
};
// Studs age a little better: with age and position held fixed, a top-24 player past the young years kept about 5
// points more of his value a year than others (90% range -1 to +14 points, so weak evidence). Young studs get nothing.
// `elite` = he is currently a top-24 player.
const STUD_BONUS = 0.05;
const YOUNG = { QB: 27, RB: 24, WR: 25, TE: 25 };
export function keepRate(pos, age, elite = false) {
  const t = KEEP[pos] || KEEP.WR, ks = Object.keys(t).map(Number);
  const a = Math.floor(age), lo = Math.min(...ks), hi = Math.max(...ks);
  const base = t[Math.min(hi, Math.max(lo, a))];
  return elite && age >= (YOUNG[pos] ?? 25) ? Math.min(1, base + STUD_BONUS) : base;
}
// the market value of the 24th-best player in a league (the stud line)
export function studLine(L) {
  if (L._studLine == null) { const v = L.teams.flatMap(t => t.players.map(id => asset(L, 'p:' + id).fc || 0)).sort((a, b) => b - a); L._studLine = v[23] || Infinity; }
  return L._studLine;
}
// value a player is expected to hold next season (for next year's standings)
const ageKeep = (a, L) => keepRate(a.pos, a.age || 26, (a.fc || 0) >= studLine(L));
// the same order with some rosters replaced (a trade preview): { rid: playerIds }
export function futureSlotWith(L, rid, override = {}) {
  const v = t => (override[t.rid] || t.players).map(id => asset(L, 'p:' + id)).reduce((x, a) => x + a.tat * ageKeep(a, L), 0);
  const s = new Map(L.teams.map(t => [t.rid, v(t)]));
  return [...L.teams].sort((a, b) => s.get(a.rid) - s.get(b.rid)).map(t => t.rid).indexOf(+rid) + 1;
}
export function futureSlot(L, rid) {
  if (!L._futOrder) {
    const s = new Map(L.teams.map(t => [t.rid, t.players.map(id => asset(L, 'p:' + id)).reduce((x, a) => x + a.tat * ageKeep(a, L), 0)]));
    L._futOrder = [...L.teams].sort((a, b) => s.get(a.rid) - s.get(b.rid)).map(t => t.rid);
  }
  return L._futOrder.indexOf(+rid) + 1;
}

// Can this team still fix its lineup by trading? A team whose roster value ranks well above its lineup has the
// assets to buy starters, as long as the trade deadline hasn't passed. Returns 0 (can't) to 0.6 (very likely).
export function fixFactor(L, rid) {
  const t = L.byRid[rid];
  if (!t || t.rosRank == null || t.fcTotalRank == null) return 0;
  const dl = L.tradeDeadline;
  if (dl && M.week > dl) return 0;
  const weeksLeft = dl ? Math.max(0, dl - M.week) : 3;
  const gap = (t.rosRank - t.fcTotalRank) / L.teams.length; // value much better than lineup
  return Math.max(0, Math.min(0.6, gap * 1.5)) * Math.min(1, weeksLeft / 3);
}

export function expectedFromDist(L, y, ord, dist, market = false) {
  if (!dist) return L.fc.picks.get(`${y} ${ord}`) ?? 0;
  let v = 0; for (let s = 1; s <= L.numTeams; s++) v += (dist[s] || 0) * (market ? tierValue(L, y, ord, s) : sandersonSlotValue(L, y, ord, s));
  return v;
}

// FantasyCalc value of a next-year pick given the chance of each slot
function expectedPickValue(L, y, ord, orig) {
  const n = L.numTeams, dist = L.slotDist?.[orig];
  const g = L.fc.picks.get(`${y} ${ord}`);
  const tier = s => L.fc.picks.get(`${y} ${ord} (${s <= n / 3 ? 'Early' : s <= 2 * n / 3 ? 'Mid' : 'Late'})`) ?? g ?? 0;
  if (!dist) return g ?? 0;
  let v = 0; for (let s = 1; s <= n; s++) v += (dist[s] || 0) * tier(s);
  return v;
}

// ---------------- values ----------------
export function pickName(L, key) {
  const [, y, rd, orig] = key.split(':');
  const ord = ORD[rd] || rd + 'th';
  const n = L.numTeams;
  let label = `${y} ${ord}`;
  if (+y === +L.season + 1 && L.draftSlot) {
    const slot = Math.round(L.draftSlot[orig]);
    const third = slot <= n / 3 ? 'Early' : slot <= 2 * n / 3 ? 'Mid' : 'Late';
    if (L.fc.picks.has(`${label} (${third})`)) label = `${label} (${third})`;
  }
  return label;
}

export function asset(L, key) {
  if (isPick(key)) {
    const [, y, rd, orig] = key.split(':');
    const ord = ORD[rd] || rd + 'th';
    const fcName = pickName(L, key);
    const generic = L.fc.picks.get(`${y} ${ord}`) ?? 0;
    const next = +y === +L.season + 1 && L.slotDist;
    // market (FantasyCalc) and your (Sanderson) value of the pick, both spread over its likely slots
    let v = next ? expectedFromDist(L, y, ord, L.slotDist[orig], true) : (L.fc.picks.get(fcName) ?? generic);
    // your (Sanderson) view: by projected slot for next year's picks; averaged over all slots further out
    let mine = next ? expectedFromDist(L, y, ord, L.slotDist[orig])
      : ord === '1st' ? v : Array.from({ length: L.numTeams }, (_, i) => sandersonSlotValue(L, y, ord, i + 1)).reduce((a, b) => a + b, 0) / L.numTeams;
    const ot = L.byRid[orig];
    const dist = next ? L.slotDist[orig] : null;
    const top3 = dist ? (dist[1] || 0) + (dist[2] || 0) + (dist[3] || 0) : null;
    const slot = L.draftSlot?.[orig];
    const label = next && slot ? `${y} ${ord} (proj #${Math.round(slot)})` : fcName;
    const looks = next && ot?.winPct != null ? impliedSlot(L, orig) : null;
    const fcLooks = looks ? tierValue(L, y, ord, looks) : generic;
    // an owner whose pick already looks top-3ish from the standings knows what he has: he won't sell it at the
    // calculator's "early 1st" average, so price it to him at what that slot is really worth
    const ask = looks && ord === '1st' && looks <= Math.ceil(L.numTeams / 4) ? Math.max(fcLooks, sandersonSlotValue(L, y, ord, looks)) : fcLooks;
    // a strong-value team with a weak lineup may trade its way out of a bad finish: shade the projection back
    const fix = next ? fixFactor(L, orig) : 0;
    if (fix && v > fcLooks) v = v - fix * (v - fcLooks);
    if (fix && mine > fcLooks) mine = mine - fix * (mine - fcLooks);
    // the 1st after next: market prices it generically, but a weak, aging roster makes an early pick likely
    if (+y === +L.season + 2 && +rd === 1 && L.slotDist) {
      // a year further out: slot is very uncertain (wide spread), and the market discounts it for the wait (hold tax)
      // (the market's lower price for a further-out year already carries the wait; the curve is that class's own)
      const fs = futureSlot(L, orig);
      const proj = spreadValue(L, y, '1st', fs, L.numTeams / 4);
      return { key, pick: true, orig: +orig, name: `${y} 1st (likely #${fs})` + (ot && !ot.isMe ? ` (${ot.owner})` : ot?.isMe ? ' (own)' : ''), short: `${y} 1st`, pos: 'PICK', fc: generic, tat: proj, fcGeneric: generic, fcLooks: generic, futureSlot: fs, age: null };
    }
    return { key, pick: true, orig: +orig, name: label + (ot && !ot.isMe ? ` (${ot.owner})` : ot?.isMe ? ' (own)' : ''), short: label, pos: 'PICK', fc: v, tat: mine, fcGeneric: generic, fcLooks, ask, looksSlot: looks, top3, fix, age: null, slot, p101: next ? (L.slotDist[orig]?.[1] || 0) : null };
  }
  const id = pid(key);
  const p = M.players[id] || {};
  const f = L.fc.byId.get(id);
  const fc = f?.value || 0;
  const t = L.tatMap?.get(id);
  // not in Sanderson's list: usually a low-value player he doesn't rank, so half the market capped low. But a player
  // the market prices like a 1st can't be someone he left out on purpose (a parsing gap, say): use the market price.
  const tat = t != null ? t : fc >= 2500 ? fc : Math.min(fc * 0.5, 600);
  return {
    key, id, name: p.full_name || f?.name || id, pos: p.position || f?.pos || '?', team: p.team || '', age: f?.age ?? p.age ?? null,
    fc, tat, tatRank: L.tatRank?.get(id) ?? null, tatMove: L.tatMove?.get(id) || '', inj: p.injury_status || '', trend: f?.trend || 0,
  };
}

// Sanderson's three currencies: picks, productive value (this season) and EYR value (expected years remaining).
// Expected years remaining by position follows typical career ends (Harstad): production stays roughly flat until
// a sharp drop, so a player's value is spread evenly over his remaining years.
export const CAREER_END = { QB: 37, RB: 28.5, WR: 30.5, TE: 31.5 };
export function currencies(a) {
  if (a.pick) return { picks: a.tat, now: 0, future: 0 };
  const end = CAREER_END[a.pos] ?? 30;
  const years = Math.max(1, Math.min(10, end - (a.age || 25) + 1));
  const now = a.tat / years;
  return { picks: 0, now, future: a.tat - now, years };
}
export function mixOf(assets) {
  const m = { picks: 0, now: 0, future: 0 };
  for (const a of assets) { const c = currencies(a); m.picks += c.picks; m.now += c.now; m.future += c.future; }
  m.total = m.picks + m.now + m.future;
  return m;
}

export function teamAssets(L, t) {
  return [...t.players.map(id => asset(L, 'p:' + id)), ...t.picks.map(k => asset(L, k))];
}

// Map TAT rows to Sleeper ids once, then value per league (each league's own pick scale)
let byNamePosCache = null;
function matchTatRows(set) {
  M.tatMatchCache ||= new Map();
  if (M.tatMatchCache.has(set.id)) return M.tatMatchCache.get(set.id);
  const fc12 = M.fc['12-2-1'];
  if (!byNamePosCache) {
    byNamePosCache = new Map();
    for (const [id, p] of Object.entries(M.players)) {
      if (!p.full_name || !['QB', 'RB', 'WR', 'TE'].includes(p.position)) continue;
      const k = normName(p.full_name) + '|' + p.position;
      const prev = byNamePosCache.get(k);
      if (!prev || (p.team && !M.players[prev].team) || (p.active && !M.players[prev].active)) byNamePosCache.set(k, id);
    }
  }
  const ids = new Map(), unmatched = [];
  for (const r of set.rows) {
    const k = normName(r.name) + '|' + r.pos;
    const id = fc12?.byName.get(k) || byNamePosCache.get(k);
    if (id) ids.set(r.rank, String(id)); else unmatched.push(r.name);
  }
  const res = { ids, unmatched };
  M.tatMatchCache.set(set.id, res);
  return res;
}

// TAT values of any uploaded set, on this league's scale (cached)
export function tatMapFor(L, set) {
  L.tatSetCache ||= new Map();
  if (L.tatSetCache.has(set.id)) return L.tatSetCache.get(set.id);
  const { ids } = matchTatRows(set);
  const pv = n => L.fc.picks.get(n) ?? M.fc['12-2-1']?.picks.get(n) ?? 0;
  const vals = valueRows(set.rows, tierValues(pv, +L.season + 1, sandersonScale()));
  const m = new Map();
  for (const r of set.rows) { const id = ids.get(r.rank); if (id) m.set(id, vals.get(r.rank)); }
  L.tatSetCache.set(set.id, m);
  return m;
}

export function applyTat() {
  const set = latestTat();
  M.tatSet = set;
  M.tatIds = new Map();
  if (!set) { for (const L of M.leagues) { L.tatMap = null; L.tatRank = null; L.tatMove = null; } return; }
  const { ids, unmatched } = matchTatRows(set);
  M.tatIds = ids;
  M.tatUnmatched = unmatched;
  for (const L of M.leagues) valueTat(L, set);
}

function valueTat(L, set) {
  const pv = n => L.fc.picks.get(n) ?? M.fc['12-2-1']?.picks.get(n) ?? 0;
  const tv = tierValues(pv, +L.season + 1, sandersonScale());
  const vals = valueRows(set.rows, tv);
  L.tatMap = new Map(); L.tatRank = new Map(); L.tatMove = new Map();
  for (const r of set.rows) {
    const id = M.tatIds.get(r.rank); if (!id) continue;
    L.tatMap.set(id, vals.get(r.rank)); L.tatRank.set(id, r.rank); if (r.move) L.tatMove.set(id, r.move);
  }
}

// ---------------- power rankings / modes ----------------
export function computePower(L) {
  _alpha = null; // values changed: refit how title odds scale with value share
  L.plan = null; L._futOrder = null; // recomputed lazily from the fresh numbers
  const rules = settings().rules;
  const playoffWeeks = []; for (let w = L.playoffStart; w <= M.lastWeek; w++) playoffWeeks.push(w);
  for (const t of L.teams) {
    const A = teamAssets(L, t);
    t.fcTotal = sum(A.map(a => a.fc)); t.tatTotal = sum(A.map(a => a.tat));
    t.fcPlayers = sum(A.filter(a => !a.pick).map(a => a.fc));
    t.pickFc = sum(A.filter(a => a.pick).map(a => a.fc));
    t.mix = mixOf(A);
    const top = A.filter(a => !a.pick).sort((a, b) => b.fc - a.fc).slice(0, 15);
    const tv = sum(top.map(a => a.fc));
    t.coreAge = tv ? sum(top.map(a => (a.age || 26) * a.fc)) / tv : null;
    const wk = L.weekly[t.rid];
    const reg = L.regWeeks.map(w => wk[w]).filter(x => x != null);
    t.ros = reg.length ? sum(reg) / reg.length : avg(Object.values(wk));
    const po = playoffWeeks.map(w => wk[w]).filter(x => x != null);
    t.po = po.length ? sum(po) / po.length : t.ros;
    const s = L.sim?.[t.rid] || {};
    t.playoff = s.playoff; t.title = s.title; t.bye = s.bye; t.final = s.final; t.expWins = s.wins; t.expSeed = s.seed;
    const g = t.wins + t.losses + t.ties;
    t.winPct = g ? (t.wins + 0.5 * t.ties) / g : 0.5;
    // Late in the season the simulator's playoff odds say who's in far better than win %: a 5-8 team that's
    // already out is a seller whatever its record, and a 7-6 team that's locked in is buying.
    const late = M.week >= L.playoffStart - 5 && t.playoff != null;
    t.mode = late
      ? (t.playoff >= 0.5 ? 'contend' : t.playoff <= 0.05 ? 'rebuild' : 'middle')
      : (t.winPct >= rules.contenderWinPct || (t.playoff ?? 0) >= 0.6) ? 'contend'
      : (t.winPct <= rules.rebuilderWinPct && (t.playoff ?? 0) < 0.3) ? 'rebuild' : 'middle';
  }
  const rank = (k) => { [...L.teams].sort((a, b) => b[k] - a[k]).forEach((t, i) => t[k + 'Rank'] = i + 1); };
  ['fcTotal', 'tatTotal', 'ros', 'po', 'fpts', 'title'].forEach(rank);
  if (L.me) L.me.advice = adviceFor(L, L.me);
}

function avg(a) { return a.length ? sum(a) / a.length : 0; }

export function adviceFor(L, t) {
  const p = t.playoff ?? 0, ti = t.title ?? 0;
  if (ti >= 0.15) return { tag: 'Push', cls: 'push', text: 'Title contender. Only move vets for equal-or-better starters; buy for the playoffs.' };
  if (p >= 0.8) return { tag: 'Contend+sell age', cls: 'mid', text: 'Playoff lock but not a favourite. Swap aging pieces for younger starters without losing points.' };
  if (p >= 0.4) return { tag: 'Middle', cls: 'mid', text: 'Stuck in the middle. Sell vets to contenders unless it costs you a playoff spot.' };
  if (p >= 0.1) return { tag: 'Sell', cls: 'sell', text: 'Sell vets to contenders now, while they still have value.' };
  return { tag: 'Tank', cls: 'tank', text: 'Tank. Sell anything older for youth/picks.' };
}

function snapshotHistory(L) {
  if (!L.me) return;
  const teams = {};
  for (const t of L.teams) teams[t.rid] = { fc: Math.round(t.fcTotal), tat: Math.round(t.tatTotal), ros: +t.ros.toFixed(1), playoff: t.playoff, title: t.title, w: t.wins, l: t.losses };
  recordHistory(L.id, M.week, { teams, me: L.me.rid });
}

// Fill weekly history from the GitHub Action snapshots (FantasyCalc totals + records) where the browser has no entry
async function mergeSnapshots() {
  const r = await fetch('data/snapshots/index.json', { cache: 'no-store' });
  if (!r.ok) return;
  const dates = (await r.json()).slice(-26);
  const hist = state().history;
  for (const d of dates) {
    const s = await fetch(`data/snapshots/${d}.json`).then(x => x.json()).catch(() => null);
    if (!s || String(s.season) !== String(M.season)) continue;
    for (const [lid, lg] of Object.entries(s.leagues)) {
      hist[lid] ||= {};
      if (hist[lid][s.week]) continue;
      const teams = {};
      for (const [rid, t] of Object.entries(lg.teams)) teams[rid] = { fc: t.fc, w: t.w, l: t.l };
      hist[lid][s.week] = { date: s.date, teams, me: lg.me, fromSnapshot: true };
    }
  }
}

// re-value everything after a TAT upload or settings change
export function refreshValues() {
  applyTat();
  for (const L of M.leagues) { assignPickSlots(L); computePower(L); snapshotHistory(L); }
}

export function leagueById(id) { return M.leagues.find(l => l.id === id); }
export { posOf, parseLines };
