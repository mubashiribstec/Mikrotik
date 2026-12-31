/*
 * Search in the built-in help. Works without internet, on the server (for the AI) and in the
 * browser (build.js puts this file into the page).
 *
 *   createSearch(items, fields)  fields: item → [[weight, text], …], the title first
 *   search(words, limit)         → [{ item, score }], the best first
 */
'use strict';

// Words that say nothing about the subject, also in Roman Urdu.
const EMPTY = new Set(('a an and are as at be by can cannot could did do does for from had has have how i if in into is it its me my not no of on or our please so some that use want need the their them then there this to want was we what when where which who why will with would you your am get got make'
  + ' hai hain ka ki ke ko se mein main nahi nahin raha rahi kya kaise karna karo kar mera meri mere aur par he ho le lena lo dena chahiye').split(' '));
const SAME = { wlan: 'wifi', wireless: 'wifi', pc: 'computer', laptop: 'computer', mobile: 'phone', cellphone: 'phone', smartphone: 'phone', net: 'internet', web: 'website', site: 'website', page: 'website', isp: 'provider', pass: 'password', passwort: 'password', passkey: 'password', reboot: 'restart', kids: 'child', children: 'child', son: 'child', daughter: 'child', bacha: 'child', bachay: 'child', firmware: 'update', upgrade: 'update', unblock: 'block', disconnect: 'pause', slow: 'slow', lag: 'slow' };

function wordsOf(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f\u064b-\u0652]/g, '')
    .replace(/wi[- ]fi/g, 'wifi').replace(/e-mail/g, 'email').replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}./]+/u).map(w => w.replace(/^[./]+|[./]+$/g, '')).filter(Boolean);
}
// "cameras", "camera's", "blocking" and "blocked" are the word people look for: camera, block.
function stem(w) {
  if (!/^[a-z]{4,}$/.test(w)) return SAME[w] || w;
  const s = SAME[w] || w.replace(/ies$/, 'y').replace(/(ss|us|is)$/, '$1_').replace(/s$/, '').replace(/_$/, '').replace(/(?<=[a-z]{3})(ing|ed)$/, '');
  return SAME[s] || s;
}
// How many letters are wrong, missing, too many or swapped, up to `most`.
function mistakes(a, b, most) {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let before = [], last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
      best = Math.min(best, row[j]);
    }
    if (best > most) return most + 1;
    before = last; last = row;
  }
  return last[b.length];
}
// The longer the word, the more may be wrong. The first letter is mostly right.
function nearly(a, b) {
  const short = Math.min(a.length, b.length), same = a[0] === b[0]; if (short < 4 || (short === 4 && !same) || /\d/.test(a) || /\d/.test(b)) return false;
  const most = short >= 7 && same ? 2 : 1; return mistakes(a, b, most) <= most;
}

function createSearch(items, fields) {
  const docs = items.map(item => {
    const words = new Map(), add = (w, weight) => words.set(w, Math.max(words.get(w) || 0, weight));
    // "portforward" and "wifipassword" are found, too
    for (const [weight, text] of fields(item)) {
      const said = wordsOf(text).filter(w => !EMPTY.has(w)); for (const w of said) add(stem(w), weight);
      if (weight >= 5 && said.length < 25) for (let i = 1; i < said.length; i++) add(stem(said[i - 1] + said[i]), weight);
    }
    const head = new Set(wordsOf(fields(item)[0][1]).filter(w => !EMPTY.has(w)).map(stem));
    return { item, words, head };
  });
  const seen = new Map(); // in how many items a word is: a rare word says more
  for (const d of docs) for (const w of d.words.keys()) seen.set(w, (seen.get(w) || 0) + 1);
  const vocabulary = [...seen.keys()];

  return function search(query, limit = 8) {
    const all = wordsOf(query), useful = all.filter(w => !EMPTY.has(w));
    const asked = [...new Set((useful.length ? useful : all).map(stem))]; if (!asked.length) return [];
    const last = stem(all[all.length - 1]); // may be typed only halfway
    const terms = asked.map(w => {
      const like = new Map([[w, 1]]);
      for (const v of vocabulary) {
        if (v === w) continue;
        if ((w === last ? w.length >= 2 : w.length >= 4) && v.startsWith(w)) like.set(v, w === last ? 0.7 : 0.5);
        else if (nearly(w, v)) like.set(v, 0.6);
        else if (w === last && w.length >= 5 && v.length > w.length + 1 && nearly(w, v.slice(0, w.length))) like.set(v, 0.4); // half typed, and with a mistake
      }
      return like;
    });
    const out = [];
    for (const d of docs) {
      let score = 0, hits = 0, inTitle = 0;
      for (const like of terms) {
        let best = 0; if ([...like.keys()].some(v => d.head.has(v))) inTitle++;
        for (const [v, part] of like) { const x = d.words.get(v); if (x) best = Math.max(best, x * part * Math.log(1 + docs.length / seen.get(v))); }
        if (best) hits++; score += best;
      }
      if (hits && hits * 2 >= terms.length) out.push({ item: d.item, score: score * (hits / terms.length) * (1 + 0.6 * inTitle / Math.max(1, d.head.size)) }); // a short title that is about nothing else
    }
    out.sort((a, b) => b.score - a.score); // what fits much worse than the first is only noise
    return out.filter(r => r.score > out[0].score * 0.12).slice(0, limit);
  };
}

module.exports = { createSearch, wordsOf, nearly };
