// Owner profile: one person across every dynasty league he plays in (not just yours). Loaded only when you open it:
// it walks his Sleeper leagues for the last few seasons (records, rookie drafts, traded picks), so it makes a few
// hundred API calls the first time; everything is cached afterwards (past seasons for a month).
import { M } from '../model.js';
import { cachedJson } from '../db.js';
import { profiles } from '../owners.js';
import { loadAffinity } from '../affinity.js';
import { h, fmt, sgn, f1, pool } from '../util.js';
import { posB, table, empty } from '../components.js';

const SL = 'https://api.sleeper.app/v1', MIN = 60e3, HOUR = 3600e3, DAY = 864e5;
const SEASONS_BACK = 4, MAX_LEAGUES = 40;
const get = (u, ttl) => cachedJson(u, ttl).catch(() => null);

export default async function ownerView(uid) {
  if (!uid) return empty('No owner chosen.');
  const shared = M.leagues.filter(L => L.teams.some(t => t.ownerId === uid));
  const nameHere = shared.map(L => L.teams.find(t => t.ownerId === uid)?.owner).find(Boolean);
  const root = h('div');
  const head = h('div', { class: 'panel' }, h('h2', { style: { margin: 0 } }, nameHere || 'Owner'),
    h('div', { class: 'muted small' }, shared.length ? ['In your leagues: ', ...shared.map(L => h('a', { href: `#/owners/${L.id}/${uid}`, style: { marginRight: '8px' } }, L.nick))] : 'Not in any of your leagues'));
  const status = h('div', { class: 'muted small', style: { marginTop: '6px' } }, 'Loading his leagues…');
  head.append(status);
  const S = { summary: h('div'), draft: h('div'), picks: h('div'), portfolio: h('div'), trades: h('div') };
  root.append(head, S.summary, S.draft, S.picks, S.portfolio, S.trades);
  // fill in the background so the page shows right away
  load(uid, S, status, shared).catch(e => { console.error(e); status.textContent = 'Could not load everything: ' + e.message; });
  return root;
}

async function load(uid, S, status, shared) {
  // portfolio / buying / selling from the weekly owner scan (data/owners.json): quick, so first
  loadAffinity().then(() => S.portfolio.replaceChildren(portfolioPanel(uid))).catch(() => {});
  recentTrades(uid, shared).then(n => S.trades.replaceChildren(n)).catch(() => {});

  const st = await get(`${SL}/state/nfl`, 30 * MIN);
  const cur = +(st?.league_season || st?.season || new Date().getFullYear());
  const seasons = []; for (let y = cur; y >= cur - SEASONS_BACK; y--) seasons.push(y);
  const bySeason = await pool(seasons, 3, y => get(`${SL}/user/${uid}/leagues/nfl/${y}`, y === cur ? 6 * HOUR : 30 * DAY));
  const ls = [];
  seasons.forEach((y, i) => (bySeason[i] || []).filter(l => l.settings?.type === 2).slice(0, MAX_LEAGUES).forEach(l => ls.push({ ...l, _season: y, _cur: y === cur })));
  const allNow = (bySeason[0] || []).length, dynNow = ls.filter(l => l._cur).length;
  status.textContent = `Reading ${ls.length} dynasty league-seasons…`;

  let done = 0;
  const per = await pool(ls, 6, async l => {
    const ttl = l._cur ? 20 * MIN : 30 * DAY;
    const rs = await get(`${SL}/league/${l.league_id}/rosters`, ttl) || [];
    const me = rs.find(r => r.owner_id === uid || (r.co_owners || []).includes(uid));
    const out = { l, rid: me?.roster_id, rec: me?.settings ? { w: me.settings.wins || 0, l: me.settings.losses || 0, t: me.settings.ties || 0 } : null, drafts: [], future: null, sales: [] };
    if (!me) return out;
    // every time his own 1st left his hands in this league-season, and when (offseason trades sit in week 0/1)
    const wks = await pool(Array.from({ length: 19 }, (_, w) => w), 4, w => get(`${SL}/league/${l.league_id}/transactions/${w}`, ttl));
    for (const tx of wks) for (const t of tx || []) if (t.type === 'trade' && t.status === 'complete')
      for (const d of t.draft_picks || []) if (d.round === 1 && d.roster_id === me.roster_id && d.previous_owner_id === me.roster_id) out.sales.push({ season: +d.season, ts: t.status_updated || t.created });
    const ds = await get(`${SL}/league/${l.league_id}/drafts`, l._cur ? 6 * HOUR : 30 * DAY) || [];
    for (const d of ds) {
      if (d.status !== 'complete' || (d.settings?.rounds || 99) > 6) continue; // rookie drafts only, not startups
      const slot = d.draft_order?.[uid] ?? Object.entries(d.slot_to_roster_id || {}).find(([, r]) => r === me.roster_id)?.[0];
      if (!slot) continue;
      const picks = await get(`${SL}/draft/${d.draft_id}/picks`, 30 * DAY) || [];
      out.drafts.push({ season: d.season, slot: +slot, teams: d.settings?.teams || rs.length, picks, rid: me.roster_id });
    }
    if (l._cur) {
      const tp = await get(`${SL}/league/${l.league_id}/traded_picks`, HOUR) || [];
      out.future = { inn: tp.filter(p => p.owner_id === me.roster_id && p.roster_id !== me.roster_id), out: tp.filter(p => p.roster_id === me.roster_id && p.owner_id !== me.roster_id) };
    }
    if (++done % 10 === 0) status.textContent = `Reading league-seasons… ${done}/${ls.length}`;
    return out;
  });
  status.textContent = `${dynNow} dynasty leagues this season (${allNow} leagues in all) · ${ls.length} dynasty league-seasons since ${cur - SEASONS_BACK} read`;

  S.summary.replaceChildren(summaryPanel(per, cur, dynNow, allNow));
  S.draft.replaceChildren(draftPanel(per), salesPanel(per));
  S.picks.replaceChildren(picksPanel(per));
}

