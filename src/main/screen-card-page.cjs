'use strict';

/*
 * The page inside the screen-control card (screen-indicator.cjs owns the
 * window, this file only what is drawn in it).
 *
 * One card says everything about window-level work: what is being operated, how
 * to stop it, and that it has stopped. It opens with the text, then folds to
 * the logo and the stop button. The card is anchored at its right end and the
 * stop button sits there in both shapes, so folding never moves it away from
 * under the pointer.
 *
 * The window is larger than the card and never resizes. The page reports the
 * card's place through its title and main lets clicks through everywhere else.
 */

const { HUD_LOGO, FLOAT_THEME } = require('./screen-hud-page.cjs');

// Room around the card for its shadow; also its distance from the screen edges.
const CARD_MARGIN = 24;
const CARD_WIDTH = 400;
const CARD_HEIGHT = 96;
// The stop button turns into 继续 in the same place. A second click of an
// impatient double press must not undo the stop.
const RESUME_GUARD_MS = 700;

const CARD_STYLE = String.raw`${FLOAT_THEME}
@property --c1{syntax:"<color>";inherits:true;initial-value:#6f8cff}
@property --c2{syntax:"<color>";inherits:true;initial-value:#b27dff}
@property --c3{syntax:"<color>";inherits:true;initial-value:#ff86c5}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:13px -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif;color:var(--ink);user-select:none;-webkit-user-select:none}
button{font:inherit;color:inherit;border:0;padding:0;background:none;cursor:pointer}
button:focus{outline:none}
#card{--c1:#6f8cff;--c2:#b27dff;--c3:#ff86c5;--move:.34s cubic-bezier(.22,1,.36,1);position:fixed;right:${CARD_MARGIN}px;bottom:${CARD_MARGIN}px;display:flex;align-items:center;width:86px;height:48px;padding:0 8px;border-radius:24px;overflow:hidden;opacity:0;transform:scale(.9);transform-origin:100% 100%;background:linear-gradient(180deg,var(--surface),var(--surface-2));transition:width var(--move),opacity .18s ease,transform .26s cubic-bezier(.22,1,.36,1),--c1 .3s ease,--c2 .3s ease,--c3 .3s ease}
#shade{position:fixed;right:${CARD_MARGIN}px;bottom:${CARD_MARGIN}px;width:86px;height:48px;border-radius:24px;opacity:0;pointer-events:none;box-shadow:var(--float-shadow);transition:width .34s cubic-bezier(.22,1,.36,1),opacity .18s ease}
#card[data-on="1"]{opacity:1;transform:none}
#card[data-on="1"]~#shade{opacity:1}
#card[data-tone="yield"]{--c1:#e1a040;--c2:#f2bd55;--c3:#ffd88c}
#card[data-tone="stop"]{--c1:#9a9aa1;--c2:#b9b9bf;--c3:#d2d2d7}
#orb{position:relative;flex:0 0 32px;width:32px;height:32px;border-radius:50%}
#ring{position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 210deg,var(--c1),var(--c2) 46%,var(--c3) 74%,var(--c1))}
#card[data-on="1"][data-busy="1"] #ring{animation:turn 3.6s linear infinite}
@keyframes turn{to{transform:rotate(360deg)}}
#logo{position:absolute;inset:2px;width:28px;height:28px;border-radius:50%;object-fit:cover;background:#0e0f17;pointer-events:none}
#text{flex:1 1 0;min-width:0;margin-left:10px;overflow:hidden;transition:opacity .16s ease,margin var(--move)}
#lines{width:max-content;max-width:190px}
#lines div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#title{font-size:13px;line-height:17px;font-weight:600;color:var(--ink)}
#detail{font-size:11.5px;line-height:16px;color:var(--ink-2)}
#detail:empty{display:none}
#fold{flex:0 0 auto;width:26px;height:26px;margin-left:6px;border-radius:50%;display:grid;place-items:center;overflow:hidden;color:var(--ink-3);transition:width var(--move),margin var(--move),opacity .16s ease,background .15s ease,color .15s ease}
#fold:hover{background:var(--fill-2);color:var(--ink)}
#go{flex:0 0 auto;display:flex;align-items:center;gap:6px;width:32px;height:32px;margin-left:6px;padding:0 10px;border-radius:16px;overflow:hidden;white-space:nowrap;font-size:12.5px;font-weight:600;color:var(--red);background:color-mix(in srgb,var(--red) 11%,transparent);transition:width var(--move),background .2s ease,color .2s ease,opacity .2s ease}
#go:hover{background:color-mix(in srgb,var(--red) 19%,transparent)}
#go:active{opacity:.7}
#go[data-action="resume"]{color:var(--on-solid);background:var(--solid)}
#go[data-action="resume"]:hover{background:var(--solid);opacity:.86}
#go[data-hold="1"]{opacity:.45;pointer-events:none}
svg{flex:0 0 12px;width:12px;height:12px;display:block}
#go .play,#go[data-action="resume"] .halt{display:none}
#go[data-action="resume"] .play{display:block}
#label{width:max-content;transition:opacity .16s ease}
#card[data-folded="1"] #text{opacity:0;margin-left:0}
#card[data-folded="1"] #fold{width:0;margin-left:0;opacity:0;pointer-events:none}
#card[data-folded="1"] #label{opacity:0}
@media (prefers-reduced-motion: reduce){
  #card,#card *,#shade{transition:none!important;animation:none!important}
}
`;

