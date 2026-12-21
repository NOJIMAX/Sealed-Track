// 晴れる屋ページの読み取りとカード照合（プレコン買取チェッカーと同じロジック）
'use strict';

// MTGJSON のセットコード → 晴れる屋の表記
// PLST（ザ・リスト）は晴れる屋では「PWシンボル付き再版」、番号は「BBD-087」の形
const ALIAS = { CMA: 'CMA17', PLST: 'PWシンボル付き再版' };
const hcode = c => ALIAS[c] || c;
// 番号の比較用：小文字にして、数字の前の 0 を外す（"094"→"94"、"BBD-087"→"bbd-87"）
const nn = n => String(n == null ? '' : n).trim().toLowerCase().replace(/(^|[^0-9])0+(?=\d)/g, '$1');
const nk = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
// 両面・分割カードは表面の名前で扱う（MTGJSON は " // "、晴れる屋は "+" 区切り）
const front = n => String(n || '').split(' // ')[0].split('+')[0];

/** 晴れる屋の買取検索結果のテキストを読み取る */
function parseHareruya(text) {
  const lines = String(text).split('\n').map(s => s.trim());
  const tm = String(text).match(/商品数:\s*([\d,]+)/);
  const total = tm ? +tm[1].replace(/,/g, '') : 0;
  const items = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^【(JP|EN|[A-Z]{2,3})】((?:【[^】]*】)*)(?:\(([^)]*)\))?(.*?)《(.*)》\[([^\]]+)\]/);
    if (m) {
      // コラボカードは《コラボ名》//《日本語名/英語名》の形なので、最後の《》を使う
      const names = m[5].includes('》//《') ? m[5].slice(m[5].lastIndexOf('《') + 1) : m[5];
      const slash = names.indexOf('/');
      const tags = m[2] || '';
      cur = {
        lang: m[1],
        foil: /Foil/i.test(tags),
        special: tags.replace(/【Foil】/g, ''),
        num: m[3] || '',
        marks: (m[4] || '').trim(),
        jp: slash >= 0 ? names.slice(0, slash) : names,
        en: slash >= 0 ? names.slice(slash + 1) : names,
        code: m[6].split('-')[0],
        variant: m[6].includes('-') ? m[6].split('-').slice(1).join('-') : '',
        title: line,
        price: null,
      };
      items.push(cur);
      continue;
    }
    if (/^【[A-Z]{2,3}】/.test(line)) { cur = null; continue; }
    if (!cur) continue;
    if (cur.price == null) {
      const p = line.match(/^¥\s*([\d,]+)/);
      if (p) cur.price = +p[1].replace(/,/g, '');
    }
  }
  return { total, items: items.filter(i => i.price != null) };
}

// 特殊Foil：MTGJSON の promoTypes → 晴れる屋の表記
const FOIL_KINDS = { ripplefoil: 'リップル', surgefoil: 'サージ', galaxyfoil: 'ギャラクシー', textured: 'テクスチャー', halofoil: 'ハロー', confettifoil: 'コンフェッティ', raisedfoil: 'レイズド' };
// モダンホライゾン3 統率者（M3C）の Foil はリップル・Foil
const SET_FOIL_KIND = { M3C: 'リップル' };
const foilKindOf = (promoTypes, set) => {
  for (const p of promoTypes || []) if (FOIL_KINDS[p]) return FOIL_KINDS[p];
  return SET_FOIL_KIND[set] || '';
};

/** デッキのカード1枚に対応する晴れる屋の商品を選ぶ */
function pickPrice(card, entries, lang) {
  const code = hcode(card.set), num = nn(card.number), nm = nk(front(card.name));
  const same = entries.filter(e => e.code === code && e.lang === lang);
  const plain = e => !e.special;
  let note = '';
  let pool = same.filter(e => e.num && nn(e.num) === num);
  const byNum = pool.length > 0;
  if (!byNum) {
    if (same.some(e => e.num && nk(front(e.en)) === nm)) return null;
    pool = same.filter(e => nk(front(e.en)) === nm);
  }
  if (!pool.length) return null;
  let c = [];
  const kind = card.foil ? (card.foilKind || SET_FOIL_KIND[code] || '') : '';
  if (kind) c = pool.filter(e => e.foil && e.special.includes(kind));
  // コレクターズ版など、カード自体が特殊Foil（サージ・リップル等）のときは、その掲載がなければ「掲載なし」
  // （通常Foil・通常版の価格で代用すると、別の商品の価格になってしまう）
  if (!c.length && card.foilKind) return null;
  if (!c.length) c = pool.filter(e => e.foil === card.foil && plain(e));
  if (!c.length && card.foil) {
    c = pool.filter(e => !e.foil && plain(e));
    if (c.length) note = 'Foilの掲載なし・通常版の価格';
  }
  if (!c.length) c = pool.filter(e => e.foil === card.foil);
  if (!c.length) return null;
  if (!byNum) c.sort((a, b) => (!!a.marks - !!b.marks) || (!!a.variant - !!b.variant) || a.price - b.price);
  return { price: c[0].price, title: c[0].title, note };
}

/** MTGJSON のデッキ JSON → カード一覧（同じ版はまとめる） */
function deckCards(json) {
  const d = json.data || json;
  const map = new Map();
  const add = (c, role) => {
    const jp = (c.foreignData || []).find(f => f.language === 'Japanese');
    const foil = !!(c.isFoil || c.isEtched);
    const k = c.setCode + '|' + c.number + '|' + (foil ? 'f' : '');
    const prev = map.get(k);
    if (prev) { prev.qty += c.count || 1; if (role === 'commander') prev.role = role; return; }
    let jpName = jp ? (jp.faceName || jp.name) : '';
    if (jpName.includes(' // ')) jpName = jpName.split(' // ')[0];
    map.set(k, {
      qty: c.count || 1, name: c.name, jp: jpName,
      set: c.setCode, number: String(c.number), foil, role,
      basic: (c.supertypes || []).includes('Basic'),
      foilKind: foil ? foilKindOf(c.promoTypes, c.setCode) : '',
      sf: (c.identifiers && c.identifiers.scryfallId) || '',
    });
  };
  (d.commander || []).forEach(c => add(c, 'commander'));
  (d.mainBoard || []).forEach(c => add(c, 'main'));
  (d.sideBoard || []).forEach(c => add(c, 'side'));
  return { name: d.name, code: d.code, cards: [...map.values()] };
}

/** 晴れる屋の HTML → テキスト（サーバー側で読むとき用） */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', yen: '¥' };
function htmlToText(h) {
  return String(h)
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|a|h\d|tr|td|dt|dd|option)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENT[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\r]+/g, ' ');
}

module.exports = { parseHareruya, pickPrice, deckCards, foilKindOf, htmlToText, nn, nk, hcode, front };
