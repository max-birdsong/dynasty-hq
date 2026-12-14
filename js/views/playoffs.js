// Playoff lobby: every league's bracket, your matchups this week, live scores, and the odds of each team getting
// through each round (from the season simulator, which replays finished playoff weeks with their real scores).
// Loaded only when opened.
import { M, playerWeekPts, posOf } from '../model.js';
import { bestLineup } from '../lineup.js';
import { h } from '../util.js';

const SL = 'https://api.sleeper.app/v1';
const pct = p => p == null ? '–' : p >= 0.995 ? '100%' : p < 0.005 ? '0%' : Math.round(p * 100) + '%';
const pts = x => x == null ? '–' : x.toFixed(1);
const C = { me: 'var(--pos)', them: 'var(--neg)', line: 'var(--line)', heat: '#ea580c' };
const avatar = (t, size = 44) => h('div', { style: { width: size + 'px', height: size + 'px', borderRadius: '50%', flex: 'none', background: t.avatar ? `center/cover url(https://sleepercdn.com/avatars/thumbs/${t.avatar})` : 'var(--panel2)', border: '2px solid var(--line)' } });
// a little trash talk instead of a number
function vibe(p) {
  if (p >= 0.8) return ['Heavy favorite', '💪'];
  if (p >= 0.6) return ['Edge: you', '😤'];
  if (p >= 0.45) return ['Coin flip', '🪙'];
  if (p >= 0.3) return ['Underdog', '🐶'];
  return ['Upset needed', '🚨'];
}
function bracketOrder(size) { let o = [1]; while (o.length < size) { const m = o.length * 2 + 1; o = o.flatMap(s => [s, m - s]); } return o; }

function setup(L) {
  const n = L.playoffTeams || 6, rounds = Math.ceil(Math.log2(Math.max(2, n))), size = 2 ** rounds;
  const standings = [...L.teams].sort((a, b) => (b.wins + 0.5 * (b.ties || 0)) - (a.wins + 0.5 * (a.ties || 0)) || (b.fpts || 0) - (a.fpts || 0));
  const seeds = standings.slice(0, n), seedOf = new Map(seeds.map((t, i) => [t.rid, i + 1]));
  const slots = bracketOrder(size).map(s => seeds[s - 1] || null);
  const cur = Math.max(0, Math.min(rounds - 1, M.week - L.playoffStart)); // the round being played (or next up)
  const adv = t => L.sim?.[t.rid]?.adv || [];
  const reach = (t, r) => r === 0 ? 1 : (adv(t)[r - 1] ?? 0);
  return { n, rounds, size, seeds, seedOf, slots, cur, adv, reach, started: M.week >= L.playoffStart };
}

const roundName = (r, rounds) => r === rounds - 1 ? 'Championship' : r === rounds - 2 ? 'Semifinals' : r === rounds - 3 ? 'Quarterfinals' : `Round ${r + 1}`;

// the teams that can be in one half of a match in round r, with their chance of getting there
function half(B, slots, r) {
  return slots.filter(Boolean).map(t => ({ t, p: B.reach(t, r) })).filter(x => x.p >= 0.005).sort((a, b) => b.p - a.p);
}

// ---------- rooting interests ----------
// Who's starting in your game this round: Sleeper's set lineups when they exist, else the best projected lineup.
const lineups = {}; // `${league}:${week}` -> {rid: [player ids]}
async function loadLineups(L, wk) {
  const k = L.id + ':' + wk; if (lineups[k]) return lineups[k];
  const ms = await fetch(`${SL}/league/${L.id}/matchups/${wk}`).then(r => r.ok ? r.json() : []).catch(() => []);
  lineups[k] = Object.fromEntries(ms.map(m => [m.roster_id, (m.starters || []).filter(id => id && id !== '0')]));
  return lineups[k];
}
function starters(L, t, wk) {
  const set = lineups[L.id + ':' + wk]?.[t.rid];
  const pts = id => playerWeekPts(L, id, wk);
  if (set && set.length) return set.map(id => ({ id, p: pts(id) }));
  const ptsMap = Object.fromEntries(t.players.filter(id => !(t.reserve || []).includes(id) && !(t.taxi || []).includes(id)).map(id => [id, pts(id)]));
  return [...bestLineup(Object.keys(ptsMap), ptsMap, posOf, L.slots).starters].map(id => ({ id, p: ptsMap[id] }));
}
// my game this round, if I have one: {wk, opp, p}
function myGame(L, B) {
  const me = L.me, r = B.cur, A = B.adv(me);
  if (!B.seedOf.has(me.rid) || (B.started && r > 0 && (A[r - 1] ?? 0) < 0.005)) return null;
  const i = B.slots.findIndex(t => t === me), span = 2 ** (r + 1), start = Math.floor(i / span) * span, mh = i < start + span / 2 ? 0 : 1;
  const other = half(B, B.slots.slice(start + (1 - mh) * span / 2, start + (2 - mh) * span / 2), r);
  if (!other.length) return null;
  const myP = r === 0 ? 1 : (A[r - 1] ?? 0);
  return { wk: L.playoffStart + r, opp: other[0].t, p: myP ? (A[r] ?? 0) / myP : 0 };
}
const isOut = id => ['Out', 'IR', 'PUP', 'Sus'].includes(M.players[id]?.injury_status);
const pl = id => { const p = M.players[id] || {}; return { name: p.full_name || (p.team ? `${p.team} D/ST` : id), pos: p.position || '', team: p.team || '' }; };