const CARD_MARKUP = '<div id="card" role="status" data-on="0" data-tone="run" data-busy="0" data-folded="1">'
  + `<button id="orb" type="button"><span id="ring"></span><img id="logo" src="${HUD_LOGO}" alt="" draggable="false"></button>`
  + '<div id="text"><div id="lines"><div id="title"></div><div id="detail"></div></div></div>'
  + '<button id="fold" type="button"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5"/></svg></button>'
  + '<button id="go" type="button" data-action="stop"><svg class="halt" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="currentColor"/></svg>'
  + '<svg class="play" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.6v8.8L10.4 6z" fill="currentColor"/></svg><span id="label"></span></button>'
  + '</div><div id="shade" aria-hidden="true"></div>';

const CARD_SCRIPT = String.raw`
(() => {
  const $ = (id) => document.getElementById(id);
  const card = $('card'), shade = $('shade'), orb = $('orb'), lines = $('lines'), fold = $('fold'), go = $('go'), label = $('label');
  let seq = 0, area = '', shape = '', textWidth = 0, holdTimer = 0;

  // Main listens for the title: no preload, no IPC. The counter makes each one new.
  const signal = (action, data) => { document.title = 'cocode-screen:' + action + ':' + (data || '') + ':' + (++seq); };
  const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const name = (el, text) => { if (text && el.title !== text) { el.title = text; el.setAttribute('aria-label', text); } };

  function layout(folded, tone) {
    // While it stays open the card only grows: every action has a different
    // name, and an edge that follows each of them never rests.
    const next = folded + tone;
    if (next !== shape) { shape = next; textWidth = 0; }
    textWidth = Math.max(textWidth, lines.offsetWidth + 1);
    const button = folded ? 32 : 40 + label.offsetWidth;
    const width = folded ? 86 : 8 + 32 + 10 + textWidth + 6 + 26 + 6 + button + 8;
    go.style.width = button + 'px';
    card.style.width = shade.style.width = width + 'px';
    const pad = 4;
    const at = [innerWidth - ${CARD_MARGIN} - width - pad, innerHeight - ${CARD_MARGIN} - 48 - pad, width + 2 * pad, 48 + 2 * pad].join(',');
    if (at !== area) { area = at; signal('area', at); }
  }

  window.setCard = (v) => {
    put($('title'), v.title || '');
    put($('detail'), v.detail || '');
    put(label, v.label || '');
    name(go, v.hint || v.label);
    name(orb, v.folded ? v.unfoldLabel : v.foldLabel);
    name(fold, v.foldLabel);
    if (v.action === 'resume' && go.dataset.action !== 'resume') {
      go.dataset.hold = '1';
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { go.dataset.hold = '0'; }, ${RESUME_GUARD_MS});
    } else if (v.action !== 'resume') go.dataset.hold = '0';
    go.dataset.action = v.action;
    card.dataset.tone = v.tone;
    card.dataset.busy = v.busy ? '1' : '0';
    card.dataset.folded = v.folded ? '1' : '0';
    layout(Boolean(v.folded), v.tone);
    card.dataset.on = '1';
  };
  window.cardLeave = () => { card.dataset.on = '0'; };

  go.addEventListener('click', () => signal(go.dataset.action));
  const toggle = () => signal(card.dataset.folded === '1' ? 'unfold' : 'fold');
  orb.addEventListener('click', toggle);
  fold.addEventListener('click', toggle);
})();
`;

const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${CARD_STYLE}</style></head><body>${CARD_MARKUP}<script>${CARD_SCRIPT}</script></body></html>`;

module.exports = { CARD_HTML, CARD_WIDTH, CARD_HEIGHT, RESUME_GUARD_MS };
