'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../lib/logic.js');

const html = `<html><body><script>var x="¥ 999";</script><div>商品数: <span>3</span> 点</div><ul>
<li class="itemList"><a class="itemName">
  【JP】(155)《再活性/Reanimate》[DSC] 黒R
</a><div class="itemDetail"><p class="itemDetail__stock">【買取価格】</p><p class="itemDetail__price">¥ 1,000</p></div></li>
<li class="itemList"><a class="itemName">【JP】【リップル・Foil】(003)《霊気の俊英、サティア/Satya, Aetherflux Genius》[M3C] 金R</a><p class="itemDetail__price">¥ 1,500</p></li>
<li class="itemList"><a class="itemName">【JP】(003)《霊気の俊英、サティア/Satya, Aetherflux Genius》[M3C] 金R</a><p class="itemDetail__price">¥ 300</p></li>
<li class="itemList"><a class="itemName">【EN】【Foil】《太陽の指輪/Sol Ring》(MagicFest)[流星マーク] 茶</a><p class="itemDetail__price">¥ 5,000</p></li>
</ul></body></html>`;

test('晴れる屋の買取ページ（HTML）を読み取れる', () => {
  const p = L.parseHareruya(L.htmlToText(html));
  assert.strictEqual(p.total, 3);
  assert.deepStrictEqual(p.items.map(i => [i.en, i.price]), [['Reanimate', 1000], ['Satya, Aetherflux Genius', 1500], ['Satya, Aetherflux Genius', 300]]);
});

test('番号で照合し、M3C の Foil はリップル・Foil の価格を使う', () => {
  const items = L.parseHareruya(L.htmlToText(html)).items;
  assert.strictEqual(L.pickPrice({ name: 'Reanimate', number: '155', set: 'DSC', foil: false }, items, 'JP').price, 1000);
  assert.strictEqual(L.pickPrice({ name: 'Satya, Aetherflux Genius', number: '3', set: 'M3C', foil: true }, items, 'JP').price, 1500);
  assert.strictEqual(L.pickPrice({ name: 'Satya, Aetherflux Genius', number: '3', set: 'M3C', foil: false }, items, 'JP').price, 300);
});

test('MTGJSON のデッキをまとめる', () => {
  const d = L.deckCards({ data: { code: 'M3C', commander: [{ name: 'A', number: '1', setCode: 'M3C', count: 1, isFoil: true, identifiers: { scryfallId: 'a' } }],
    mainBoard: [{ name: 'Forest', number: '9', setCode: 'MH3', count: 5, supertypes: ['Basic'] }, { name: 'Forest', number: '9', setCode: 'MH3', count: 3, supertypes: ['Basic'] }] } });
  assert.deepStrictEqual(d.cards.map(c => [c.qty, c.foil, c.foilKind, c.basic]), [[1, true, 'リップル', false], [8, false, '', true]]);
});

test('Secret Lair のコラボ名つきカードとザ・リスト再録を照合できる', () => {
  const items = L.parseHareruya(`【EN】【Foil】(2429)■ボーダーレス■《Miku, Song of the People》//《セレズニアの声、トロスターニ/Trostani, Selesnya's Voice》[SLD] 金
¥ 300
【EN】【Foil】(2443)■ボーダーレス■《Miku, Song of the People》//《セレズニアの声、トロスターニ/Trostani, Selesnya's Voice》[SLD] 金 ※提示用カード
¥ 30
【EN】(BBD-087)《天使の合唱/Angelic Chorus》[PWシンボル付き再版] 白R
¥ 100`).items;
  assert.strictEqual(items[0].en, "Trostani, Selesnya's Voice");
  assert.strictEqual(L.pickPrice({ name: "Trostani, Selesnya's Voice", number: '2429', set: 'SLD', foil: true }, items, 'EN').price, 300);
  assert.strictEqual(L.pickPrice({ name: 'Angelic Chorus', number: 'BBD-87', set: 'PLST', foil: false }, items, 'EN').price, 100);
  assert.strictEqual(L.nn('094'), '94');
});

test('コレクターズ版のサージ・Foilは、サージ・Foilの掲載がなければ掲載なし', () => {
  const items = L.parseHareruya(`【EN】【サージ・Foil】(434)《渦まく知識/Brainstorm》[TRC] 青C
¥ 30
【JP】(434)《渦まく知識/Brainstorm》[TRC] 青C
¥ 20`).items;
  const card = { name: 'Brainstorm', number: '434', set: 'TRC', foil: true, foilKind: 'サージ' };
  assert.strictEqual(L.pickPrice(card, items, 'EN').price, 30);
  assert.strictEqual(L.pickPrice(card, items, 'JP'), null);
});
