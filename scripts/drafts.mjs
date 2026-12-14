// Rookie draft scan (GitHub Actions): every rookie draft in every dynasty league your opponents play in, for the last
// few seasons. Saves data/drafts.json with
//  - adp[season][fmt]: for each rookie, how many drafts he was in, his average pick and the share of drafts where he
//    was still available at each pick (picks scaled to a 12-team draft), so the page can show "available at 1.05: 61%"
//    the way Dynasty Data Lab does, but from drafts your own league mates are in
//  - owners[uid]: how each opponent drafts: how far from ADP his picks land (does he follow the room or go his own
//    way), how often he reaches, which positions he takes more or less than the room, and his biggest reaches
// Runs weekly; the current class shows up as soon as its drafts start in the spring.
import fs from 'node:fs';

const USER = process.env.SLEEPER_USER || 'boximax';
const SL = 'https://api.sleeper.app/v1';
const SEASONS_BACK = 3, MAX_LEAGUES = 30, MAX_PICK = 60;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let calls = 0;
async function get(u, tries = 3) {
  for (let i = 0; i < tries; i++) {
    calls++;
    try { const r = await fetch(u); if (r.ok) return r.json(); if (r.status === 429) { await sleep(5000 * (i + 1)); continue; } return null; }
    catch { await sleep(1000); }
  }
  return null;
}
async function pool(items, n, fn) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); await sleep(50); } })); return out; }

const st = await get(`${SL}/state/nfl`);
const cur = +(st.league_season || st.season);
const me = await get(`${SL}/user/${USER}`);
const mine = await get(`${SL}/user/${me.user_id}/leagues/nfl/${cur}`) || [];
const players = await get(`${SL}/players/nfl`) || {};

// everyone you play against, and which of your leagues they're in
const owners = new Map();
for (const l of mine) for (const r of await get(`${SL}/league/${l.league_id}/rosters`) || []) for (const o of [r.owner_id, ...(r.co_owners || [])]) if (o && o !== me.user_id) (owners.get(o) || owners.set(o, new Set()).get(o)).add(l.league_id);
console.log(`${owners.size} opponents`);

// the rookie class of a draft season is the players whose years of experience match it
const yearsExp = id => players[id]?.years_exp;
const seasons = []; for (let y = cur + 1; y >= cur - SEASONS_BACK + 1; y--) seasons.push(y); // next spring's class too, once drafts happen

// all dynasty leagues (one copy of each league per season) and who in them we're scanning
const leagues = new Map();
for (const y of seasons) {
  await pool([...owners.keys(), me.user_id], 6, async o => {
    const ls = (await get(`${SL}/user/${o}/leagues/nfl/${y}`) || []).filter(l => l.settings?.type === 2).slice(0, MAX_LEAGUES);
    for (const l of ls) { const k = l.league_id; if (!leagues.has(k)) leagues.set(k, { l, y, scan: new Set() }); leagues.get(k).scan.add(o); }
  });
}
console.log(`${leagues.size} league-seasons`);

// rookie drafts and their picks
const IDP = new Set(['DL', 'LB', 'DB', 'IDP_FLEX', 'DE', 'DT', 'CB', 'S', 'ILB', 'OLB']);
const OFF = new Set(['QB', 'RB', 'WR', 'TE', 'K']);
const drafts = [];
await pool([...leagues.values()], 8, async ({ l, y }) => {
  const ds = await get(`${SL}/league/${l.league_id}/drafts`) || [];
  for (const d of ds) {
    if (d.status !== 'complete' || +d.season !== y || (d.settings?.rounds || 99) > 6) continue;
    const picks = await get(`${SL}/draft/${d.draft_id}/picks`) || [];
    if (picks.length < 6) continue;
    // rookie drafts only: every pick must be a rookie at the time (the pick's own years_exp, else the player's
    // current experience), so drafts that mix in veterans (a Malik Willis) or are startups/supplementals are left out
    const expRookie = Math.max(0, cur - y);
    const rookie = p => p.metadata?.years_exp != null && p.metadata.years_exp !== '' ? +p.metadata.years_exp === 0 : yearsExp(p.player_id) === expRookie;
    if (!picks.every(rookie)) continue;
    // no IDP: leagues with defensive slots, or drafts with a defensive player taken
    if ((l.roster_positions || []).some(s => IDP.has(s))) continue;
    if (picks.some(p => !OFF.has(p.metadata?.position || players[p.player_id]?.position))) continue;
    const sf = (l.roster_positions || []).includes('SUPER_FLEX') || (l.roster_positions || []).filter(s => s === 'QB').length > 1;
    const n = d.settings?.teams || l.total_rosters || 12;
    drafts.push({ y, sf, n, rounds: d.settings?.rounds || 4, lid: l.league_id, picks: picks.map(p => ({ id: p.player_id, no: p.pick_no, rd: p.round, by: p.picked_by, pos: p.metadata?.position || players[p.player_id]?.position })) });
  }
});
// all of Max's leagues are Superflex: 1QB drafts would skew ADP and the draftmate profiles
for (let i = drafts.length - 1; i >= 0; i--) if (!drafts[i].sf) drafts.splice(i, 1);
console.log(`${drafts.length} Superflex rookie drafts, ${calls} API calls`);

