#!/usr/bin/env node
/**
 * プレコン相場ウォッチ — 毎日の更新（GitHub Actions から実行）
 *
 *  1. MTGJSON から公式の統率者構築済みデッキの一覧を取得し、新しいデッキのリストを data/decks/ に保存
 *  2. 晴れる屋の買取リストを「プレコン本体のセット」単位で取得し、デッキのカードと照合
 *     - robots.txt で禁止されている page / sort / order は使わない
 *     - レアリティ → Foil → 色 の順に条件を絞り、1回の検索結果が60件以内に収まるように分けて取得
 *     - 発売から3年以内の商品は毎日、それより古い商品は週1回（月曜）
 *  3. デッキごとの合計を data/history.csv に記録し、サイト用のデータを _site/ に書き出す
 *
 * 使い方：node scripts/update.js [--skip-hareruya] [--only=DSC,FIC]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const L = require('../lib/logic.js');
const { PRODUCT_JP, FULL_SET } = require('../lib/sets.js');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const SITE = path.join(ROOT, '_site');
const UA = 'precon-market-watch/1.0 (+https://github.com/; daily, robots.txt compliant)';
const HR_GAP_MS = Number(process.env.HARERUYA_GAP_MS) || 2000;   // 晴れる屋へのアクセス間隔
const HR_MAX_REQUESTS = Number(process.env.HARERUYA_MAX_REQUESTS) || 2500; // 1回の実行での上限
const HR_SKIP = new Set(['SLD']); // Secret Lair は全シリーズ1セットで非常に大きいので、セット単位ではなくカード単位で取得
// Secret Lair 統率者デッキはカード単位で検索：Secret Lair のカードは毎日、ザ・リスト（PLST）の再録は週1回
const CARD_SEARCH = { SLD: { id: 223, days: 1 }, PLST: { id: 280, days: 7 } };
const CARD_SEARCH_DECKS = new Set(['SLD']);
const DAILY_YEARS = 3;

const args = process.argv.slice(2);
const SKIP_HR = args.includes('--skip-hareruya') || process.env.SKIP_HARERUYA === '1';
const ONLY = (args.find(a => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);

const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // JST の日付
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function get(url, init) {
  let last = '';
  for (let i = 0; i < 6; i++) {
    let r;
    try {
      r = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: init && init.accept || '*/*', 'Accept-Language': 'ja', ...(init && init.headers) } });
    } catch (e) { last = e.message; await sleep(2000 * 2 ** i); continue; }
    if (r.ok) return r;
    // 晴れる屋の検索は、結果が0件だと 404 を返す（ページ自体は「商品数: 0」）
    if (r.status === 404 && init && init.empty404) return r;
    last = String(r.status);
    if (r.status === 429 || r.status >= 500) {
      // 混雑・アクセス制限：Retry-After があれば従い、なければ 2, 4, 8, 16… 秒待って再試行
      const ra = Number(r.headers.get('retry-after'));
      await sleep(Math.min(ra > 0 ? ra * 1000 : 2000 * 2 ** i, 60000));
      continue;
    }
    throw new Error(`${url} → ${r.status}`);
  }
  throw new Error(`${url} → 再試行しても取得できませんでした（最後の応答：${last}）`);
}

// ---------- 1. デッキ ----------
async function updateDecks() {
  const j = await (await get('https://mtgjson.com/api/v5/DeckList.json')).json();
  const list = j.data.filter(d => d.type === 'Commander Deck')
    .map(d => [d.fileName, d.name, d.code, d.releaseDate])
    .sort((a, b) => b[3].localeCompare(a[3]) || a[2].localeCompare(b[2]) || a[1].localeCompare(b[1]));
  let added = 0;
  for (const [file] of list) {
    const p = path.join(DATA, 'decks', file + '.json');
    if (fs.existsSync(p)) continue;
    const d = L.deckCards(await (await get(`https://mtgjson.com/api/v5/decks/${file}.json`)).json());
    writeJson(p, d);
    added++;
    await sleep(200);
  }
  writeJson(path.join(DATA, 'decklist.json'), list);
  log(`デッキ ${list.length} 件（新規 ${added} 件）`);
  return list;
}