function rootLists(L, B) {
  const g = myGame(L, B); if (!g) return '';
  const mine = starters(L, L.me, g.wk).sort((a, b) => b.p - a.p).slice(0, 5), theirs = starters(L, g.opp, g.wk).sort((a, b) => b.p - a.p).slice(0, 5);
  const list = (arr, color) => arr.map(x => { const P = pl(x.id); return h('div', { class: 'row', style: { justifyContent: 'space-between', gap: '6px', fontSize: '13px' } },
    h('span', {}, h('b', { style: { color, textDecoration: isOut(x.id) ? 'line-through' : 'none' } }, P.name), h('span', { class: 'muted small' }, ` ${P.pos} ${P.team}`),
      isOut(x.id) ? h('span', { class: 'warn small', style: { fontWeight: 700 } }, ` ${M.players[x.id].injury_status}${color === C.me ? ', still in your lineup!' : ''}`) : ''),
    h('span', { class: 'muted small' }, pts(x.p))); });
  return h('div', { class: 'grid g2', style: { gap: '12px', marginTop: '12px' } },
    h('div', {}, h('div', { class: 'small', style: { fontWeight: 700, marginBottom: '4px' } }, '📣 Root for'), list(mine, C.me)),
    h('div', {}, h('div', { class: 'small', style: { fontWeight: 700, marginBottom: '4px' } }, `🙅 Root against (${g.opp.owner})`), list(theirs, C.them)));
}