// picks on a 12-team scale, so 1.06 in a 10-team league lines up with 1.07 in a 12-team one
const scaled = (no, n) => Math.round(1 + (no - 1) * 12 / n);

// ADP and availability by pick, per season and format
const adp = {};
for (const y of seasons) for (const fmt of ['sf']) {
  const ds = drafts.filter(d => d.y === y && (d.sf ? 'sf' : '1qb') === fmt);
  if (ds.length < 5) continue;
  const by = {};
  for (const d of ds) for (const p of d.picks) { const s = scaled(p.no, d.n); const e = (by[p.id] ||= { n: 0, sum: 0, hist: {}, pos: p.pos, und: 0 }); e.n++; e.sum += s; e.hist[s] = (e.hist[s] || 0) + 1; }
  // a player in the class who went unpicked in a draft counts as available all the way through it
  for (const d of ds) { const seen = new Set(d.picks.map(p => p.id)); for (const id in by) if (!seen.has(id)) by[id].und++; }
  const out = [];
  for (const [id, e] of Object.entries(by)) {
    const total = e.n + e.und;
    if (e.n < 4 || total < 8) continue;
    const mean = e.sum / e.n;
    if (mean > MAX_PICK) continue;
    // avail[k] = share of drafts where he was still on the board at scaled pick k (k = 1..MAX_PICK)
    const avail = []; let gone = 0;
    for (let k = 1; k <= MAX_PICK; k++) { avail.push(Math.round(100 * (total - gone) / total)); gone += e.hist[k] || 0; }
    out.push({ id, name: players[id]?.full_name || id, pos: e.pos, team: players[id]?.team || '', n: total, adp: +mean.toFixed(2), avail });
  }
  out.sort((a, b) => a.adp - b.adp);
  (adp[y] ||= {})[fmt] = { drafts: ds.length, players: out };
}

// how each opponent drafts, against the ADP of his own format and season
const adpOf = {}; for (const y in adp) for (const f in adp[y]) for (const p of adp[y][f].players) adpOf[`${y}:${f}:${p.id}`] = p.adp;
const posShare = {}; // the room's mix of positions by round range, for "takes more TEs than the room"
for (const d of drafts) for (const p of d.picks) { const b = p.rd <= 1 ? 'r1' : p.rd <= 2 ? 'r2' : 'r3'; const k = (posShare[b] ||= {}); k[p.pos] = (k[p.pos] || 0) + 1; }
for (const b in posShare) { const t = Object.values(posShare[b]).reduce((a, x) => a + x, 0); for (const p in posShare[b]) posShare[b][p] /= t; }
const profiles = {};
for (const o of owners.keys()) {
  const mine = [];
  for (const d of drafts) for (const p of d.picks) if (p.by === o) {
    const a = adpOf[`${d.y}:${d.sf ? 'sf' : '1qb'}:${p.id}`];
    mine.push({ y: d.y, s: scaled(p.no, d.n), rd: p.rd, pos: p.pos, id: p.id, adp: a, dev: a != null ? +(scaled(p.no, d.n) - a).toFixed(1) : null });
  }
  const withAdp = mine.filter(x => x.dev != null && x.adp <= 36);
  const devs = withAdp.map(x => x.dev);
  const nDrafts = new Set(drafts.filter(d => d.picks.some(p => p.by === o)).map(d => d.lid + ':' + d.y)).size;
  // position preference: his picks by position vs what the room takes in the same rounds
  const exp = {}, got = {};
  for (const x of mine) { const b = x.rd <= 1 ? 'r1' : x.rd <= 2 ? 'r2' : 'r3'; for (const [ps, sh] of Object.entries(posShare[b] || {})) exp[ps] = (exp[ps] || 0) + sh; got[x.pos] = (got[x.pos] || 0) + 1; }
  const posPref = {}; for (const ps of ['QB', 'RB', 'WR', 'TE']) if ((exp[ps] || 0) >= 1) posPref[ps] = +(((got[ps] || 0) / exp[ps]) - 1).toFixed(2);
  const reaches = withAdp.filter(x => x.dev <= -6).sort((a, b) => a.dev - b.dev).slice(0, 5).map(x => ({ y: x.y, name: players[x.id]?.full_name || x.id, pos: x.pos, at: x.s, adp: x.adp }));
  profiles[o] = {
    leagues: [...owners.get(o)], drafts: nDrafts, picks: mine.length, rated: withAdp.length,
    mad: devs.length ? +(devs.reduce((a, x) => a + Math.abs(x), 0) / devs.length).toFixed(1) : null, // mean distance from ADP, in picks
    reach: devs.length ? +(devs.filter(x => x <= -6).length / devs.length).toFixed(2) : null,
    value: devs.length ? +(devs.filter(x => x >= 6).length / devs.length).toFixed(2) : null,
    posPref, reaches,
  };
}

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync('data/drafts.json', JSON.stringify({ updated: new Date().toISOString(), season: cur, drafts: drafts.length, adp, owners: profiles }));
console.log(`saved data/drafts.json: ${drafts.length} drafts, ${Object.keys(profiles).length} owner profiles, ${calls} calls`);