// ---------- 2. 晴れる屋（セット単位の買取リスト） ----------
let hrCount = 0, hrLast = 0;
async function hrPage(query) {
  if (hrCount >= HR_MAX_REQUESTS) throw Object.assign(new Error('今回の実行のアクセス上限に達しました'), { limit: true });
  const url = 'https://www.hareruyamtg.com/ja/purchase/search?' + query;
  if (/[?&](page|sort|order)=/.test(url)) throw new Error('使えない検索条件です');
  const wait = hrLast + HR_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  hrLast = Date.now(); hrCount++;
  const res = await get(url, { accept: 'text/html', empty404: true });
  if (res.status === 404) return { total: 0, items: [] };
  const html = await res.text();
  return L.parseHareruya(L.htmlToText(html));
}
async function fetchHareruyaSet(cardset, langNo) {
  const base = `cardset=${cardset}&language%5B%5D=${langNo}`;
  const seen = new Map();
  const q = async extra => { const p = await hrPage(base + extra); p.items.forEach(it => seen.set(it.title, it)); return p; };
  let complete = true;
  for (const r of [1, 2, 3, 4, 5, 6, 7]) {
    const qr = '&rarity%5B%5D=' + r;
    const p = await q(qr);
    if (p.total <= p.items.length) continue;
    for (const f of [0, 1]) {
      const qf = qr + '&foilFlg%5B%5D=' + f;
      const pf = await q(qf);
      if (pf.total <= pf.items.length) continue;
      const titles = new Set();
      for (const c of [1, 2, 3, 4, 5, 6]) (await q(qf + '&colors%5B%5D=' + c)).items.forEach(it => titles.add(it.title));
      if (titles.size < pf.total) complete = false;
    }
  }
  return { fetched: today, complete, items: [...seen.values()].map(({ lang, foil, special, num, marks, en, code, variant, title, price }) => ({ lang, foil, special, num, marks, en, code, variant, title, price })) };
}
async function updateHareruya(list) {
  const isMonday = new Date(today + 'T12:00:00Z').getUTCDay() === 1;
  const cutoff = String(Number(today.slice(0, 4)) - DAILY_YEARS) + today.slice(4);
  const latest = {};
  for (const [, , code, date] of list) if (!latest[code] || date > latest[code]) latest[code] = date;
  const unknown = Object.keys(latest).filter(c => !FULL_SET[c] && !HR_SKIP.has(c));
  if (unknown.length) log(`※ 晴れる屋のセットIDが未登録の商品があります：${unknown.join(', ')}（lib/sets.js の FULL_SET に追加してください）`);
  const codes = Object.keys(latest).filter(c => FULL_SET[c] && !HR_SKIP.has(c) && (!ONLY.length || ONLY.includes(c)))
    .sort((a, b) => latest[b].localeCompare(latest[a]));
  let done = 0;
  for (const code of codes) {
    for (const id of FULL_SET[code]) {
      for (const langNo of [1, 2]) {
        const p = path.join(DATA, 'hareruya', `${id}-${langNo === 1 ? 'JP' : 'EN'}.json`);
        const prev = readJson(p, null);
        const due = !prev || ONLY.length || latest[code] >= cutoff || isMonday;
        if (!due || (prev && prev.fetched === today)) continue;
        try {
          const before = hrCount;
          const v = await fetchHareruyaSet(id, langNo);
          writeJson(p, v);
          done++;
          log(`晴れる屋 ${code} ${langNo === 1 ? 'JP' : 'EN'}：${v.items.length} 件（${hrCount - before} 回${v.complete ? '' : '・一部取得'}）`);
        } catch (e) {
          if (e.limit) { log(e.message + '。残りは次回に取得します'); return done; }
          log(`晴れる屋 ${code} の取得に失敗：${e.message}`);
        }
      }
    }
  }
  log(`晴れる屋：${done} セット更新、計 ${hrCount} 回アクセス`);
  return done;
}
// Secret Lair 統率者デッキ：カード名＋セットで1枚ずつ検索（言語を指定せず、日本語版・英語版を1回で取得）
async function updateCardSearches(list, decks) {
  const want = {};
  for (const [file, , code] of list) {
    if (!CARD_SEARCH_DECKS.has(code) || (ONLY.length && !ONLY.includes(code)) || !decks[file]) continue;
    for (const c of decks[file].cards) {
      const cs = CARD_SEARCH[c.set];
      if (!cs || c.basic) continue;
      (want[c.set] = want[c.set] || new Set()).add(L.front(c.name));
    }
  }
  let done = 0;
  for (const [set, names] of Object.entries(want)) {
    const { id, days } = CARD_SEARCH[set];
    const p = path.join(DATA, 'hareruya', `cards-${id}.json`);
    const cache = readJson(p, {});
    const old = d => !d || (Date.parse(today) - Date.parse(d)) / 864e5 >= days;
    // まだ一度も取っていないカードは全部、古くなったカードは1日あたり「全体÷日数」枚までに分散して取り直す
    const missing = [...names].filter(n => !cache[n]);
    const stale = [...names].filter(n => cache[n] && old(cache[n].fetched))
      .sort((a, b) => cache[a].fetched.localeCompare(cache[b].fetched))
      .slice(0, Math.ceil(names.size / days));
    const todo = missing.concat(stale);
    for (const name of todo) {
      try {
        const r = await hrPage(`product=${encodeURIComponent(name)}&cardset=${id}`);
        cache[name] = { fetched: today, items: r.items.map(({ lang, foil, special, num, marks, en, code, variant, title, price }) => ({ lang, foil, special, num, marks, en, code, variant, title, price })) };
        done++;
      } catch (e) {
        if (e.limit) { log(e.message + '。残りは次回に取得します'); break; }
        log(`晴れる屋 ${name}（${set}）の取得に失敗：${e.message}`);
      }
    }
    writeJson(p, cache);
    log(`晴れる屋 ${set}（カード単位）：${todo.length} 枚中 ${done} 枚を更新`);
    done = 0;
  }
}
function cardSearchEntries(card) {
  const cs = CARD_SEARCH[card.set];
  if (!cs) return null;
  const cache = cardSearchCache[cs.id] || (cardSearchCache[cs.id] = readJson(path.join(DATA, 'hareruya', `cards-${cs.id}.json`), {}));
  return cache[L.front(card.name)] || null;
}
const cardSearchCache = {};