function summaryPanel(per, cur, dynNow, allNow) {
  const rows = {};
  let W = 0, Lo = 0, T = 0;
  for (const p of per) { if (!p.rec) continue; const r = rows[p.l._season] ||= { w: 0, l: 0, t: 0, n: 0 }; r.w += p.rec.w; r.l += p.rec.l; r.t += p.rec.t; r.n++; W += p.rec.w; Lo += p.rec.l; T += p.rec.t; }
  const pct = (w, l, t) => (w + l + t) ? (w + 0.5 * t) / (w + l + t) : null;
  const all = pct(W, Lo, T);
  return h('div', { class: 'panel' }, h('h2', {}, 'Record'),
    h('div', { class: 'row', style: { gap: '24px', flexWrap: 'wrap' } },
      stat('Dynasty leagues now', dynNow, `${allNow} leagues of any kind`),
      stat('All-time win %', all == null ? '–' : Math.round(all * 100) + '%', `${W}-${Lo}${T ? '-' + T : ''} in dynasty leagues since ${cur - SEASONS_BACK}`)),
    h('div', { class: 'small muted', style: { marginTop: '8px' } }, Object.keys(rows).sort((a, b) => b - a).map(y => { const r = rows[y], p = pct(r.w, r.l, r.t); return h('span', { style: { marginRight: '14px' } }, `${y}: ${p == null ? '–' : Math.round(p * 100) + '%'} (${r.n} lg)`); })),
    h('div', { class: 'small muted' }, 'This season counts games played so far.'));
}

const stat = (label, v, sub) => h('div', {}, h('div', { class: 'muted small' }, label), h('div', { style: { fontSize: '26px', fontWeight: 700 } }, v), sub ? h('div', { class: 'muted small' }, sub) : '');