// across every game you're in: who to cheer and who to boo, weighted by how close the game is (a coin flip matters most)
function rootingGuide() {
  const net = new Map();
  for (const L of M.leagues) {
    const B = setup(L), g = myGame(L, B); if (!g) continue;
    const w = 0.25 + 3 * g.p * (1 - g.p); // 0.25 for a lock, 1 for a coin flip
    const add = (id, sign, p) => { const e = net.get(id) || { id, score: 0, for: [], against: [] }; e.score += sign * w * p; (sign > 0 ? e.for : e.against).push(L.nick); net.set(id, e); };
    for (const x of starters(L, L.me, g.wk)) if (x.p > 0 && !isOut(x.id)) add(x.id, 1, x.p);
    for (const x of starters(L, g.opp, g.wk)) if (x.p > 0 && !isOut(x.id)) add(x.id, -1, x.p);
  }
  if (!net.size) return '';
  const all = [...net.values()];
  const cheer = all.filter(e => e.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
  const boo = all.filter(e => e.score < 0).sort((a, b) => a.score - b.score).slice(0, 10);
  const torn = all.filter(e => e.for.length && e.against.length).sort((a, b) => (b.for.length + b.against.length) - (a.for.length + a.against.length)).slice(0, 6);
  const line = (e, color) => { const P = pl(e.id); return h('div', { style: { padding: '3px 0', fontSize: '13px' } },
    h('b', { style: { color } }, P.name), h('span', { class: 'muted small' }, ` ${P.pos} ${P.team} · `), h('span', { class: 'small' }, (color === C.me ? e.for : e.against).join(', '))); };
  return h('div', { class: 'panel' },
    h('h2', {}, '📣 This week\'s rooting guide'),
    h('div', { class: 'muted small', style: { marginBottom: '8px' } }, 'Starters in all your playoff games this week, ranked by how much they swing them: projection, how many of your games they are in, and how close those games are.'),
    h('div', { class: 'grid g3' },
      h('div', {}, h('div', { style: { fontWeight: 800, marginBottom: '4px' } }, 'Cheer 🙌'), cheer.map(e => line(e, C.me))),
      h('div', {}, h('div', { style: { fontWeight: 800, marginBottom: '4px' } }, 'Boo 👎'), boo.map(e => line(e, C.them))),
      h('div', {}, h('div', { style: { fontWeight: 800, marginBottom: '4px' } }, 'Conflicted 😬'), torn.length ? torn.map(e => { const P = pl(e.id); return h('div', { style: { padding: '3px 0', fontSize: '13px' } },
        h('b', {}, P.name), h('div', { class: 'small muted' }, `for you in ${e.for.join(', ')} · against you in ${e.against.join(', ')}`)); }) : h('div', { class: 'muted small' }, 'Nobody. Clean conscience.'))));
}

export default async function playoffsView() {
  const root = h('div');
  const live = {}; // league id -> {rid: points} for the week being played
  const draw = () => {
    const all = M.leagues.map(L => ({ L, B: setup(L) }));
    const inn = all.filter(x => x.B.seedOf.has(x.L.me.rid)).sort((a, b) => (b.B.adv(b.L.me).at(-1) || 0) - (a.B.adv(a.L.me).at(-1) || 0));
    const outL = all.filter(x => !x.B.seedOf.has(x.L.me.rid));
    root.replaceChildren(header(live), rootingGuide(), h('div', { class: 'grid g2' }, inn.map(({ L, B }) => arena(L, B, live[L.id]))),
      outL.length ? h('div', { class: 'panel' }, h('span', { class: 'muted' }, `🍿 Spectating: ${outL.map(x => x.L.nick).join(', ')}`),
        ...outL.map(({ L, B }) => h('details', { style: { marginTop: '6px' } }, h('summary', { class: 'small muted', style: { cursor: 'pointer' } }, `${L.nick} bracket`), bracket(L, B, live[L.id])))) : '');
  };
  await Promise.all(M.leagues.map(L => { const g = myGame(L, setup(L)); return g ? loadLineups(L, g.wk) : null; }));
  draw();
  // live scores while a playoff week is being played; refreshes every minute while the page is open
  const anyLive = M.leagues.some(L => M.week >= L.playoffStart);
  if (anyLive) {
    const poll = async () => {
      await Promise.all(M.leagues.filter(L => M.week >= L.playoffStart).map(async L => {
        const ms = await fetch(`${SL}/league/${L.id}/matchups/${M.week}`).then(r => r.ok ? r.json() : []).catch(() => []);
        live[L.id] = Object.fromEntries(ms.map(m => [m.roster_id, m.points || 0]));
      }));
      if (location.hash.startsWith('#/playoffs')) draw();
    };
    await poll();
    const iv = setInterval(() => { if (!location.hash.startsWith('#/playoffs')) return clearInterval(iv); poll(); }, 60000);
  }
  return root;
}

function header() {
  const mine = M.leagues.filter(L => setup(L).seedOf.has(L.me.rid));
  const alive = mine.filter(L => { const B = setup(L), A = B.adv(L.me); return !(B.started && B.cur > 0 && (A[B.cur - 1] ?? 0) < 0.005); });
  const atLeastOne = 1 - mine.reduce((a, L) => a * (1 - (L.sim?.[L.me.rid]?.adv?.at(-1) || 0)), 1);
  const wk = Math.min(...M.leagues.map(L => L.playoffStart));
  return h('div', { class: 'panel', style: { background: 'linear-gradient(120deg,#f97316,#dc2626)', color: '#fff', border: 'none' } },
    h('div', { style: { fontSize: '12px', letterSpacing: '4px', fontWeight: 700, opacity: .9 } }, M.week < wk ? `KICKOFF WEEK ${wk}` : `WEEK ${M.week}`),
    h('div', { style: { fontSize: '30px', fontWeight: 900, letterSpacing: '-.5px', margin: '2px 0 6px' } }, 'Win or go home 🏆'),
    h('div', { style: { fontSize: '15px' } }, `Still alive in ${alive.length} of ${M.leagues.length} leagues · ${pct(atLeastOne)} chance you hoist at least one trophy`),
    M.week < wk ? h('div', { style: { fontSize: '12px', marginTop: '6px', opacity: .85 } }, `Seeding locks when Sleeper finalizes week ${M.week} (Tuesday); a few numbers wobble until then.`) : '');
}

function arena(L, B, liveL) {
  const me = L.me, mySeed = B.seedOf.get(me.rid), A = B.adv(me);
  const out = B.started && B.cur > 0 && (A[B.cur - 1] ?? 0) < 0.005;
  const champ = A.at(-1) || 0;
  const steps = Array.from({ length: B.rounds }, (_, r) => {
    const done = (A[r] ?? 0) >= 0.995;
    return h('span', { style: { padding: '3px 10px', borderRadius: '999px', fontSize: '12px', fontWeight: 600, background: done ? 'var(--pos)' : 'var(--panel2)', color: done ? '#fff' : 'var(--ink)', border: '1px solid var(--line)' } },
      r === B.rounds - 1 ? `🏆 ${pct(A[r])}` : `${({ Semifinals: 'Semis', Championship: 'Final' })[roundName(r + 1, B.rounds)] || roundName(r + 1, B.rounds)} ${done ? '✓' : pct(A[r])}`);
  });
  return h('div', { class: 'panel', style: { borderTop: `4px solid ${out ? 'var(--line)' : C.heat}` } },
    h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'baseline' } },
      h('div', {}, h('span', { style: { fontSize: '20px', fontWeight: 800 } }, L.nick), h('span', { class: 'muted', style: { marginLeft: '8px' } }, `#${mySeed} seed`)),
      out ? h('span', { class: 'muted' }, 'Knocked out 💀') : h('span', { style: { fontWeight: 700 } }, `🏆 ${pct(champ)} to win it all`)),
    out ? '' : matchCard(L, B, liveL),
    out ? '' : rootLists(L, B),
    out ? '' : h('div', { class: 'row', style: { gap: '6px', marginTop: '12px' } }, h('span', { class: 'muted small' }, 'Road to the trophy:'), ...steps),
    h('details', { style: { marginTop: '10px' } }, h('summary', { class: 'small muted', style: { cursor: 'pointer' } }, 'Bracket'), bracket(L, B, liveL)));
}