function hareruyaEntries(code, lang) {
  const out = [];
  let fetched = '', complete = true;
  for (const id of FULL_SET[code] || []) {
    const v = readJson(path.join(DATA, 'hareruya', `${id}-${lang}.json`), null);
    if (!v) return null;
    out.push(...v.items.filter(i => i.lang === lang));
    if (!fetched || v.fetched < fetched) fetched = v.fetched;
    if (!v.complete) complete = false;
  }
  return { items: out, fetched, complete, n: out.length };
}

// ---------- 3. 集計とサイト用データ ----------
function readHistory() {
  const p = path.join(DATA, 'history.csv');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').slice(1).filter(Boolean).map(l => {
    const [day, file, mkt, buyJP, buyEN] = l.split(',');
    return { day, file, mkt: mkt === '' ? null : +mkt, buyJP: buyJP === '' ? null : +buyJP, buyEN: buyEN === '' ? null : +buyEN };
  });
}
function writeHistory(rows) {
  const lines = ['date,deck,market_yen,buy_jp,buy_en'].concat(rows.map(r => [r.day, r.file, r.mkt ?? '', r.buyJP ?? '', r.buyEN ?? ''].join(',')));
  fs.writeFileSync(path.join(DATA, 'history.csv'), lines.join('\n') + '\n');
}