// Where his own 1st landed in each rookie draft (his finish the year before), and whether he still had it
function draftPanel(per) {
  const ds = per.flatMap(p => p.drafts);
  if (!ds.length) return h('div', { class: 'panel' }, h('h2', {}, 'His own 1st, by draft slot'), empty('No completed rookie drafts found.'));
  const maxSlot = Math.max(12, ...ds.map(d => d.teams || 12));
  const tot = Array(maxSlot + 1).fill(0), kept = Array(maxSlot + 1).fill(0);
  for (const d of ds) {
    if (d.slot > maxSlot) continue;
    tot[d.slot]++;
    const own = d.picks.find(p => p.round === 1 && p.draft_slot === d.slot);
    if (own && own.roster_id === d.rid) kept[d.slot]++;
  }
  const n = sum(tot), k = sum(kept);
  const third = Math.ceil(maxSlot / 3), grp = (a, b) => { let t = 0, kk = 0; for (let s = a; s <= b; s++) { t += tot[s]; kk += kept[s]; } return t ? `${kk}/${t}` : '–'; };
  // SVG histogram: bar = times his own pick landed there, filled part = times he still owned it
  const W = 560, H = 180, pad = 26, bw = (W - pad) / maxSlot, top = Math.max(1, ...tot);
  const y = v => H - 20 - (v / top) * (H - 40);
  const bars = [];
  for (let s = 1; s <= maxSlot; s++) {
    const x = pad + (s - 1) * bw + 3, w = bw - 6;
    bars.push(`<rect x="${x}" y="${y(tot[s])}" width="${w}" height="${H - 20 - y(tot[s])}" fill="var(--line)" rx="3"><title>Slot ${s}: own 1st landed here ${tot[s]}×, still had it ${kept[s]}×</title></rect>`);
    if (kept[s]) bars.push(`<rect x="${x}" y="${y(kept[s])}" width="${w}" height="${H - 20 - y(kept[s])}" fill="var(--accent)" rx="3"><title>Slot ${s}: still had it ${kept[s]}×</title></rect>`);
    if (tot[s]) bars.push(`<text x="${x + w / 2}" y="${y(tot[s]) - 4}" font-size="10" text-anchor="middle" fill="var(--muted)">${kept[s]}/${tot[s]}</text>`);
    bars.push(`<text x="${x + w / 2}" y="${H - 6}" font-size="10" text-anchor="middle" fill="var(--muted)">${s}</text>`);
  }
  const svg = h('div'); svg.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W}px">${bars.join('')}</svg>`;
  return h('div', { class: 'panel' }, h('h2', {}, 'His own 1st, by draft slot'),
    h('div', { class: 'muted small', style: { marginBottom: '6px' } }, `Every completed rookie draft in his dynasty leagues: where his own 1st landed (set by his finish the year before) and, in blue, the times he still owned it on draft day. ${n} drafts.`),
    svg,
    h('div', { class: 'small' }, `Kept his own 1st ${k}/${n} times (${n ? Math.round(k / n * 100) : 0}%) · picks 1-${third}: ${grp(1, third)} · ${third + 1}-${2 * third}: ${grp(third + 1, 2 * third)} · ${2 * third + 1}-${maxSlot}: ${grp(2 * third + 1, maxSlot)}`),
    h('div', { class: 'muted small' }, k / Math.max(1, n) < 0.5 ? 'He usually moves his own 1st before the draft: a likely seller of future 1sts.' : 'He usually holds his own 1st into the draft.'));
}

// When he trades his own 1st away: before the season that sets it (a true future pick), during it, or after it
// (when he knows about where it lands). That decides when to ask him for it.
function salesPanel(per) {
  const all = [];
  for (const p of per) for (const s of p.sales || []) {
    const start = Date.UTC(s.season - 1, 8, 1), end = Date.UTC(s.season, 0, 12);
    const when = s.ts < start ? 'early' : s.ts <= end ? 'during' : 'after';
    const d = p.drafts.find(x => +x.season === s.season);
    all.push({ ...s, when, slot: when === 'after' && d ? d.slot : null, teams: d?.teams || 12, lg: p.l.name });
  }
  if (!all.length) return h('div', { class: 'panel' }, h('h2', {}, 'When he sells his own 1st'), empty('He hasn’t traded away his own 1st in the leagues read.'));
  const n = all.length, c = k => all.filter(x => x.when === k).length;
  const E = c('early'), D = c('during'), A = c('after');
  const slots = all.filter(x => x.slot); const late = slots.filter(x => x.slot > x.teams * 2 / 3).length;
  const tile = (num, label, sub, hot) => h('div', { style: { flex: '1 1 160px', padding: '12px 14px', borderRadius: '10px', background: hot ? 'rgba(59,130,246,.12)' : 'var(--panel2, rgba(0,0,0,.03))', border: hot ? '2px solid var(--accent)' : '1px solid var(--line)' } },
    h('div', { style: { fontSize: '28px', fontWeight: 800 } }, `${num}`, h('span', { class: 'muted', style: { fontSize: '14px', fontWeight: 600 } }, ` / ${n}`)),
    h('div', { style: { fontWeight: 700 } }, label), h('div', { class: 'muted small' }, sub));
  const top = Math.max(E, D, A);
  const take = A === top
    ? `Sells once his finish is known${slots.length ? ` (${late}/${slots.length} of those were late 1sts)` : ''}. Best time to ask: between the end of the season and the rookie draft.`
    : E === top ? 'Sells future 1sts well ahead, often bundled. Ask for next year’s 1st any time; he doesn’t wait to see how his team does.'
    : 'Sells during the season, often for a playoff push. Ask while he’s chasing a title.';
  const dur = all.filter(x => x.when === 'during').sort((a, b) => b.ts - a.ts).slice(0, 6);
  return h('div', { class: 'panel', style: { borderLeft: '4px solid var(--accent)' } },
    h('h2', {}, 'When he sells his own 1st'),
    h('div', { style: { fontSize: '15px', fontWeight: 600, margin: '2px 0 12px' } }, '👉 ' + take),
    h('div', { class: 'row', style: { gap: '10px', flexWrap: 'wrap' } },
      tile(A, 'After the season', 'Before the draft, when he knows roughly where it lands', A === top),
      tile(E, 'A season or more ahead', 'A true future 1st, slot unknown', E === top),
      tile(D, 'During the season', 'Partway through the year that sets it', D === top)),
    dur.length ? h('div', { class: 'small muted', style: { marginTop: '10px' } }, 'In-season sales: ' + dur.map(x => `${x.season} 1st, ${x.lg} (${new Date(x.ts).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })})`).join(' · ')) : '',
    h('div', { class: 'muted small', style: { marginTop: '6px' } }, `${n} times his own 1st left his roster in a trade, across the dynasty leagues read. "During the season" runs Sept 1 to mid-January.`));
}