// your game in the current round: you vs the opponent (or the likely opponents after a bye)
function matchCard(L, B, liveL) {
  const r = B.cur, me = L.me, wk = L.playoffStart + r;
  const i = B.slots.findIndex(t => t === me), span = 2 ** (r + 1), start = Math.floor(i / span) * span;
  const mineHalf = i < start + span / 2 ? 0 : 1;
  const other = half(B, B.slots.slice(start + (1 - mineHalf) * span / 2, start + (2 - mineHalf) * span / 2), r);
  const myP = r === 0 ? 1 : (B.adv(me)[r - 1] ?? 0);
  const p = myP ? (B.adv(me)[r] ?? 0) / myP : 0;
  const title = h('div', { style: { fontSize: '11px', letterSpacing: '3px', color: C.heat, fontWeight: 800, margin: '14px 0 8px' } }, `${roundName(r, B.rounds).toUpperCase()} · WEEK ${wk}`);
  if (!other.length) return h('div', {}, title, h('div', { style: { fontSize: '22px', fontWeight: 800 } }, '🛋️ Bye week. Feet up.'), nextUp(L, B));
  const opp = other[0].t, sure = other.length === 1 || other[0].p >= 0.995;
  const big = (t, align) => {
    const lv = liveL?.[t.rid], proj = L.weekly?.[t.rid]?.[wk];
    return h('div', { class: 'row', style: { flex: 1, gap: '10px', justifyContent: align === 'right' ? 'flex-end' : 'flex-start', flexDirection: align === 'right' ? 'row-reverse' : 'row' } },
      avatar(t, 48),
      h('div', { style: { textAlign: align } },
        h('div', { style: { fontSize: '18px', fontWeight: 800 } }, t === me ? 'You' : t.owner),
        B.started && lv != null ? h('div', { style: { fontSize: '30px', fontWeight: 900, lineHeight: 1 } }, pts(lv)) : '',
        h('div', { class: 'muted small' }, `#${B.seedOf.get(t.rid)} · proj ${pts(proj)}`)));
  };
  const [word, emoji] = vibe(p);
  return h('div', {}, title,
    h('div', { class: 'row', style: { alignItems: 'center', gap: '12px', flexWrap: 'nowrap' } },
      big(me, 'left'),
      h('div', { style: { fontSize: '20px', fontWeight: 900, color: C.heat } }, 'VS'),
      sure ? big(opp, 'right') : h('div', { style: { flex: 1, textAlign: 'right' } }, h('div', { class: 'muted small' }, 'Waiting on'), other.slice(0, 2).map(o => h('div', { style: { fontWeight: 700 } }, o.t.owner)))),
    // tug of war
    h('div', { style: { display: 'flex', height: '12px', borderRadius: '6px', overflow: 'hidden', marginTop: '12px', background: 'var(--panel2)' } },
      h('div', { style: { width: (p * 100).toFixed(1) + '%', background: C.me } }), h('div', { style: { flex: 1, background: C.them, opacity: .75 } })),
    h('div', { class: 'row', style: { justifyContent: 'space-between', marginTop: '6px' } },
      h('span', { style: { fontWeight: 700 } }, `${emoji} ${word}`), h('span', { class: 'muted small' }, `${pct(p)} to advance`)));
}