function build(list, decks) {
  fs.rmSync(SITE, { recursive: true, force: true });
  fs.mkdirSync(path.join(SITE, 'data', 'decks'), { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, 'site'))) fs.copyFileSync(path.join(ROOT, 'site', f), path.join(SITE, f));
  // 低額ストックの一覧（画面側で読み込んで表示に使う）
  for (const f of ['stock.txt', 'hotbuy.csv']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(SITE, f));

  let history = readHistory().filter(r => r.day !== today);
  const summary = [];
  for (const [file, name, code, date] of list) {
    const deck = decks[file]; if (!deck) continue;
    const bySearch = CARD_SEARCH_DECKS.has(code);
    const hr = bySearch ? { JP: null, EN: null } : { JP: hareruyaEntries(code, 'JP'), EN: hareruyaEntries(code, 'EN') };
    const buy = { JP: 0, EN: 0 }, buyHit = { JP: 0, EN: 0 };
    let searched = 0, oldest = '';
    const cards = deck.cards.map(c => {
      const row = { q: c.qty, n: c.name, j: c.jp, s: c.set, no: c.number, f: c.foil ? 1 : 0, r: c.role === 'commander' ? 1 : 0, b: c.basic ? 1 : 0, i: c.sf || '' };
      // Secret Lair 統率者デッキはカード単位の検索結果、それ以外はセットの買取リストで照合
      const cs = bySearch && !c.basic ? cardSearchEntries(c) : null;
      const own = !c.basic && (bySearch ? !!CARD_SEARCH[c.set] : c.set === code);
      if (cs) { searched++; if (!oldest || cs.fetched < oldest) oldest = cs.fetched; }
      for (const lang of ['JP', 'EN']) {
        const entries = bySearch ? (cs && cs.items) : (hr[lang] && hr[lang].items);
        if (!own || !entries) { row[lang] = null; continue; }
        const hit = L.pickPrice(c, entries, lang);
        row[lang] = hit ? [hit.price, hit.note || ''] : 0; // 0 = 掲載なし
        if (hit) { buy[lang] += hit.price * c.qty; buyHit[lang] += c.qty; }
      }
      if (!own && !c.basic) row.o = 1; // 他セットのカード（晴れる屋は自動取得の対象外）
      return row;
    });
    if (bySearch && searched) for (const lang of ['JP', 'EN']) hr[lang] = { fetched: oldest, complete: true, n: buyHit[lang] ? 1 : 0, bySearch: true };
    const rec = { day: today, file, mkt: null, buyJP: hr.JP ? buy.JP : null, buyEN: hr.EN ? buy.EN : null };
    history.push(rec);
    writeJson(path.join(SITE, 'data', 'decks', file + '.json'), {
      file, name, code, date, product: PRODUCT_JP[code] || code, cards,
      hareruya: { JP: hr.JP && { fetched: hr.JP.fetched, complete: hr.JP.complete, n: hr.JP.n, bySearch: !!hr.JP.bySearch }, EN: hr.EN && { fetched: hr.EN.fetched, complete: hr.EN.complete, n: hr.EN.n, bySearch: !!hr.EN.bySearch } },
      history: history.filter(h => h.file === file).map(h => [h.day, h.mkt, h.buyJP, h.buyEN]),
    });
    // 一覧からカード名で探せるよう、買取掲載のあるカードの名前と価格を持たせる
    const pc = cards.filter(r => (r.JP && r.JP[0]) || (r.EN && r.EN[0])).map(r => [r.j || '', r.n, (r.JP && r.JP[0]) || 0, (r.EN && r.EN[0]) || 0]);
    summary.push({ file, name, code, date, product: PRODUCT_JP[code] || code, pc, buyJP: rec.buyJP, buyEN: rec.buyEN, hitJP: buyHit.JP, hitEN: buyHit.EN, noneJP: !!(hr.JP && hr.JP.n === 0 && !hr.JP.bySearch), noneEN: !!(hr.EN && hr.EN.n === 0 && !hr.EN.bySearch) });
  }
  history.sort((a, b) => a.day.localeCompare(b.day) || a.file.localeCompare(b.file));
  writeHistory(history);

  // 前日・7日前との差
  const byDeck = {};
  for (const h of history) (byDeck[h.file] = byDeck[h.file] || []).push(h);
  const before = (file, days, key) => {
    const day = new Date(Date.parse(today + 'T00:00:00Z') - days * 864e5).toISOString().slice(0, 10);
    const rows = (byDeck[file] || []).filter(h => h.day <= day && h[key] != null);
    return rows.length ? rows[rows.length - 1][key] : null;
  };
  for (const s of summary) {
    for (const key of ['buyJP', 'buyEN']) {
      const d1 = before(s.file, 1, key), d7 = before(s.file, 7, key);
      s[key + '_d1'] = s[key] != null && d1 != null ? s[key] - d1 : null;
      s[key + '_d7'] = s[key] != null && d7 != null ? s[key] - d7 : null;
    }
  }
  writeJson(path.join(SITE, 'data', 'index.json'), { updated: today, decks: summary });
  log(`サイト用データ：${summary.length} デッキ`);
}

(async () => {
  const list = await updateDecks();
  const decks = {};
  for (const [file] of list) { const d = readJson(path.join(DATA, 'decks', file + '.json'), null); if (d) decks[file] = d; }
  if (!SKIP_HR) { await updateHareruya(list); await updateCardSearches(list, decks); }
  build(list, decks);
})().catch(e => { console.error(e); process.exit(1); });