// Picks in vs out: made in past rookie drafts with someone else's pick / his pick made by someone else, plus future picks held now
function picksPanel(per) {
  const R = () => ({ 1: 0, 2: 0, 3: 0, 4: 0 });
  const inD = R(), outD = R(), inF = R(), outF = R();
  for (const p of per) {
    for (const d of p.drafts) for (const pk of d.picks) {
      const rd = Math.min(4, pk.round);
      if (pk.roster_id === d.rid && pk.draft_slot !== d.slot) inD[rd]++;
      else if (pk.roster_id !== d.rid && pk.draft_slot === d.slot) outD[rd]++;
    }
    if (p.future) { p.future.inn.forEach(x => inF[Math.min(4, x.round)]++); p.future.out.forEach(x => outF[Math.min(4, x.round)]++); }
  }
  const line = o => [1, 2, 3, 4].map(r => `${o[r]}× R${r === 4 ? '4+' : r}`).join(' · ');
  const tIn = sum(Object.values(inD)) + sum(Object.values(inF)), tOut = sum(Object.values(outD)) + sum(Object.values(outF));
  const fIn = inD[1] + inF[1], fOut = outD[1] + outF[1];
  return h('div', { class: 'panel' }, h('h2', {}, 'Picks traded for vs traded away'),
    h('div', { class: 'row', style: { gap: '24px', flexWrap: 'wrap' } },
      stat('Picks in', tIn, `${fIn} 1sts`), stat('Picks out', tOut, `${fOut} 1sts`), stat('Net', sgn(tIn - tOut), tIn - tOut > 3 ? 'Pick accumulator' : tIn - tOut < -3 ? 'Spends picks' : 'About even')),
    h('div', { class: 'small', style: { marginTop: '8px' } }, h('b', {}, 'Past rookie drafts: '), `picked with others' picks ${line(inD)} · his picks used by others ${line(outD)}`),
    h('div', { class: 'small' }, h('b', {}, 'Future picks now: '), `holds others' ${line(inF)} · others hold his ${line(outF)}`));
}

