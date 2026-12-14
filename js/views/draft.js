// Rookie draft prep: your picks across every league (projected slots from the simulator, max PF draft order), the
// class with its ADP and the chance each player is still on the board at each pick (from real rookie drafts your
// league mates are in), and how each of your draftmates drafts. Data: data/drafts.json from the weekly draft scan.
// Loaded only when opened.
import { M, asset } from '../model.js';
import { h, fmt } from '../util.js';
import { posB, table, empty } from '../components.js';

const ORD = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 5: '5th' };
const slotLabel = (rd, s) => `${rd}.${String(s).padStart(2, '0')}`;
let DATA = null;
async function load() {
  if (DATA) return DATA;
  const get = f => fetch(f, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
  const [D, Mk] = await Promise.all([get('data/drafts.json'), get('data/mocks.json')]);
  DATA = D || (Mk ? { adp: {}, owners: {} } : null);
  if (DATA && Mk?.sources?.length) { DATA.adp[Mk.season + 'm'] = { sf: mockBoard(Mk) }; DATA.mockSources = Mk.sources; }
  return DATA;
}

// Expert mocks and big boards as if each were a draft: a player ranked r is still there at every pick up to r.
// A player missing from a list was still there through the end of that list; past its end the list says nothing.
function mockBoard(Mk) {
  const key = n => n.toLowerCase().replace(/[.'’]/g, '').replace(/\b(jr|iii|ii)\b/g, '').replace(/\s+/g, ' ').trim();
  const P = new Map();
  Mk.sources.forEach((src, si) => src.list.forEach(([name, pos, school], i) => {
    const k = key(name); if (!P.has(k)) P.set(k, { name, pos, team: school, ranks: {} }); P.get(k).ranks[si] = i + 1;
  }));
  const players = [];
  for (const p of P.values()) {
    const listed = Object.keys(p.ranks).length; if (listed < 2) continue;
    const rs = Mk.sources.map((src, si) => p.ranks[si] ?? (src.list.length >= 24 ? src.list.length + 1 : null)).filter(x => x != null);
    const avail = Array.from({ length: 60 }, (_, j) => { const k = j + 1; let a = 0, n = 0;
      Mk.sources.forEach((src, si) => { const r = p.ranks[si]; if (r != null) { n++; if (r >= k) a++; } else if (k <= src.list.length) { n++; a++; } });
      return n ? Math.round(a / n * 100) : null; });
    players.push({ name: p.name, pos: p.pos, team: p.team, n: listed, adp: rs.reduce((a, x) => a + x, 0) / rs.length, avail,
      ranks: Mk.sources.map((src, si) => `${src.name}: ${p.ranks[si] ?? '–'}`).join('\n') });
  }
  players.sort((a, b) => a.adp - b.adp);
  return { drafts: Mk.sources.length, mock: true, players };
}

export default async function draftView() {
  const root = h('div');
  const y = String(+M.season + 1);
  const picks = myPicks(y);
  const lgBox = h('div', {}, leagueBoard(y, null));
  root.append(summary(picks, y), lgBox, picksPanel(picks, y));
  const boardBox = h('div', {}, h('div', { class: 'panel muted small' }, 'Loading the rookie draft scan…')), mates = h('div');
  root.append(boardBox, mates);
  load().then(D => {
    if (!D) { boardBox.replaceChildren(h('div', { class: 'panel' }, h('h2', {}, 'Class board'), empty('The rookie draft scan has not run yet (it runs weekly on Tuesdays, or start it from GitHub Actions: "Rookie draft scan").'))); return; }
    const A = D?.adp?.[y]?.sf || D?.adp?.[y + 'm']?.sf;
    if (A) lgBox.replaceChildren(leagueBoard(y, A));
    boardBox.replaceChildren(board(D, picks, y));
    mates.replaceChildren(matesPanel(D));
  });
  return root;
}

// ---------- each league's draft board ----------
// Projected order: teams sorted by their expected slot from the simulator (max PF for non-playoff teams), linear
// rounds. Each cell shows who owns that pick now, highlighted when it's yours, and the consensus player there.
let boardLeague = null;
function leagueBoard(y, A) {
  const box = h('div', { class: 'panel' });
  const ls = M.leagues;
  boardLeague ||= ls.find(L => (L.me.picks || []).some(k => k.startsWith(`k:${y}:1:`)))?.id || ls[0]?.id;
  const draw = () => {
    const L = ls.find(x => x.id === boardLeague) || ls[0];
    const n = L.teams.length, rounds = L.draftRounds || 4;
    const exp = t => { const d = L.slotDist?.[t.rid] || []; let e = 0, tot = 0; d.forEach((p, s) => { if (s) { e += s * p; tot += p; } }); return tot ? e / tot : 99; };
    const order = [...L.teams].sort((a, b) => exp(a) - exp(b));
    const ownerOf = {}; for (const t of L.teams) for (const k of t.picks || []) { const [, py, rd, orig] = k.split(':'); if (py === y) ownerOf[rd + ':' + orig] = t; }
    const byAdp = A ? [...A.players].sort((a, b) => a.adp - b.adp) : [];
    const mineN = order.reduce((c, t) => c + Array.from({ length: rounds }, (_, r) => ownerOf[(r + 1) + ':' + t.rid] === L.me).filter(Boolean).length, 0);
    const cell = (rd, slot, t) => {
      const o = ownerOf[rd + ':' + t.rid], mine = o === L.me, p = (L.slotDist?.[t.rid] || [])[slot] || 0;
      const overall = (rd - 1) * n + slot, pl = byAdp[Math.round(((overall - 1) * 12) / n)];
      return h('td', { style: { padding: '6px', verticalAlign: 'top', minWidth: '92px', border: '1px solid var(--line, #2a2f3a)',
          background: mine ? 'rgba(34,197,94,.22)' : 'transparent', outline: mine ? '2px solid #22c55e' : 'none', outlineOffset: '-2px' } },
        h('div', { class: 'muted', style: { fontSize: '10px' } }, `${rd}.${String(slot).padStart(2, '0')}${rd === 1 ? ` · ${Math.round(p * 100)}%` : ''}`),
        h('div', { style: { fontWeight: mine ? 800 : 500, fontSize: '12px' } }, mine ? 'YOU' : (o?.owner || '?')),
        o !== t ? h('div', { class: 'muted', style: { fontSize: '10px' } }, `via ${t.owner}`) : '',
        pl ? h('div', { style: { fontSize: '10px', marginTop: '3px', opacity: .8 } }, `${pl.pos} ${pl.name}`) : '');
    };
    box.replaceChildren(
      h('h2', {}, `${y} draft boards`),
      h('div', { class: 'row', style: { gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
        h('select', { onchange: e => { boardLeague = e.target.value; draw(); } }, ls.map(x => h('option', { value: x.id, selected: x.id === L.id }, x.nick))),
        h('span', { class: 'small muted' }, `${mineN} of your picks highlighted. Order projected from the simulator (max PF for non-playoff teams); the % is the chance that team lands that slot.${A ? ` Player under each pick: ${A.mock ? 'expert mock' : 'real draft'} consensus at that spot.` : ''}`)),
      h('div', { style: { overflowX: 'auto', marginTop: '8px' } }, h('table', { style: { borderCollapse: 'collapse' } },
        h('tbody', {}, Array.from({ length: rounds }, (_, r) => h('tr', {}, order.map((t, i) => cell(r + 1, i + 1, t))))))));
  };
  draw();
  return box;
}

// ---------- your picks ----------
function myPicks(y) {
  const out = [];
  for (const L of M.leagues) for (const k of L.me.picks || []) {
    const [, py, rd, orig] = k.split(':'); if (py !== y) continue;
    const dist = L.slotDist?.[orig] || [], n = L.numTeams || L.teams.length;
    let best = 0, bs = null; dist.forEach((p, s) => { if (s && p > best) { best = p; bs = s; } });
    const lo = dist.findIndex((p, s) => s && p > 0.05), hi = dist.length - 1 - [...dist].reverse().findIndex(p => p > 0.05);
    const a = asset(L, k), ot = L.byRid?.[orig];
    out.push({ L, key: k, rd: +rd, orig: ot?.owner || orig, own: ot === L.me, slot: bs, p: best, lo: lo > 0 ? lo : bs, hi: hi > 0 && hi < dist.length ? hi : bs, n, tat: a.tat || 0, fc: a.fc || 0, sf: (L.fmt?.numQbs || 1) > 1 });
  }
  return out.sort((a, b) => a.rd - b.rd || (a.slot || 99) - (b.slot || 99));
}

function summary(picks, y) {
  const nL = M.leagues.length, by = r => picks.filter(p => p.rd === r).length;
  const rounds = [1, 2, 3, 4].filter(r => by(r) || r <= 3);
  return h('div', { class: 'panel' }, h('h2', {}, `${y} rookie drafts`),
    h('div', { class: 'row', style: { gap: '28px', flexWrap: 'wrap' } }, rounds.map(r => h('div', {},
      h('div', { class: 'muted small' }, `${ORD[r]}s`), h('div', { style: { fontSize: '26px', fontWeight: 700 } }, by(r)),
      h('div', { class: 'muted small' }, `${(by(r) / nL).toFixed(2)}× a normal share`)))),
    h('p', { class: 'small muted', style: { marginTop: '8px' } }, `Sanderson's target exposures ("1X" = one share per 12 drafts) assume one pick per round per league. Multiply them by the numbers above: with ${(by(1) / nL).toFixed(2)}× the usual 1sts you can take that many times more first-round shares. Draft order is projected with max PF for the non-playoff teams.`));
}

function picksPanel(picks, y) {
  if (!picks.length) return h('div', { class: 'panel' }, h('h2', {}, 'Your picks'), empty(`No ${y} picks.`));
  return h('div', { class: 'panel' }, h('h2', {}, 'Your picks'),
    table([
      { key: 'league', label: 'League', n: false },
      { key: 'pick', label: 'Pick', n: false },
      { key: 'slot', label: 'Projected', n: false, fmt: (v, r) => r.slot ? h('span', {}, h('b', {}, slotLabel(r.rd, r.slot)), h('span', { class: 'muted' }, ` ${Math.round(r.p * 100)}%${r.lo !== r.hi ? ` · range ${slotLabel(r.rd, r.lo)}–${slotLabel(r.rd, r.hi)}` : ' · locked'}`)) : '–' },
      { key: 'tat', label: 'Sanderson', n: true, fmt: v => fmt(v) },
      { key: 'fc', label: 'FC', n: true, fmt: v => fmt(v) },
    ], picks.map(p => ({ ...p, league: p.L.nick, pick: `${ORD[p.rd]}${p.own ? '' : ` (${p.orig})`}` })), { sortKey: null }));
}

// ---------- class board: ADP and availability by pick ----------
function board(D, picks, y) {
  const seasons = Object.keys(D.adp || {}).sort().reverse();
  if (!seasons.length) return h('div', { class: 'panel' }, h('h2', {}, 'Class board'), empty('No rookie drafts in the scan yet.'));
  let season = seasons.includes(y) ? y : seasons.includes(y + 'm') ? y + 'm' : seasons[0];
  const fmtKey = 'sf'; let upto = 24, filter = '';
  const body = h('div');
  const draw = () => {
    const A = D.adp[season]?.[fmtKey];
    if (!A) { body.replaceChildren(empty(`No Superflex drafts for ${season} in the scan.`)); return; }
    // columns where you pick (projected), in this format, for the upcoming class
    const mine = new Set(season === y || season === y + 'm' ? picks.filter(p => p.slot).map(p => (p.rd - 1) * 12 + Math.round(p.slot * 12 / p.n)) : []);
    const cols = Array.from({ length: upto }, (_, i) => i + 1);
    const rows = A.players.filter(p => !filter || p.pos === filter).filter(p => p.adp <= upto + 6);
    const cell = v => { if (v == null) return h('td', { class: 'muted', style: { textAlign: 'center', fontSize: '11px' } }, '?'); const a = v / 100; return h('td', { title: `${v}% still available`, style: { background: `rgba(59,130,246,${(a * 0.85).toFixed(2)})`, color: a > 0.55 ? '#fff' : 'inherit', textAlign: 'center', fontSize: '11px', padding: '2px 3px' } }, v >= 99 ? '100%' : v < 1 ? '0%' : v + '%'); };
    body.replaceChildren(
      h('div', { class: 'small muted', style: { margin: '4px 0 8px' } }, A.mock
        ? `Consensus of ${A.drafts} expert Superflex mocks and big boards (${(D.mockSources || []).map(x => `${x.name}, ${x.date}`).join('; ')}). Each cell: % of them where the player is still on the board at that pick; ? means no list goes that deep. Players on at least two lists. Hover a name for each source's rank. Pre-NFL Draft, so expect big moves in April.${mine.size ? ' Bold columns are your projected picks.' : ''}`
        : `${A.drafts} Superflex rookie drafts in ${season} from leagues your draftmates are in. Each cell: % of drafts where the player was still on the board at that pick (12-team scale).${mine.size ? ' Bold columns are your projected picks.' : ''}`),
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'small', style: { borderCollapse: 'collapse' } },
        h('thead', {}, h('tr', {}, h('th', { style: { textAlign: 'left' } }, 'ADP'), h('th', { style: { textAlign: 'left' } }, 'Player'),           cols.map(c => h('th', { style: { fontSize: '10px', padding: '2px', fontWeight: mine.has(c) ? 800 : 400, color: mine.has(c) ? 'var(--accent)' : 'var(--muted)' } }, slotLabel(Math.ceil(c / 12), ((c - 1) % 12) + 1))))),
        h('tbody', {}, rows.map(p => h('tr', {},
          h('td', {}, slotLabel(Math.ceil(p.adp / 12), Math.max(1, Math.round(((p.adp - 1) % 12) + 1)))),
          h('td', { title: p.ranks || '', style: { whiteSpace: 'nowrap', paddingRight: '8px' } }, posB(p.pos), ' ', p.name, h('span', { class: 'muted' }, ` ${p.team}`)),
          cols.map(c => { const td = cell(p.avail[c - 1] ?? 0); if (mine.has(c)) td.style.outline = '1px solid var(--accent)'; return td; })))))));
  };
  const sel = (opts, cur, on) => h('select', { onchange: e => { on(e.target.value); draw(); } }, opts.map(([v, l]) => h('option', { value: v, selected: v === cur }, l)));
  draw();
  return h('div', { class: 'panel' }, h('h2', {}, 'Class board: ADP and availability by pick'),
    h('div', { class: 'row', style: { gap: '10px', flexWrap: 'wrap' } },
      sel(seasons.map(s => [s, s.endsWith('m') ? `${s.slice(0, -1)} class: expert mocks` : `${s} class${s === y ? '' : s < y ? ' (past)' : ''}`]), season, v => season = v),
      sel([['', 'All positions'], ['QB', 'QB'], ['RB', 'RB'], ['WR', 'WR'], ['TE', 'TE']], filter, v => filter = v),
      sel([[12, 'Round 1'], [24, 'Rounds 1-2'], [36, 'Rounds 1-3']].map(([v, l]) => [String(v), l]), String(upto), v => upto = +v)),
    !seasons.includes(y) ? h('div', { class: 'small', style: { marginTop: '6px' } }, `No real ${y} rookie drafts yet; they fill in from the spring. Until then: expert mocks for ${y}, and past classes to see how your rooms draft.`) : '',
    body);
}

// ---------- draftmates ----------
function matesPanel(D) {
  const O = D.owners || {};
  const leagues = M.leagues.filter(L => L.teams.some(t => O[t.ownerId]));
  if (!leagues.length) return '';
  let L = leagues[0];
  const body = h('div');
  const style = p => p.mad == null || p.drafts < 5 ? 'Too few drafts' : p.mad <= 4 ? 'Follows ADP' : p.mad <= 7 ? 'Mostly ADP' : 'Goes his own way';
  const pref = p => (p.picks || 0) < 15 ? [] : Object.entries(p.posPref || {}).filter(([, v]) => Math.abs(v) >= 0.25).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .map(([ps, v]) => h('span', { class: v > 0 ? 'pos' : 'neg', style: { marginRight: '6px' } }, `${ps} ${v > 0 ? '+' : ''}${Math.round(v * 100)}%`));
  const draw = () => body.replaceChildren(table([
    { key: 'owner', label: 'Owner', n: false, fmt: (v, r) => h('a', { href: `#/owner/${r.oid}` }, v) },
    { key: 'drafts', label: 'Rookie drafts seen', n: true },
    { key: 'mad', label: 'Avg distance from ADP', n: true, fmt: v => v == null ? '–' : `${v} picks` },
    { key: 'style', label: 'Style', n: false },
    { key: 'reach', label: 'Reaches', n: true, fmt: v => v == null ? '–' : Math.round(v * 100) + '%' },
    { key: 'pref', label: 'Takes more / fewer than the room', n: false, fmt: (v, r) => h('span', {}, ...pref(r.p)) },
    { key: 'big', label: 'Biggest reaches', n: false, fmt: (v, r) => h('span', { class: 'small' }, [...new Map((r.p.reaches || []).map(x => [x.name + x.y, x])).values()].slice(0, 3).map(x => `${x.name} ${x.y} (${slotLabel(Math.ceil(x.at / 12), ((x.at - 1) % 12) + 1)}, ADP ${x.adp.toFixed(0)})`).join(' · ')) },
  ], L.teams.filter(t => t !== L.me && O[t.ownerId]).map(t => { const p = O[t.ownerId]; return { owner: t.owner, oid: t.ownerId, drafts: p.drafts, mad: p.mad, style: style(p), reach: p.reach, p }; }), { sortKey: 'mad' }));
  draw();
  return h('div', { class: 'panel' }, h('h2', {}, 'Your draftmates'),
    h('div', { class: 'small muted', style: { marginBottom: '6px' } }, 'From every Superflex rookie draft in each owner\'s dynasty leagues (last three seasons). Distance from ADP is in picks on a 12-team scale; a reach is a pick 6+ spots ahead of ADP. Position lean compares his picks with what the room takes in the same rounds.'),
    h('select', { onchange: e => { L = leagues.find(x => x.id === e.target.value); draw(); } }, leagues.map(x => h('option', { value: x.id }, x.nick))),
    body);
}
