// Playoff lobby: every league's bracket, your matchups this week, live scores, and the odds of each team getting
// through each round (from the season simulator, which replays finished playoff weeks with their real scores).
// Loaded only when opened.
import { M } from '../model.js';
import { h } from '../util.js';

const SL = 'https://api.sleeper.app/v1';
const pct = p => p == null ? '–' : p >= 0.995 ? '100%' : p < 0.005 ? '0%' : Math.round(p * 100) + '%';
const pts = x => x == null ? '–' : x.toFixed(1);
const C = { me: '#22c55e', bg: 'linear-gradient(160deg,#141821 0%,#0d0f14 100%)', line: 'rgba(255,255,255,.08)', heat: '#f97316' };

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

export default async function playoffsView() {
  const root = h('div');
  const live = {}; // league id -> {rid: points} for the week being played
  const draw = () => root.replaceChildren(header(live), ...M.leagues.map(L => ({ L, B: setup(L) }))
    .sort((a, b) => (b.B.seedOf.has(b.L.me.rid) - a.B.seedOf.has(a.L.me.rid)) || ((b.L.sim?.[b.L.me.rid]?.adv?.at(-1) || 0) - (a.L.sim?.[a.L.me.rid]?.adv?.at(-1) || 0)))
    .map(({ L, B }) => arena(L, B, live[L.id])));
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
  const titles = mine.reduce((a, L) => a + (L.sim?.[L.me.rid]?.adv?.at(-1) || 0), 0);
  const atLeastOne = 1 - mine.reduce((a, L) => a * (1 - (L.sim?.[L.me.rid]?.adv?.at(-1) || 0)), 1);
  const wk = Math.min(...M.leagues.map(L => L.playoffStart));
  const stat = (big, small) => h('div', { style: { minWidth: '120px' } }, h('div', { style: { fontSize: '30px', fontWeight: 800, letterSpacing: '-.5px' } }, big), h('div', { class: 'muted small' }, small));
  return h('div', { class: 'panel', style: { background: C.bg, border: `1px solid ${C.line}` } },
    h('div', { style: { fontSize: '12px', letterSpacing: '4px', color: C.heat, fontWeight: 700 } }, M.week < wk ? `PLAYOFFS START WEEK ${wk}` : `PLAYOFFS · WEEK ${M.week}`),
    h('h2', { style: { fontSize: '28px', margin: '4px 0 14px' } }, 'The Playoff Lobby'),
    h('div', { class: 'row', style: { gap: '28px', flexWrap: 'wrap' } },
      stat(`${mine.length}/${M.leagues.length}`, 'leagues in the playoffs'),
      stat(titles.toFixed(2), 'expected titles'),
      stat(pct(atLeastOne), 'chance of at least one title')),
    h('div', { class: 'small muted', style: { marginTop: '10px' } }, 'Odds from the season simulator: projections, weekly variance and injuries, with finished playoff weeks replayed from their real scores. Byes count as advancing.'),
    M.week < wk ? h('div', { class: 'small', style: { marginTop: '6px', color: C.heat } }, `Seeds shown from current standings. Until Sleeper finalizes week ${M.week} the simulator still treats seeding as open, so a few odds (byes, likely opponents) won't add up yet.`) : '');
}

function arena(L, B, liveL) {
  const me = L.me, mySeed = B.seedOf.get(me.rid), A = B.adv(me);
  if (!mySeed) return h('div', { class: 'panel', style: { opacity: .6 } },
    h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('b', {}, L.nick), h('span', { class: 'muted small' }, 'Out of the playoffs')),
    bracket(L, B, liveL));
  const out = B.started && B.cur > 0 && (A[B.cur - 1] ?? 0) < 0.005;
  const champ = A.at(-1) || 0;
  const path = Array.from({ length: B.rounds }, (_, r) => h('div', { style: { textAlign: 'center', flex: 1, padding: '6px', borderRight: r < B.rounds - 1 ? `1px solid ${C.line}` : 'none' } },
    h('div', { class: 'muted', style: { fontSize: '10px', textTransform: 'uppercase', letterSpacing: '1px' } }, r === B.rounds - 1 ? 'Win title' : `Win ${roundName(r, B.rounds).toLowerCase()}`),
    h('div', { style: { fontSize: '18px', fontWeight: 700, color: (A[r] ?? 0) >= 0.995 ? C.me : 'inherit' } }, pct(A[r]))));
  return h('div', { class: 'panel', style: { background: C.bg, border: `1px solid ${out ? C.line : 'rgba(34,197,94,.35)'}` } },
    h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: '8px' } },
      h('div', {}, h('span', { style: { fontSize: '20px', fontWeight: 800 } }, L.nick), h('span', { class: 'muted', style: { marginLeft: '10px' } }, `${mySeed} seed · ${me.wins}-${me.losses}${me.ties ? '-' + me.ties : ''}`)),
      h('div', { style: { textAlign: 'right' } }, h('div', { style: { fontSize: '26px', fontWeight: 800, color: out ? 'inherit' : C.heat } }, out ? 'Eliminated' : pct(champ)), out ? '' : h('div', { class: 'muted small' }, 'title odds'))),
    out ? '' : matchCard(L, B, liveL),
    out ? '' : h('div', { class: 'row', style: { marginTop: '10px', border: `1px solid ${C.line}`, borderRadius: '8px' } }, path),
    h('details', { style: { marginTop: '10px' } }, h('summary', { class: 'small muted', style: { cursor: 'pointer' } }, 'Full bracket'), bracket(L, B, liveL)));
}

