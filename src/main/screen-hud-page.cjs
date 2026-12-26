'use strict';

/*
 * The page inside the takeover HUD window (screen-indicator.cjs owns the
 * window, this file only what is drawn in it).
 *
 * The window is larger than the pill and never resizes: it is transparent and
 * click-through, so the spare room costs nothing and leaves space for the
 * shadow and for the pill to grow. The pill hugs its content. It arrives as the
 * orb alone, unfolds to the text, opens a voice line or a reply when there is
 * one, and folds back into the orb when the work ends.
 *
 * Sizes are driven by springs that keep their velocity, so an update in the
 * middle of a move bends the motion instead of restarting it. One frame loop
 * serves all of them and stops as soon as everything has settled; what keeps
 * moving after that (the ring, the halo) is transform/opacity only and is off
 * while the pill is away.
 *
 * Main calls window.setHud(view) with every change and window.hudLeave() before
 * it hides the window. Text only ever goes in through textContent.
 *
 * A takeover session adds buttons and a text field (view.tools). The page tells
 * main where they are and what was pressed through its title, and hands typed
 * text over when main asks for it (window.hudTakeText).
 */

// build/icons/128x128.png
const HUD_LOGO = 'data:image/png;base64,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';

/*
 * The app's own surfaces (the tokens of renderer/style.css), for the pages that
 * float over other apps. nativeTheme.themeSource carries the theme chosen in
 * CoCode into prefers-color-scheme here. Colour stays on the ring around the
 * logo (--c1..--c3) and on what a state has to say.
 */
const FLOAT_THEME = String.raw`
:root{color-scheme:light dark;--surface:#fff;--surface-2:#fafafb;--ink:#0d0d0d;--ink-2:#5d5d63;--ink-3:#8e8e93;--fill:#f4f4f5;--fill-2:rgba(0,0,0,.08);--line:rgba(0,0,0,.09);--red:#dc2626;--amber:#d97706;--solid:#0d0d0d;--on-solid:#fff;--float-shadow:0 0 0 1px var(--line),0 8px 22px rgba(0,0,0,.13),0 1px 3px rgba(0,0,0,.08)}
@media (prefers-color-scheme: dark){
  :root{--surface:#2a2a2a;--surface-2:#262626;--ink:#ececec;--ink-2:#a8a8ad;--ink-3:#85858a;--fill:rgba(255,255,255,.07);--fill-2:rgba(255,255,255,.12);--line:rgba(255,255,255,.12);--red:#f87171;--amber:#fbbf24;--solid:#ececec;--on-solid:#111;--float-shadow:0 0 0 1px var(--line),0 8px 22px rgba(0,0,0,.42),0 1px 3px rgba(0,0,0,.3)}
}
`;

