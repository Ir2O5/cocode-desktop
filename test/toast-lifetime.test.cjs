'use strict';

/*
 * The small notices at the top of the window must go away on their own, within
 * five seconds, whatever the pointer does. They used to pause while hovered and
 * wait for a "pointer left" event; when a notice vanished from under a pointer
 * that then stayed still (someone on the keyboard, or an agent working the
 * screen) that event never came, and neither that notice nor any later one ever
 * disappeared.
 *
 * The toast code is lifted out of ui.js and run against a fake page and a fake
 * clock, so the real functions are what is tested.
 *
 * Run: node test/toast-lifetime.test.cjs
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const UI = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'ui.js'), 'utf-8');
const SECTION = UI.slice(UI.indexOf('// ---- Toasts'), UI.indexOf('// ---- Activity indicators'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (err) {
    failures.push(name);
    process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
  }
}

/** A page with just enough in it for the toast code, and a clock we control. */
function page(reduced = false) {
  const clock = { t: 1000, timers: [], seq: 0 };
  const setTimeoutFake = (fn, ms) => { const id = ++clock.seq; clock.timers.push({ id, at: clock.t + Math.max(0, ms || 0), fn }); return id; };
  const clearTimeoutFake = (id) => { clock.timers = clock.timers.filter((x) => x.id !== id); };
  const advance = (ms) => {
    const end = clock.t + ms;
    for (;;) {
      const due = clock.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      clock.timers = clock.timers.filter((x) => x !== due);
      clock.t = due.at;
      due.fn();
    }
    clock.t = end;
  };

  function el(tag) {
    const node = {
      tag, children: [], style: {}, dataset: {}, handlers: {}, removed: false, offsetWidth: 200, offsetHeight: 40,
      classes: new Set(),
      classList: {
        add: (c) => node.classes.add(c), remove: (c) => node.classes.delete(c),
        toggle: (c, on) => (on === undefined ? (node.classes.has(c) ? node.classes.delete(c) : node.classes.add(c)) : (on ? node.classes.add(c) : node.classes.delete(c))),
        contains: (c) => node.classes.has(c)
      },
      appendChild: (c) => { node.children.push(c); c.parent = node; return c; },
      remove: () => { node.removed = true; if (node.parent) node.parent.children = node.parent.children.filter((x) => x !== node); },
      addEventListener: (type, fn) => { (node.handlers[type] = node.handlers[type] || []).push(fn); }
    };
    return node;
  }
  const h = (spec, attrs, ...kids) => {
    const [tag, ...cls] = String(spec).split('.');
    const node = el(tag);
    cls.forEach((c) => node.classes.add(c));
    if (attrs && attrs.onclick) node.handlers.click = [attrs.onclick];
    kids.forEach((k) => node.appendChild(k));
    return node;
  };
  const layer = el('div');
  const doc = { handlers: {}, hidden: false, getElementById: () => layer, addEventListener: (t, fn) => { (doc.handlers[t] = doc.handlers[t] || []).push(fn); } };
  const win = { handlers: {}, addEventListener: (t, fn) => { (win.handlers[t] = win.handlers[t] || []).push(fn); } };
  const factory = new Function('h', 'document', 'window', 'setTimeout', 'clearTimeout', 'Date', 'motionReduced', `${SECTION}\nreturn { toast, toasts, expanded: () => toastsExpanded };`);
  const api = factory(h, doc, win, setTimeoutFake, clearTimeoutFake, { now: () => clock.t }, () => reduced);
  const fire = (target, type) => (target.handlers[type] || []).forEach((fn) => fn({}));
  return { ...api, layer, doc, win, advance, fire, alive: () => api.toasts.filter((t) => !t.el.removed).length };
}

console.log('toast lifetime');

test('a notice goes away on its own', () => {
  const p = page();
  p.toast('已复制');
  assert.strictEqual(p.alive(), 1);
  p.advance(4300);
  assert.strictEqual(p.alive(), 0);
});

test('reduced motion removes a dismissed notice without waiting for a fade', () => {
  const p = page(true);
  p.toast('提示');
  p.advance(4000);
  assert.strictEqual(p.alive(), 0);
  assert.strictEqual(p.toasts.length, 0);
});

test('a longer timeout is cut to five seconds', () => {
  const p = page();
  p.toast('提示', { timeout: 60000 });
  p.advance(5300);
  assert.strictEqual(p.alive(), 0);
});

test('hovering it and never leaving cannot keep it past five seconds', () => {
  const p = page();
  p.toast('提示');
  p.advance(500);
  p.fire(p.layer, 'mouseenter');
  p.advance(4800); // no mouseleave ever arrives; 5 s is up, plus the 0.26 s fade
  assert.strictEqual(p.alive(), 0, 'it must be gone by now');
});

test('a stuck hover does not leave every later notice stuck too', () => {
  const p = page();
  p.toast('第一条');
  p.fire(p.layer, 'mouseenter');
  p.advance(5300);
  assert.strictEqual(p.alive(), 0);
  assert.strictEqual(p.expanded(), false, 'the spread-out state ends with the stack');
  p.toast('第二条');
  p.advance(4300);
  assert.strictEqual(p.alive(), 0, 'the next one still disappears');
});

test('a notice created while the stack is spread out is still removed in time', () => {
  const p = page();
  p.toast('甲');
  p.fire(p.layer, 'mouseenter');
  p.toast('乙');
  p.advance(5300);
  assert.strictEqual(p.alive(), 0);
});

test('hovering still pauses it for a while, but only inside the limit', () => {
  const p = page();
  p.toast('提示', { timeout: 4000 });
  p.advance(1000);
  p.fire(p.layer, 'mouseenter');
  p.advance(2000);
  assert.strictEqual(p.alive(), 1, 'paused while the pointer is on it');
  p.fire(p.layer, 'mouseleave');
  p.advance(3300); // 1000 + 2000 + 3300 > 5000 since it appeared
  assert.strictEqual(p.alive(), 0);
});

test('losing the window folds the stack back so the timers run', () => {
  const p = page();
  p.toast('提示');
  p.fire(p.layer, 'mouseenter');
  assert.strictEqual(p.expanded(), true);
  p.fire(p.win, 'blur');
  assert.strictEqual(p.expanded(), false);
});

test('pressing the button on a notice still removes it at once', () => {
  const p = page();
  let clicked = false;
  p.toast('有按钮', { action: { label: '查看', onClick: () => { clicked = true; } } });
  const btn = p.toasts[0].el.children.find((c) => c.tag === 'button');
  p.fire(btn, 'click');
  p.advance(300);
  assert.strictEqual(clicked, true);
  assert.strictEqual(p.alive(), 0);
});

test('only update notices can remain for eight seconds, including while hovered', () => {
  const p = page();
  p.toast('更新已准备好', { kind: 'update', timeout: 8000 });
  p.advance(5500);
  assert.strictEqual(p.alive(), 1);
  p.fire(p.layer, 'mouseenter');
  p.advance(2400);
  assert.strictEqual(p.alive(), 1);
  p.advance(400);
  assert.strictEqual(p.alive(), 0);
});

test('normal notices retain the five-second bound and each timer uses its own limit', () => {
  assert.ok(/const TOAST_MAX_MS = 5000/.test(SECTION));
  assert.ok(/kind === 'update' \? 8000 : TOAST_MAX_MS/.test(SECTION));
  assert.ok(/Math\.min\(Number\(timeout\) \|\| 4000, maxLifetime\)/.test(SECTION));
  assert.ok(/t\.hardTimer = setTimeout\(\(\) => dismissToast\(t\), maxLifetime\)/.test(SECTION));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