// your game in the current round: you vs the opponent (or the likely opponents after a bye)
function matchCard(L, B, liveL) {
  const r = B.cur, me = L.me, wk = L.playoffStart + r;
  const i = B.slots.findIndex(t => t === me), span = 2 ** (r + 1), start = Math.floor(i / span) * span;
  const mineHalf = i < start + span / 2 ? 0 : 1;
  const other = half(B, B.slots.slice(start + (1 - mineHalf) * span / 2, start + (2 - mineHalf) * span / 2), r);
  const myP = r === 0 ? 1 : (B.adv(me)[r - 1] ?? 0);
  const winP = B.adv(me)[r];
  const side = (t, isMe, p) => {
    const proj = L.weekly?.[t.rid]?.[wk], lv = liveL?.[t.rid];
    return h('div', { style: { flex: 1, textAlign: isMe ? 'left' : 'right' } },
      h('div', { class: 'muted', style: { fontSize: '11px' } }, `${B.seedOf.get(t.rid)} seed${p != null && p < 0.995 ? ` · ${pct(p)} to get here` : ''}`),
      h('div', { style: { fontSize: '17px', fontWeight: 800, color: isMe ? C.me : 'inherit' } }, isMe ? 'You' : t.owner),
      lv != null && B.started ? h('div', { style: { fontSize: '28px', fontWeight: 800 } }, pts(lv)) : '',
      h('div', { class: 'muted small' }, `proj ${pts(proj)}`));
  };
  const bye = !other.length;
  const label = h('div', { style: { fontSize: '11px', letterSpacing: '3px', color: C.heat, fontWeight: 700, marginBottom: '6px' } },
    `${roundName(r, B.rounds).toUpperCase()} · WEEK ${wk}${myP < 0.995 ? ' (IF YOU GET THERE)' : ''}`);
  if (bye) return h('div', { style: { marginTop: '12px' } }, label, h('div', { style: { fontSize: '18px', fontWeight: 700 } }, 'BYE'),
    nextUp(L, B));
  return h('div', { style: { marginTop: '12px' } }, label,
    h('div', { class: 'row', style: { alignItems: 'center', gap: '12px' } },
      side(me, true, myP),
      h('div', { style: { textAlign: 'center', minWidth: '90px' } },
        h('div', { style: { fontSize: '13px', fontWeight: 800, letterSpacing: '2px', color: C.heat } }, 'VS'),
        h('div', { style: { fontSize: '22px', fontWeight: 800 } }, pct(myP ? winP / myP : 0)),
        h('div', { class: 'muted', style: { fontSize: '10px' } }, 'to win')),
      other.length === 1 || other[0].p >= 0.995 ? side(other[0].t, false, other[0].p)
        : h('div', { style: { flex: 1, textAlign: 'right' } }, h('div', { class: 'muted', style: { fontSize: '11px' } }, 'Likely opponent'),
          other.slice(0, 3).map(o => h('div', {}, h('b', {}, o.t.owner), h('span', { class: 'muted small' }, ` ${pct(o.p)}`))))),
    h('div', { style: { height: '6px', borderRadius: '3px', marginTop: '10px', background: 'rgba(255,255,255,.08)', overflow: 'hidden' } },
      h('div', { style: { width: pct(myP ? winP / myP : 0), height: '100%', background: C.me } })));
}

// after a bye: who you're likely to face next round
function nextUp(L, B) {
  const r = B.cur + 1; if (r >= B.rounds) return '';
  const i = B.slots.findIndex(t => t === L.me), span = 2 ** (r + 1), start = Math.floor(i / span) * span;
  const mineHalf = i < start + span / 2 ? 0 : 1;
  const opp = half(B, B.slots.slice(start + (1 - mineHalf) * span / 2, start + (2 - mineHalf) * span / 2), r);
  const g = B.slots.slice(start + (1 - mineHalf) * span / 2, start + (2 - mineHalf) * span / 2).filter(Boolean);
  const wk = L.playoffStart + B.cur;
  return h('div', { class: 'small', style: { marginTop: '6px' } }, `Next up in week ${wk + 1}, the winner of `,
    g.map((t, k) => h('span', {}, k ? ' vs ' : '', h('b', {}, `${t.owner} (${B.seedOf.get(t.rid)})`), ` proj ${pts(L.weekly?.[t.rid]?.[wk])}`)),
    h('span', { class: 'muted' }, ': ' + opp.map(o => `${o.t.owner} ${pct(o.p)}`).join(', ')));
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