const HUD_STYLE = String.raw`${FLOAT_THEME}
@property --c1{syntax:"<color>";inherits:true;initial-value:#6f8cff}
@property --c2{syntax:"<color>";inherits:true;initial-value:#b27dff}
@property --c3{syntax:"<color>";inherits:true;initial-value:#ff86c5}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:13px -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif;color:var(--ink);user-select:none;-webkit-user-select:none}
[hidden]{display:none!important}
#root{height:100%;display:flex;justify-content:center;align-items:flex-start;padding-top:12px}
#hud{--c1:#6f8cff;--c2:#b27dff;--c3:#ff86c5;position:relative;isolation:isolate;flex:0 0 auto;width:56px;min-height:56px;border-radius:28px;overflow:hidden;opacity:0;transform-origin:50% 28px;background:linear-gradient(180deg,var(--surface),var(--surface-2));box-shadow:var(--float-shadow);transition:--c1 .45s ease,--c2 .45s ease,--c3 .45s ease;will-change:transform,opacity}
#hud[data-tone="yield"]{--c1:#e1a040;--c2:#f2bd55;--c3:#ffd88c}
#hud[data-tone="stop"]{--c1:#9a9aa1;--c2:#b9b9bf;--c3:#d2d2d7}
#sheen{position:absolute;top:0;bottom:0;left:0;width:130px;background:linear-gradient(100deg,transparent,var(--fill) 50%,transparent);opacity:0;pointer-events:none;z-index:2}
#inner{position:relative;z-index:1}
#head{display:flex;align-items:center;gap:12px;min-height:56px;padding:8px 22px 8px 8px}
#orb{position:relative;flex:0 0 auto;width:40px;height:40px;border-radius:50%}
#orb i{position:absolute;display:block;border-radius:50%;pointer-events:none}
#halo{inset:-9px;background:radial-gradient(closest-side,color-mix(in srgb,var(--c2) 72%,transparent) 62%,transparent);opacity:.2}
#ring{inset:0;background:conic-gradient(from 210deg,var(--c1),var(--c2) 46%,var(--c3) 74%,var(--c1));will-change:transform}
#ripple{inset:0;border:1.5px solid var(--c2);opacity:0}
#orbLogo{position:absolute;inset:2px;width:36px;height:36px;border-radius:50%;object-fit:cover;background:#0e0f17;pointer-events:none}
#hud[data-live="1"] #halo{animation:breath 4.2s ease-in-out infinite}
#hud[data-live="1"][data-tone="stop"] #halo{animation:none}
@keyframes breath{0%,100%{opacity:.12}40%{opacity:.32}}
#body{flex:1 1 auto;min-width:0}
#row1{display:flex;align-items:center;gap:10px;min-width:0;height:24px}
#badge{flex:0 0 auto;height:22px;display:flex;align-items:center;gap:6px;padding:0 10px 0 8px;border-radius:11px;overflow:hidden;background:linear-gradient(var(--badge,var(--fill)),var(--badge,var(--fill)))}
#hud[data-tone="yield"] #badge{--badge:color-mix(in srgb,var(--amber) 14%,transparent)}
#dot{flex:0 0 auto;width:5px;height:5px;border-radius:50%;background:var(--c2)}
.slot{position:relative;min-width:0}
#actionSlot{flex:1 1 auto}
.line{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.line.ghost{position:absolute;left:0;top:0}
.line.mode{font-size:11px;line-height:16px;font-weight:650;letter-spacing:.01em;color:var(--ink-2)}
.line.action{font-size:14px;line-height:20px;font-weight:600;color:var(--ink)}
#voiceWrap,#replyWrap{height:0;overflow:hidden}
#row2{display:flex;align-items:center;gap:8px;min-width:0;height:24px;padding:4px 0 0 1px}
#mic{flex:0 0 auto;width:13px;height:13px;color:var(--ink-3);transition:color .2s ease}
#hud[data-voice="hearing"] #mic{color:var(--ink)}
.wave{flex:0 0 auto;display:inline-flex;align-items:center;gap:2px;width:34px;height:16px}
.wave .bar{display:block;width:2px;height:100%;border-radius:2px;background:var(--ink);transform:scaleY(var(--s,.14))}
#hud[data-live="1"] .wave[data-phase="transcribing"] .bar{animation:scan 1.1s ease-in-out infinite;animation-delay:calc(var(--i,0)*90ms - 1.1s)}
@keyframes scan{0%,60%,100%{transform:scaleY(.16);opacity:.5}28%{transform:scaleY(.72);opacity:1}}
#voice{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:18px;color:var(--ink);white-space:nowrap;overflow:hidden;transition:color .2s ease}
#hud[data-voice="listening"] #voice,#hud[data-voice="transcribing"] #voice{color:var(--ink-3)}
#voice[data-over="1"]{-webkit-mask-image:linear-gradient(90deg,transparent,#000 26px);mask-image:linear-gradient(90deg,transparent,#000 26px)}
#reply{display:flex;align-items:flex-start;gap:9px;margin:0 10px 10px;padding:9px 13px 9px 12px;border-radius:18px;background:var(--fill)}
#replyMark{flex:0 0 auto;font-size:11px;line-height:18px;color:var(--ink-3)}
#replyText{flex:1 1 auto;min-width:0;max-height:54px;overflow:hidden}
#replyText[data-over="1"]{-webkit-mask-image:linear-gradient(180deg,transparent,#000 16px);mask-image:linear-gradient(180deg,transparent,#000 16px)}
#replyFlow{font-size:12.5px;line-height:18px;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
#tools{flex:0 0 auto;display:flex;align-items:center;gap:4px;margin-right:-10px}
#tools button{flex:0 0 auto;width:30px;height:30px;padding:0;border:0;border-radius:50%;display:grid;place-items:center;color:var(--ink-2);background:transparent;cursor:pointer;transition:background .15s ease,color .15s ease,opacity .15s ease}
#tools button:hover{background:var(--fill-2);color:var(--ink)}
#tools button:active{opacity:.7}
#tools button:focus-visible{outline:2px solid var(--ink-3);outline-offset:1px}
#tools button:disabled{opacity:.32;cursor:default;background:transparent}
#tools svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#tools [data-off]{display:none}
#toolMic[data-mic="on"]{color:var(--ink);background:var(--fill-2)}
#toolMic:not([data-mic="on"]) [data-off]{display:inline}
#toolMic[data-mic="blocked"]{color:var(--amber)}
#toolType[aria-pressed="true"]{color:var(--ink);background:var(--fill-2)}
#toolRun[data-run="stop"]{color:var(--red);background:color-mix(in srgb,var(--red) 11%,transparent)}
#toolRun[data-run="stop"]:hover{color:var(--red);background:color-mix(in srgb,var(--red) 19%,transparent)}
#toolRun[data-run="resume"]{color:var(--on-solid);background:var(--solid)}
#toolRun[data-run="resume"]:hover{color:var(--on-solid);background:var(--solid);opacity:.86}
#toolRun .go{display:none}
#toolRun[data-run="resume"] .go{display:inline}
#toolRun[data-run="resume"] .halt{display:none}
#typeWrap{height:0;overflow:hidden}
#typeRow{padding:0 10px 10px}
#typeInput{display:block;width:100%;height:34px;padding:0 13px;border:0;outline:0;border-radius:17px;font:inherit;color:var(--ink);background:var(--fill);box-shadow:inset 0 0 0 1px var(--line);user-select:text;-webkit-user-select:text}
#typeInput:focus{box-shadow:inset 0 0 0 1px var(--ink-3)}
#typeInput::placeholder{color:var(--ink-3)}
.fresh{animation:fresh .3s ease-out both}
@keyframes fresh{from{opacity:0}}
@media (prefers-reduced-motion: reduce){
  #hud{transition:none}
  #hud[data-live="1"] #halo,#hud[data-live="1"] .wave[data-phase="transcribing"] .bar,.fresh{animation:none}
}
`;