function portfolioPanel(uid) {
  const g = M.ownersGlobal?.[uid];
  const fc = M.fc?.['12-2-1']?.byId || M.leagues[0]?.fc?.byId;
  const val = pid => fc?.get(String(pid))?.value || 0;
  const nm = pid => M.players[pid]?.full_name || pid, ps = pid => M.players[pid]?.position || '?';
  if (!g) return h('div', { class: 'panel' }, h('h2', {}, 'Portfolio'), empty('Not in the weekly owner scan yet (it covers everyone in your leagues).'));
  const own = Object.entries(g.own || {}).map(([pid, c]) => ({ pid, c, v: val(pid) })).sort((a, b) => b.c - a.c || b.v - a.v).slice(0, 20);
  const list = (o, cls) => Object.entries(o || {}).map(([pid, c]) => ({ pid, c, v: val(pid) })).sort((a, b) => b.c - a.c || b.v - a.v).slice(0, 10)
    .map(r => h('div', { class: 'small' }, posB(ps(r.pid)), ' ', nm(r.pid), h('span', { class: 'muted' }, ` ×${r.c} · FC ${fmt(r.v)}`)));
  const how = pid => { const e = g.hist?.[pid]; return e ? [e.d && `${e.d} drafted`, e.t && `${e.t} traded for`, e.w && `${e.w} waivers`, e.x && `${e.x} traded away`].filter(Boolean).join(', ') : ''; };
  return h('div', { class: 'grid g2' },
    h('div', { class: 'panel' }, h('h2', {}, `Portfolio (${g.n} dynasty leagues)`),
      table([
        { key: 'name', label: 'Player', n: false, fmt: (v, r) => h('span', {}, posB(r.pos), ' ', v) },
        { key: 'c', label: 'Owns', n: true, fmt: v => `${v}/${g.n}` },
        { key: 'v', label: 'FC', n: true, fmt: v => fmt(v) },
        { key: 'how', label: 'How he got him', n: false },
      ], own.map(r => ({ ...r, name: nm(r.pid), pos: ps(r.pid), how: how(r.pid) })), { sortKey: 'c' })),
    h('div', { class: 'panel' }, h('h2', {}, 'Buying and selling (last 90 days)'),
      h('div', { class: 'grid g2' },
        h('div', {}, h('b', { class: 'pos' }, 'Buying'), ...(list(g.buy).length ? list(g.buy) : [h('div', { class: 'muted small' }, 'nothing lately')])),
        h('div', {}, h('b', { class: 'neg' }, 'Selling'), ...(list(g.sell).length ? list(g.sell) : [h('div', { class: 'muted small' }, 'nothing lately')]))),
      g.act ? h('div', { class: 'muted small', style: { marginTop: '8px' } }, `${g.act.trades || 0} trades and ${g.act.waivers || 0} waiver moves in 90 days${g.act.last ? ` · last move ${new Date(g.act.last).toLocaleDateString()}` : ''}`) : ''));
}

// His trades in the leagues you share, valued at the time (DynastyProcess weekly history on the FantasyCalc scale)
async function recentTrades(uid, shared) {
  const rows = [];
  for (const L of shared) {
    const P = await profiles(L).catch(() => []);
    const p = P.find(x => x.team.ownerId === uid);
    for (const x of p?.trades || []) rows.push({ L, x });
  }
  rows.sort((a, b) => b.x.date - a.x.date);
  if (!rows.length) return h('div', { class: 'panel' }, h('h2', {}, 'Recent trades'), empty('No trades in the leagues you share.'));
  return h('div', { class: 'panel' }, h('h2', {}, 'Recent trades (leagues you share)'),
    h('div', { class: 'muted small' }, '"At the time" values each side with market values from the week of the trade; "today" is hindsight.'),
    rows.slice(0, 15).map(({ L, x }) => h('div', { style: { borderTop: '1px solid var(--line)', padding: '6px 0' } },
      h('div', { class: 'muted small' }, `${x.date.toLocaleDateString()} · ${L.nick} · with ${x.others.map(o => L.teams.find(t => t.ownerId === o.ownerId)?.owner || 'former owner').join(', ')}`,
        x.me.fcNetThen != null ? [' · at the time ', h('span', { class: x.me.fcNetThen >= 0 ? 'pos' : 'neg' }, f1(L, x.me.fcNetThen))] : '',
        ' · today ', h('span', { class: x.me.fcNet >= 0 ? 'pos' : 'neg' }, f1(L, x.me.fcNet))),
      h('div', { class: 'small' }, h('span', { class: 'pos' }, 'Got '), x.me.got.map(a => h('span', { style: { marginRight: '6px' } }, posB(a.pos), ' ', a.name))),
      h('div', { class: 'small' }, h('span', { class: 'neg' }, 'Gave '), x.me.gave.map(a => h('span', { style: { marginRight: '6px' } }, posB(a.pos), ' ', a.name))))));
}

const sum = a => a.reduce((s, x) => s + (x || 0), 0);