// after a bye: who you're likely to face next round
function nextUp(L, B) {
  const r = B.cur + 1; if (r >= B.rounds) return '';
  const i = B.slots.findIndex(t => t === L.me), span = 2 ** (r + 1), start = Math.floor(i / span) * span;
  const mineHalf = i < start + span / 2 ? 0 : 1;
  const g = B.slots.slice(start + (1 - mineHalf) * span / 2, start + (2 - mineHalf) * span / 2).filter(Boolean);
  if (g.length < 2) return '';
  const p0 = B.adv(g[0])[B.cur] ?? 0, p1 = B.adv(g[1])[B.cur] ?? 0, fav = p0 >= p1 ? g[0] : g[1];
  return h('div', { style: { marginTop: '8px' } }, '👀 Scouting ',
    h('b', {}, g[0].owner), ' vs ', h('b', {}, g[1].owner), ` for the right to face you. ${fav.owner} is the favorite.`);
}

function bracket(L, B, liveL) {
  const col = r => {
    const span = 2 ** (r + 1), wk = L.playoffStart + r, games = [];
    for (let s = 0; s < B.size; s += span) {
      const a = half(B, B.slots.slice(s, s + span / 2), r), b = half(B, B.slots.slice(s + span / 2, s + span), r);
      const row = x => h('div', { class: 'row', style: { justifyContent: 'space-between', gap: '8px', padding: '2px 0', fontWeight: x.t === L.me ? 800 : 400, color: x.t === L.me ? C.me : 'inherit', opacity: x.p < 0.995 ? 0.8 : 1 } },
        h('span', {}, `${B.seedOf.get(x.t.rid)}. ${x.t === L.me ? 'You' : x.t.owner}`, x.p < 0.995 ? h('span', { class: 'muted', style: { fontSize: '10px' } }, ` ${pct(x.p)} here`) : ''),
        h('span', {}, r === B.cur && B.started && liveL?.[x.t.rid] != null ? h('b', {}, pts(liveL[x.t.rid]) + ' ') : '', h('span', { class: 'muted', style: { fontSize: '11px' } }, `${pct(B.adv(x.t)[r])} win`)));
      const box = rows => h('div', {}, rows.length ? rows.slice(0, 4).map(row) : h('div', { class: 'muted small' }, 'BYE'));
      games.push(h('div', { style: { border: `1px solid ${C.line}`, borderRadius: '8px', padding: '6px 8px', marginBottom: '8px', background: 'rgba(255,255,255,.02)' } },
        box(a), h('div', { style: { borderTop: `1px dashed ${C.line}`, margin: '3px 0' } }), box(b)));
    }
    return h('div', { style: { minWidth: '210px', flex: 1 } },
      h('div', { class: 'muted', style: { fontSize: '11px', letterSpacing: '1px', textTransform: 'uppercase', marginBottom: '6px' } }, `${roundName(r, B.rounds)} · wk ${wk}`), games);
  };
  const champ = B.seeds.map(t => ({ t, p: B.adv(t).at(-1) || 0 })).filter(x => x.p >= 0.005).sort((a, b) => b.p - a.p);
  return h('div', { style: { overflowX: 'auto', marginTop: '8px' } }, h('div', { class: 'row', style: { gap: '12px', alignItems: 'flex-start' } },
    Array.from({ length: B.rounds }, (_, r) => col(r)),
    h('div', { style: { minWidth: '160px' } }, h('div', { class: 'muted', style: { fontSize: '11px', letterSpacing: '1px', textTransform: 'uppercase', marginBottom: '6px' } }, 'Champion'),
      champ.map(x => h('div', { class: 'row', style: { justifyContent: 'space-between', fontWeight: x.t === L.me ? 800 : 400, color: x.t === L.me ? C.me : 'inherit' } }, h('span', {}, x.t === L.me ? 'You' : x.t.owner), h('span', {}, pct(x.p)))))));
}