const HUD_MARKUP = '<div id="root"><div id="hud" data-tone="run" data-voice="idle" data-compact="1" data-busy="0" data-live="0">'
  + '<i id="sheen" aria-hidden="true"></i><div id="inner">'
  + '<div id="head">'
  + `<div id="orb"><i id="halo"></i><i id="ring"></i><i id="ripple"></i><img id="orbLogo" src="${HUD_LOGO}" alt="" draggable="false" aria-hidden="true"></div>`
  + '<div id="body"><div id="row1">'
  + '<span id="badge"><i id="dot" aria-hidden="true"></i><span class="slot"><span id="mode" class="line mode"></span></span></span>'
  + '<span id="actionSlot" class="slot"><span id="action" class="line action"></span></span></div>'
  + '<div id="voiceWrap"><div id="row2" hidden>'
  + '<svg id="mic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v1a7 7 0 0 1-14 0v-1"/><path d="M12 18v4"/></svg>'
  + `<span class="wave" id="wave" data-phase="idle" aria-hidden="true">${Array.from({ length: 9 }, (_, i) => `<span class="bar" style="--i:${i}"></span>`).join('')}</span>`
  + '<span id="voice"></span></div></div></div>'
  + '<div id="tools" hidden>'
  + '<button id="toolMic" type="button" data-act="mic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4"/><path data-off d="M3 3l18 18"/></svg></button>'
  + '<button id="toolType" type="button" data-act="type"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2.5"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/></svg></button>'
  + '<button id="toolRun" type="button" data-act="stop"><svg viewBox="0 0 24 24" aria-hidden="true"><rect class="halt" x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/><path class="go" d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg></button>'
  + '<button id="toolExit" type="button" data-act="exit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>'
  + '</div></div>'
  + '<div id="typeWrap"><div id="typeRow" hidden><input id="typeInput" type="text" maxlength="4000" autocomplete="off" spellcheck="false"></div></div>'
  + '<div id="replyWrap"><div id="reply" hidden><span id="replyMark" aria-hidden="true">✦</span><div id="replyText"><div id="replyFlow"></div></div></div></div>'
  + '</div></div></div>';

