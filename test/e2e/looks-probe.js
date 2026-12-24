// Runs inside the page: what is hard to read, cut off, too small to tap, without a name, or only for a mouse.
// Text needs 4.5:1 contrast (3:1 when large), like WCAG AA. Used by looks.e2e.js on every screen.
/* global innerWidth, NodeFilter, CSS */
module.exports = function probe() {
  const out = new Set();
  const colour = (c) => {
    let m = /rgba?\(([^)]+)\)/.exec(c); if (m) { const p = m[1].split(/[ ,/]+/).map(Number); return [p[0], p[1], p[2], p[3] === undefined ? 1 : p[3]]; }
    m = /color\(srgb ([^)]+)\)/.exec(c); if (m) { const p = m[1].split(/[ /]+/).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] === undefined ? 1 : p[3]]; }
    return [0, 0, 0, 0];
  };
  const over = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const light = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const parents = function* (el) { for (let e = el; e; e = e.parentElement) yield e; };
  const page = colour(getComputedStyle(document.body).backgroundColor);
  const behind = (el) => {
    const layers = [];
    for (const e of parents(el)) {
      const s = getComputedStyle(e), c = colour(s.backgroundColor);
      if (e !== document.body && /gradient/.test(s.backgroundImage)) { // the first and the last colour of it
        const g = [...s.backgroundImage.matchAll(/rgba?\([^)]+\)/g)].map(m => colour(m[0]));
        if (g.length) { layers.push(g[0]); if (g.at(-1)[3] === 1) { layers.push(g.at(-1)); break; } }
      }
      if (c[3] > 0) layers.push(c); if (c[3] === 1) break;
    }
    return layers.reverse().reduce((b, c) => over(c, b), page);
  };
  const seen = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.opacity !== '0' && r.bottom > 0; };
  const short = (t) => String(t || '').trim().slice(0, 45).replace(/\s+/g, ' ');

  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const el = texts.currentNode.parentElement, t = texts.currentNode.nodeValue.trim();
    if (!t || !el || ['SCRIPT', 'STYLE', 'OPTION', 'NOSCRIPT'].includes(el.tagName) || !seen(el)) continue;
    const s = getComputedStyle(el), px = parseFloat(s.fontSize), back = behind(el), c = colour(s.color); let opacity = 1; for (const e of parents(el)) opacity *= Number(getComputedStyle(e).opacity);
    const front = over([c[0], c[1], c[2], c[3] * opacity], back), a = light(front), b = light(back), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const off = el.closest('[disabled],[aria-disabled=true]') || [...parents(el)].some(e => e.dataset.off);
    if (!off && ratio < (px >= 24 || (px >= 18.6 && Number(s.fontWeight) >= 700) ? 3 : 4.5)) out.add(`contrast ${ratio.toFixed(1)} ${s.color} on ${back.slice(0, 3).map(Math.round)} ${px}px "${short(t)}"`);
    if (px < 10.4) out.add(`small ${px}px "${short(t)}"`);
    const range = document.createRange(); range.selectNodeContents(texts.currentNode); const right = range.getBoundingClientRect().right;
    for (const e of parents(el)) {
      if (e === document.body) break; const cs = getComputedStyle(e);
      if (/hidden|clip/.test(cs.overflowX) && cs.textOverflow !== 'ellipsis') { const box = e.getBoundingClientRect(); if (box.width && right > box.right + 2) out.add(`cut off by ${Math.round(right - box.right)}px "${short(t)}"`); break; }
      if (/auto|scroll/.test(cs.overflowX)) break;
    }
  }
  const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || (el.tagName !== 'SELECT' && el.innerText) || (el.id && (document.querySelector(`label[for="${CSS.escape(el.id)}"]`) || {}).innerText) || ((el.closest('label') || {}).childNodes || [])[0]?.textContent || (el.closest('label') && el.tagName !== 'SELECT' && el.closest('label').innerText) || (el.getAttribute('aria-labelledby') ? 'x' : '') || '').trim();
  for (const el of document.querySelectorAll('button,a,input:not([type=hidden]),select,textarea,[role=button],[role=switch],[role=checkbox],[role=radio]')) {
    if (!seen(el)) continue; const r = el.getBoundingClientRect();
    if (!name(el)) out.add(`no name <${el.tagName.toLowerCase()}> ${el.placeholder || ''} in "${short((el.parentElement || {}).innerText)}"`);
    if (innerWidth < 900 && (r.height < 24 || r.width < 24) && el.tagName !== 'A' && !el.closest('label') && !['checkbox', 'radio', 'range'].includes(el.type)) out.add(`small target ${Math.round(r.width)}x${Math.round(r.height)} "${short(name(el))}"`);
  }
  for (const el of document.querySelectorAll('div,span,td')) {
    if (seen(el) && getComputedStyle(el).cursor === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer') && !el.closest('button,a,label,[role=button],[role=switch],[role=checkbox],[role=radio],[role=tab],[role=option],[tabindex]')) out.add(`mouse only "${short(el.innerText)}"`);
  }
  if (document.documentElement.scrollWidth > innerWidth + 1) out.add(`the page scrolls sideways by ${document.documentElement.scrollWidth - innerWidth}px`);
  for (const el of (document.querySelector('main') || document.body).querySelectorAll('*')) {
    const r = el.getBoundingClientRect(); if (!r.width || r.right <= innerWidth + 2) continue;
    if (![...parents(el.parentElement)].some(e => e.tagName !== 'MAIN' && e !== document.body && e !== document.documentElement && /auto|scroll|hidden/.test(getComputedStyle(e).overflowX))) { out.add(`off the screen by ${Math.round(r.right - innerWidth)}px <${el.tagName}> "${short(el.innerText)}"`); break; }
  }
  for (const el of document.querySelectorAll('main, main *')) { // hidden below the edge, and no way to scroll to it
    const s = getComputedStyle(el), more = el.scrollHeight - el.clientHeight;
    if (/hidden|clip/.test(s.overflowY) && more > 12 && el.clientHeight > 60 && seen(el)) out.add(`can not scroll to the last ${more}px of <${el.tagName}> "${short(el.innerText)}"`);
  }
  return [...out];
};
