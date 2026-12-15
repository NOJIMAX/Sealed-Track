#!/usr/bin/env node
/**
 * プレコン相場ウォッチ — 毎日の更新（GitHub Actions から実行）
 *
 *  1. MTGJSON から公式の統率者構築済みデッキの一覧を取得し、新しいデッキのリストを data/decks/ に保存
 *  2. Scryfall から全カードの海外相場（TCGplayer / Cardmarket）を取得
 *  3. 晴れる屋の買取リストを「プレコン本体のセット」単位で取得し、デッキのカードと照合
 *     - robots.txt で禁止されている page / sort / order は使わない
 *     - レアリティ → Foil → 色 の順に条件を絞り、1回の検索結果が60件以内に収まるように分けて取得
 *     - 発売から3年以内の商品は毎日、それより古い商品は週1回（月曜）
 *  4. デッキごとの合計を data/history.csv に記録し、サイト用のデータを _site/ に書き出す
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
const HR_MAX_REQUESTS = Number(process.env.HARERUYA_MAX_REQUESTS) || 1500; // 1回の実行での上限
const HR_SKIP = new Set(['SLD']); // Secret Lair は全シリーズ1セットで非常に大きいので対象外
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

// ---------- 2. 海外相場 ----------
async function fxRates() {
  try {
    const j = await (await get('https://api.frankfurter.app/latest?from=USD&to=JPY,EUR')).json();
    const v = { usd: j.rates.JPY, eur: Math.round(j.rates.JPY / j.rates.EUR * 100) / 100, date: j.date };
    writeJson(path.join(DATA, 'fx.json'), v);
    return v;
  } catch (e) {
    log('為替の取得に失敗、前回の値を使います：' + e.message);
    return readJson(path.join(DATA, 'fx.json'), { usd: 150, eur: 162, date: '' });
  }
}
async function marketPrices(decks) {
  const ids = [...new Set(decks.flatMap(d => d.cards.filter(c => !c.basic && c.sf).map(c => c.sf)))];
  // 前回の相場を残しておき、取得できなかった分はそれを使う
  const file = path.join(DATA, 'market.json');
  const prev = readJson(file, {});
  const prices = {};
  let failed = 0;
  for (let i = 0; i < ids.length; i += 75) {
    try {
      const r = await get('https://api.scryfall.com/cards/collection', {
        method: 'POST', accept: 'application/json', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers: ids.slice(i, i + 75).map(id => ({ id })) }),
      });
      for (const c of (await r.json()).data || []) {
        const p = c.prices || {};
        prices[c.id] = { usd: p.usd, usd_foil: p.usd_foil, usd_etched: p.usd_etched, eur: p.eur, eur_foil: p.eur_foil };
      }
    } catch (e) {
      failed++;
      log('海外相場の取得に失敗（前回の値を使います）：' + e.message);
    }
    await sleep(600); // Scryfall の検索系 API は毎秒2回までなので間隔をあける
  }
  for (const id of ids) if (!prices[id] && prev[id]) prices[id] = prev[id];
  writeJson(file, prices);
  log(`海外相場 ${Object.keys(prices).length} / ${ids.length} 枚${failed ? `（${failed} 回失敗・前回の値で補完）` : ''}`);
  return prices;
}
function marketYen(p, foil, fx) {
  if (!p) return null;
  const usd = foil ? (p.usd_foil || p.usd_etched || p.usd) : (p.usd || p.usd_foil);
  if (usd) return Math.round(usd * fx.usd);
  const eur = foil ? (p.eur_foil || p.eur) : (p.eur || p.eur_foil);
  return eur ? Math.round(eur * fx.eur) : null;
}

// ---------- 3. 晴れる屋（セット単位の買取リスト） ----------
let hrCount = 0, hrLast = 0;
async function hrPage(query) {
  if (hrCount >= HR_MAX_REQUESTS) throw Object.assign(new Error('今回の実行のアクセス上限に達しました'), { limit: true });
  const url = 'https://www.hareruyamtg.com/ja/purchase/search?' + query;
  if (/[?&](page|sort|order)=/.test(url)) throw new Error('使えない検索条件です');
  const wait = hrLast + HR_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  hrLast = Date.now(); hrCount++;
  const html = await (await get(url, { accept: 'text/html' })).text();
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
function hareruyaEntries(code, lang) {
  const out = [];
  let fetched = '', complete = true;
  for (const id of FULL_SET[code] || []) {
    const v = readJson(path.join(DATA, 'hareruya', `${id}-${lang}.json`), null);
    if (!v) return null;
    out.push(...v.items);
    if (!fetched || v.fetched < fetched) fetched = v.fetched;
    if (!v.complete) complete = false;
  }
  return { items: out, fetched, complete };
}

// ---------- 4. 集計とサイト用データ ----------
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

function build(list, decks, prices, fx) {
  fs.rmSync(SITE, { recursive: true, force: true });
  fs.mkdirSync(path.join(SITE, 'data', 'decks'), { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, 'site'))) fs.copyFileSync(path.join(ROOT, 'site', f), path.join(SITE, f));

  let history = readHistory().filter(r => r.day !== today);
  const summary = [];
  for (const [file, name, code, date] of list) {
    const deck = decks[file]; if (!deck) continue;
    const hr = { JP: hareruyaEntries(code, 'JP'), EN: hareruyaEntries(code, 'EN') };
    let mkt = 0, buy = { JP: 0, EN: 0 }, buyHit = { JP: 0, EN: 0 };
    const cards = deck.cards.map(c => {
      const yen = c.basic ? null : marketYen(prices[c.sf], c.foil, fx);
      const row = { q: c.qty, n: c.name, j: c.jp, s: c.set, no: c.number, f: c.foil ? 1 : 0, r: c.role === 'commander' ? 1 : 0, b: c.basic ? 1 : 0, m: yen };
      if (yen) mkt += yen * c.qty;
      const own = c.set === code && !c.basic;
      for (const lang of ['JP', 'EN']) {
        if (!own || !hr[lang]) { row[lang] = null; continue; }
        const hit = L.pickPrice(c, hr[lang].items, lang);
        row[lang] = hit ? [hit.price, hit.note || ''] : 0; // 0 = 掲載なし
        if (hit) { buy[lang] += hit.price * c.qty; buyHit[lang] += c.qty; }
      }
      if (!own && !c.basic) row.o = 1; // 他セットのカード（晴れる屋は自動取得の対象外）
      return row;
    });
    const rec = { day: today, file, mkt: Math.round(mkt), buyJP: hr.JP ? buy.JP : null, buyEN: hr.EN ? buy.EN : null };
    history.push(rec);
    writeJson(path.join(SITE, 'data', 'decks', file + '.json'), {
      file, name, code, date, product: PRODUCT_JP[code] || code, cards,
      hareruya: { JP: hr.JP && { fetched: hr.JP.fetched, complete: hr.JP.complete }, EN: hr.EN && { fetched: hr.EN.fetched, complete: hr.EN.complete } },
      history: history.filter(h => h.file === file).map(h => [h.day, h.mkt, h.buyJP, h.buyEN]),
    });
    summary.push({ file, name, code, date, product: PRODUCT_JP[code] || code, mkt: rec.mkt, buyJP: rec.buyJP, buyEN: rec.buyEN, hitJP: buyHit.JP, hitEN: buyHit.EN });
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
    for (const key of ['mkt', 'buyJP', 'buyEN']) {
      const d1 = before(s.file, 1, key), d7 = before(s.file, 7, key);
      s[key + '_d1'] = s[key] != null && d1 != null ? s[key] - d1 : null;
      s[key + '_d7'] = s[key] != null && d7 != null ? s[key] - d7 : null;
    }
  }
  writeJson(path.join(SITE, 'data', 'index.json'), { updated: today, fx, decks: summary });
  log(`サイト用データ：${summary.length} デッキ`);
}

(async () => {
  const list = await updateDecks();
  const decks = {};
  for (const [file] of list) { const d = readJson(path.join(DATA, 'decks', file + '.json'), null); if (d) decks[file] = d; }
  const fx = await fxRates();
  const prices = await marketPrices(Object.values(decks));
  if (!SKIP_HR) await updateHareruya(list);
  build(list, decks, prices, fx);
})().catch(e => { console.error(e); process.exit(1); });