const HUD_SCRIPT = String.raw`
(() => {
  const $ = (id) => document.getElementById(id);
  const hud = $('hud'), inner = $('inner'), body = $('body'), row1 = $('row1'), badge = $('badge'), actionSlot = $('actionSlot');
  const modeEl = $('mode'), actionEl = $('action');
  const voiceWrap = $('voiceWrap'), row2 = $('row2'), voiceEl = $('voice'), wave = $('wave');
  const replyWrap = $('replyWrap'), reply = $('reply'), replyText = $('replyText'), flow = $('replyFlow');
  const tools = $('tools'), toolMic = $('toolMic'), toolType = $('toolType'), toolRun = $('toolRun'), toolExit = $('toolExit');
  const typeWrap = $('typeWrap'), typeRow = $('typeRow'), typeInput = $('typeInput');
  const halo = $('halo'), ripple = $('ripple'), sheen = $('sheen');
  const bars = Array.from(wave.querySelectorAll('.bar'));
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');

  const ORB = 56;            // the folded pill: just the orb
  const MIN_WIDTH = 300;
  const MAX_WIDTH = 560;     // also the width of a pill with a reply, so streaming text never moves its edges
  const TOOLS_WIDTH = 148;   // what the buttons add to that
  const SHRINK_AFTER = 900;  // a shorter action must last this long before the pill narrows
  const UNFOLD_AFTER = 90;   // the orb lands first, then the pill opens
  const FADE_AFTER = 130;    // the pill folds first, then the orb goes
  const FLOW_KEEP = 4000;    // characters of one reply kept in the page
  const WEIGHTS = [0.55, 0.82, 0.62, 1, 0.76, 0.94, 0.58, 0.86, 0.5];
  const PHASES = ['idle', 'listening', 'hearing', 'transcribing'];

  // ---- springs --------------------------------------------------------------
  // Stepped in closed form, so the motion is the same at any refresh rate.
  const spring = (value, response, damping, rest) => ({ value, target: value, speed: 0, response, damping, rest });
  const springs = {
    show: spring(0, 0.34, 0.78, 0.002),   // the orb: size and opacity
    open: spring(0, 0.42, 0.84, 0.002),   // folded (0) to unfolded (1)
    width: spring(MIN_WIDTH, 0.38, 0.86, 0.2),
    badge: spring(0, 0.34, 1, 0.2),
    voice: spring(0, 0.32, 1, 0.2),       // height of the voice line
    reply: spring(0, 0.36, 1, 0.2),       // height of the reply
    type: spring(0, 0.32, 1, 0.2),        // height of the text field
    scroll: spring(0, 0.4, 1, 0.2),       // how far the reply has scrolled up
    spin: spring(0, 0.9, 1, 0.01)         // speed of the ring
  };
  const settled = (s) => s.value === s.target && s.speed === 0;
  function step(s, dt) {
    const w = (2 * Math.PI) / s.response;
    const x = s.value - s.target;
    if (s.damping >= 1) {
      const e = Math.exp(-w * dt);
      const b = s.speed + w * x;
      s.value = s.target + (x + b * dt) * e;
      s.speed = (s.speed - w * b * dt) * e;
    } else {
      const wd = w * Math.sqrt(1 - s.damping * s.damping);
      const decay = s.damping * w;
      const e = Math.exp(-decay * dt);
      const b = (s.speed + decay * x) / wd;
      const c = Math.cos(wd * dt), n = Math.sin(wd * dt);
      const at = e * (x * c + b * n);
      s.speed = e * wd * (b * c - x * n) - decay * at;
      s.value = s.target + at;
    }
    if (Math.abs(s.value - s.target) < s.rest && Math.abs(s.speed) < s.rest * 12) jump(s, s.target);
  }
  function jump(s, value) { s.value = s.target = value; s.speed = 0; }
  function aim(s, target) { if (reduce.matches) jump(s, target); else s.target = target; }

  // ---- state ----------------------------------------------------------------
  let shown = false;
  let dirty = false;         // the content changed and has to be measured
  let regroup = false;       // a line opened or closed: narrow at once if needed
  let voiceOn = false, replyOn = false, toolsOn = false, typeOn = false;
  let toolsAt = '';          // the clickable part, as main was last told
  let signals = 0;
  const outbox = [];
  let replySeen = '';
  let replyFull = 1;         // height of the open reply
  let beat = '';
  let level = 0;
  let foldTimer = 0, shrinkTimer = 0, shrinkFrom = 0;
  let raf = 0, last = 0;
  // The middle bar follows the microphone and each neighbour the one before it,
  // so a sound spreads outwards instead of lifting all nine bars together.
  const energy = [0, 0, 0, 0, 0];

  const ring = $('ring').animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 5200, iterations: Infinity });
  ring.pause();

  /** Tell main something; the counter makes every title a new one. */
  function signal(action, data) { document.title = 'cocode-hud:' + action + ':' + (data || '') + ':' + (++signals); }

  /** Main lets clicks through everywhere except here. */
  function reportTools() {
    let at = '';
    if (toolsOn && shown) {
      const r = (typeOn ? hud : tools).getBoundingClientRect();
      const pad = typeOn ? 0 : 3;
      at = [r.left - pad, r.top - pad, r.width + 2 * pad, r.height + 2 * pad].map(Math.round).join(',');
    }
    if (at === toolsAt) return;
    toolsAt = at;
    signal('tools', at);
  }

  const clamp = (v) => Math.min(1, Math.max(0, v));
  const set = (el, key, value) => { if (el.dataset[key] !== value) el.dataset[key] = value; };
  // Even device pixels: a centred pill then moves by whole pixels on both sides.
  const snap = (px) => { const r = window.devicePixelRatio || 1; return Math.round(px * r / 2) * 2 / r; };

  function swap(el, value) {
    const next = value == null ? '' : String(value);
    const old = el.textContent;
    if (old === next) return;
    const width = el.offsetWidth;
    el.textContent = next;
    dirty = true;
    for (const g of el.parentNode.querySelectorAll('.ghost')) g.remove();
    if (!old || !shown || reduce.matches) return;
    const ghost = document.createElement('span');
    ghost.className = el.className + ' ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.textContent = old;
    ghost.style.width = width + 1 + 'px';
    el.parentNode.append(ghost);
    ghost.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-8px)' }], { duration: 130, easing: 'ease-in', fill: 'forwards' })
      .onfinish = () => ghost.remove();
    el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 100, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
  }

  /** What was added since the last update, or null when this is another text. */
  function added(prev, next) {
    if (!prev) return null;
    if (next.startsWith(prev)) return next.slice(prev.length);
    // Only the end of a long reply is sent, so its start slides away.
    for (let k = 1; k < prev.length - 16; k++) {
      if (next.startsWith(prev.slice(k))) return next.slice(prev.length - k);
    }
    return null;
  }

  function putReply(text) {
    if (text === replySeen) return;
    const more = added(replySeen, text);
    replySeen = text;
    dirty = true;
    if (more === null || flow.textContent.length > FLOW_KEEP) {
      flow.textContent = text;
      jump(springs.scroll, 0);
      return;
    }
    if (!more) return;
    const piece = document.createElement('span');
    piece.className = 'fresh';
    piece.textContent = more;
    piece.addEventListener('animationend', () => {
      if (piece.isConnected) { piece.replaceWith(piece.textContent); flow.normalize(); }
    }, { once: true });
    flow.append(piece);
  }

  function pulse() {
    if (reduce.matches || !shown) return;
    ripple.animate([{ opacity: 0.85, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.5)' }], { duration: 620, easing: 'cubic-bezier(.2,.7,.3,1)' });
  }

  // ---- layout ---------------------------------------------------------------
  function measure() {
    dirty = false;
    const max = Math.min(MAX_WIDTH + (toolsOn ? TOOLS_WIDTH : 0), window.innerWidth - 48);
    badge.style.width = 'max-content';
    actionSlot.style.flex = '';
    let badgeWidth = Math.ceil(badge.getBoundingClientRect().width) + 1;
    badge.style.width = badgeWidth + 'px';
    let want = max;
    if (!replyOn) {
      inner.style.width = 'max-content';
      replyWrap.style.display = 'none';
      if (!voiceOn) row2.style.display = 'none';
      want = Math.min(max, Math.max(MIN_WIDTH, Math.ceil((inner.offsetWidth + 1) / 4) * 4));
      replyWrap.style.display = row2.style.display = '';
    }
    const s = springs.width;
    const now = performance.now();
    clearTimeout(shrinkTimer);
    if (want < s.target && !regroup && springs.open.value > 0) {
      if (!shrinkFrom) shrinkFrom = now;
      const left = SHRINK_AFTER - (now - shrinkFrom);
      if (left > 0) {
        shrinkTimer = setTimeout(() => { dirty = true; wake(); }, left + 5);
        want = s.target;
      }
    }
    if (want !== s.target || regroup) shrinkFrom = 0;
    regroup = false;
    // The text is laid out at its final width straight away; the pill's edge
    // only uncovers it, so nothing wraps or gets an ellipsis on the way. A
    // closing reply keeps the width it was read at for the same reason.
    inner.style.width = want + 'px';
    if (replyOn) replyWrap.style.width = want + 'px';
    if (max < MAX_WIDTH + (toolsOn ? TOOLS_WIDTH : 0)) { // a very narrow display: leave the action some room
      badgeWidth = Math.min(badgeWidth, Math.round(row1.offsetWidth * 0.6));
      badge.style.width = badgeWidth + 'px';
    }
    actionSlot.style.flex = '0 0 ' + actionSlot.offsetWidth + 'px';
    if (springs.open.value === 0) { jump(s, want); jump(springs.badge, badgeWidth); }
    else { aim(s, want); aim(springs.badge, badgeWidth); }
    badge.style.width = springs.badge.value + 'px';
    aim(springs.voice, shown && voiceOn ? row2.offsetHeight : 0);
    if (typeOn) typeWrap.style.width = want + 'px';
    aim(springs.type, shown && typeOn ? typeRow.offsetHeight : 0);
    if (replyOn) replyFull = reply.offsetHeight + 10;
    aim(springs.reply, shown && replyOn ? replyFull : 0);
    const over = Math.max(0, flow.offsetHeight - replyText.clientHeight);
    if (replyOn) aim(springs.scroll, over);
    set(replyText, 'over', over > 1 ? '1' : '0');
    const wide = voiceEl.scrollWidth - voiceEl.clientWidth;
    set(voiceEl, 'over', wide > 1 ? '1' : '0');
    if (wide > 1) voiceEl.scrollTo({ left: wide, behavior: reduce.matches ? 'auto' : 'smooth' });
  }

  function draw() {
    const { show, open, width, voice, scroll, spin } = springs;
    hud.style.opacity = clamp(show.value * 1.8).toFixed(3);
    hud.style.transform = settled(show) && show.value === 1 ? '' : 'scale(' + (0.7 + 0.3 * show.value).toFixed(4) + ')';
    hud.style.width = snap(ORB + (width.value - ORB) * open.value) + 'px';
    body.style.opacity = clamp(open.value * 1.5 - 0.45).toFixed(3);
    badge.style.width = springs.badge.value.toFixed(2) + 'px';
    voiceWrap.style.height = Math.max(0, voice.value).toFixed(2) + 'px';
    voiceWrap.style.opacity = clamp(voice.value / 24).toFixed(3);
    tools.style.opacity = body.style.opacity;
    typeWrap.style.height = Math.max(0, springs.type.value).toFixed(2) + 'px';
    typeWrap.style.opacity = clamp(springs.type.value / 44).toFixed(3);
    replyWrap.style.height = Math.max(0, springs.reply.value).toFixed(2) + 'px';
    replyWrap.style.opacity = clamp(springs.reply.value / replyFull * 1.6 - 0.1).toFixed(3);
    flow.style.transform = scroll.value ? 'translateY(' + (-scroll.value).toFixed(2) + 'px)' : '';
    if (spin.value > 0.02) { ring.playbackRate = spin.value; if (ring.playState !== 'running') ring.play(); }
    else if (ring.playState === 'running') ring.pause();
    halo.style.transform = 'scale(' + (1 + energy[0] * 0.22).toFixed(3) + ')';
    for (let i = 0; i < bars.length; i++) {
      const e = energy[Math.abs(i - 4)];
      bars[i].style.setProperty('--s', Math.min(1, 0.14 + e * (0.04 + WEIGHTS[i] * 0.86)).toFixed(3));
    }
  }

  function sound(dt) {
    let moving = false;
    let from = level;
    for (let k = 0; k < energy.length; k++) {
      const tau = k ? 0.04 : (from > energy[0] ? 0.05 : 0.16);
      energy[k] += (from - energy[k]) * (1 - Math.exp(-dt / tau));
      if (reduce.matches || Math.abs(from - energy[k]) < 0.004) energy[k] = from;
      else moving = true;
      from = energy[k];
    }
    return moving;
  }

  function tick(now) {
    raf = 0;
    // After a stall the motion carries on from where it was seen last.
    const dt = last ? Math.min(0.032, Math.max(0, now - last) / 1000) : 1 / 60;
    last = now;
    if (dirty) measure();
    for (const s of Object.values(springs)) if (!settled(s)) step(s, dt);
    const heard = sound(dt);
    draw();
    // A line leaves the page only once it has closed.
    if (!voiceOn && springs.voice.value === 0) row2.hidden = true;
    if (!typeOn && springs.type.value === 0) typeRow.hidden = true;
    if (!replyOn && springs.reply.value === 0 && !reply.hidden) {
      reply.hidden = true;
      flow.textContent = replySeen = '';
      jump(springs.scroll, 0);
    }
    if (heard || dirty || Object.values(springs).some((s) => !settled(s))) wake();
    else { last = 0; reportTools(); }
  }
  function wake() { if (!raf) raf = requestAnimationFrame(tick); }

  // ---- arriving and leaving -------------------------------------------------
  function enter() {
    if (shown) return;
    shown = true;
    clearTimeout(foldTimer);
    set(hud, 'live', '1');
    aim(springs.show, 1);
    const unfold = () => {
      aim(springs.open, 1);
      wake();
      if (!reduce.matches) sheen.animate([{ opacity: 1, transform: 'translateX(-130px)' }, { opacity: 1, transform: 'translateX(' + MAX_WIDTH + 'px)' }], { duration: 900, delay: 160, easing: 'cubic-bezier(.3,.1,.3,1)' });
    };
    // Coming back before it had folded: just open again.
    if (reduce.matches || springs.open.value > 0.05) unfold();
    else foldTimer = setTimeout(unfold, UNFOLD_AFTER);
  }

  window.hudLeave = () => {
    if (!shown) return;
    shown = false;
    clearTimeout(foldTimer);
    clearTimeout(shrinkTimer);
    level = 0;
    voiceOn = replyOn = typeOn = false;
    beat = '';
    aim(springs.voice, 0);
    aim(springs.reply, 0);
    aim(springs.type, 0);
    reportTools();
    aim(springs.open, 0);
    aim(springs.spin, 0);
    const fade = () => { aim(springs.show, 0); set(hud, 'live', '0'); wake(); };
    if (reduce.matches) fade();
    else foldTimer = setTimeout(fade, FADE_AFTER);
    wake();
  };

  window.setHud = (v) => {
    v = v || {};
    const tone = v.tone === 'yield' || v.tone === 'stop' ? v.tone : 'run';
    const turned = hud.dataset.tone !== tone;
    set(hud, 'tone', tone);
    swap(modeEl, v.modeLabel);
    swap(actionEl, v.action);

    const voiceWas = voiceOn, replyWas = replyOn;
    voiceOn = Boolean(v.voiceActive);
    const phase = voiceOn ? (PHASES.includes(v.voicePhase) ? v.voicePhase : 'listening') : 'idle';
    level = voiceOn && typeof v.voiceLevel === 'number' && Number.isFinite(v.voiceLevel) ? clamp(v.voiceLevel) : 0;
    if (voiceOn) {
      row2.hidden = false;
      // The words stay while the line closes, so it never empties before it goes.
      const words = String(v.voiceText || (phase === 'transcribing' ? '正在识别…' : '正在聆听…'));
      if (voiceEl.textContent !== words) { voiceEl.textContent = words; dirty = true; }
      set(hud, 'voice', phase);
      set(wave, 'phase', phase);
    } else {
      set(hud, 'voice', 'idle');
      set(wave, 'phase', 'idle');
    }

    const text = v.replyText == null ? '' : String(v.replyText);
    replyOn = Boolean(v.replyActive && text);
    if (replyOn) { reply.hidden = false; putReply(text); }
    const toolsWas = toolsOn, typeWas = typeOn;
    toolsOn = Boolean(v.tools);
    tools.hidden = !toolsOn;
    typeOn = Boolean(toolsOn && v.tools.typing);
    if (toolsOn) {
      const labels = v.tools.labels || {};
      const name = (el, text) => { if (text && el.title !== text) { el.title = text; el.setAttribute('aria-label', text); } };
      set(toolMic, 'mic', v.tools.mic || 'off');
      toolMic.setAttribute('aria-pressed', String(v.tools.mic === 'on'));
      name(toolMic, labels.mic);
      toolType.setAttribute('aria-pressed', String(typeOn));
      name(toolType, labels.type);
      set(toolRun, 'run', v.tools.run || 'idle');
      set(toolRun, 'act', v.tools.run === 'resume' ? 'resume' : 'stop');
      toolRun.disabled = v.tools.run === 'idle';
      name(toolRun, labels.run);
      name(toolExit, labels.exit);
      if (labels.input) typeInput.placeholder = labels.input;
    }
    if (typeOn && !typeWas) { typeRow.hidden = false; typeInput.focus(); }
    if (!typeOn && typeWas) typeInput.blur();

    if (voiceWas !== voiceOn || replyWas !== replyOn || toolsWas !== toolsOn || typeWas !== typeOn || turned) dirty = regroup = true;
    set(hud, 'compact', voiceOn || replyOn || typeOn ? '0' : '1');

    const busy = Boolean(v.busy) && tone === 'run';
    set(hud, 'busy', busy ? '1' : '0');
    aim(springs.spin, tone !== 'run' ? 0 : (busy ? 1 : 0.28));
    if (reduce.matches) jump(springs.spin, 0);

    const next = v.beat == null ? '' : String(v.beat);
    const struck = busy && next && next !== beat;
    beat = next;
    if (!shown) { dirty = true; enter(); }
    else if (turned || struck) pulse();
    wake();
  };

  tools.addEventListener('click', (ev) => {
    const button = ev.target.closest('button');
    if (button && !button.disabled) signal(button.dataset.act);
  });
  typeInput.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;   // the input method's own Enter
    if (ev.key === 'Escape') { ev.preventDefault(); signal('close'); return; }
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const text = typeInput.value.trim();
    if (!text) return;
    outbox.push(text);
    typeInput.value = '';
    signal('send');
  });
  window.hudTakeText = () => outbox.splice(0).join('\n');

  window.addEventListener('resize', () => { dirty = regroup = true; wake(); });
})();
`;

const HUD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${HUD_STYLE}</style></head><body>${HUD_MARKUP}<script>${HUD_SCRIPT}</script></body></html>`;

module.exports = { HUD_HTML, HUD_LOGO, FLOAT_THEME };
