'use strict';

(function () {
  let sequence = 0;

  // UTF-16 positions match textarea selectionStart and the group-message IPC contract.
  function attach(input, members, saved = []) {
    const { h } = window.UI;
    const tr = window.I18N.t;
    const form = input.form;
    const menu = h('div.cobot-mention-menu', { hidden: true });
    const list = h('div', { id: `cobot-mentions-${++sequence}`, role: 'listbox', 'aria-label': tr('选择群成员') });
    const empty = h('small', { role: 'status' });
    menu.append(list, empty);
    form.append(menu);
    input.setAttribute('aria-controls', list.id);
    input.setAttribute('aria-autocomplete', 'list');
    let ranges = [...saved], previous = input.value, before, active = 0, token, choices = [], dismissed, composing = false, settled = -Infinity;

    const close = () => {
      menu.hidden = true;
      input.removeAttribute('aria-activedescendant');
      token = null;
    };
    const snapshot = () => ranges.map(({ id, start, end }) => ({ id, start, end }));
    function reconcile() {
      const value = input.value;
      if (value !== previous) {
        let head = 0, oldEnd = previous.length, newEnd = value.length;
        const limit = before?.text === previous ? before.start : Math.min(oldEnd, newEnd);
        while (head < limit && head < newEnd && previous[head] === value[head]) head++;
        const tailLimit = before?.text === previous ? Math.max(head, before.end) : head;
        while (oldEnd > tailLimit && newEnd > head && previous[oldEnd - 1] === value[newEnd - 1]) { oldEnd--; newEnd--; }
        const delta = value.length - previous.length;
        ranges = ranges.flatMap((m) => m.end <= head ? [m] : m.start >= oldEnd
          ? [{ ...m, start: m.start + delta, end: m.end + delta }] : []);
        previous = value;
        dismissed = null;
      } else if (before?.text === previous && before.end > before.start) {
        ranges = ranges.filter((m) => m.end <= before.start || m.start >= before.end);
      }
      before = null;
    }
    function current() {
      if (document.activeElement !== input || composing || input.selectionStart !== input.selectionEnd) return null;
      const caret = input.selectionStart, text = input.value, start = text.lastIndexOf('@', caret - 1);
      if (start < 0 || caret <= start || /[\w.@]/.test(text[start - 1] || '') || ranges.some((m) => start >= m.start && start < m.end)) return null;
      const query = text.slice(start + 1, caret);
      if (query.length > 60 || /[\n\r@，。！？；、]/.test(query) || /^\s/.test(query)) return null;
      const needle = query.toLocaleLowerCase();
      const all = members();
      const matches = all.filter(({ name, broadcast }) => name.toLocaleLowerCase().includes(needle) ||
        (broadcast && ['everyone', 'all', '全体', '所有人'].some((alias) => alias.includes(needle))));
      if (/\s/.test(query) && !matches.length) return null;
      // When the caret is in the middle of an existing name, replace its suffix too.
      // Use the full known name (including spaces) before falling back to a single word.
      const tail = text.slice(start + 1);
      const known = all.map(({ name }) => name).filter((name) => name.length >= query.length && tail.startsWith(name))
        .sort((a, b) => b.length - a.length)[0];
      const end = known ? start + 1 + known.length : caret + (text.slice(caret).match(/^[\p{L}\p{N}_-]*/u)?.[0].length || 0);
      return { start, end, caret, all, matches, key: `${start}:${caret}:${query}` };
    }
    function position(caret) {
      const style = getComputedStyle(input);
      const mirror = h('div.cobot-mention-measure');
      for (const key of ['font', 'lineHeight', 'letterSpacing', 'padding', 'border', 'textIndent', 'direction', 'tabSize', 'wordSpacing']) {
        mirror.style[key] = style[key];
      }
      mirror.style.width = `${input.clientWidth}px`;
      const marker = h('span', { text: input.value.slice(caret) || '\u200b' });
      mirror.append(input.value.slice(0, caret), marker);
      form.append(mirror);
      const line = marker.getClientRects()[0] || mirror.getBoundingClientRect();
      const base = mirror.getBoundingClientRect(), field = input.getBoundingClientRect(), box = form.getBoundingClientRect();
      const x = field.left + line.left - base.left - input.scrollLeft;
      const y = field.top + line.top - base.top - input.scrollTop;
      mirror.remove();
      menu.style.left = `${Math.max(0, Math.min(x - box.left, form.clientWidth - menu.offsetWidth))}px`;
      menu.style.bottom = `${Math.max(0, box.bottom - Math.max(field.top, Math.min(y, field.bottom)) + 3)}px`;
    }
    function highlight() {
      [...list.children].forEach((el, i) => el.setAttribute('aria-selected', String(i === active)));
      const option = list.children[active];
      if (option) {
        input.setAttribute('aria-activedescendant', option.id);
        if (option.offsetTop < menu.scrollTop) menu.scrollTop = option.offsetTop;
        else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight;
      } else input.removeAttribute('aria-activedescendant');
    }
    function choose(member, here = current()) {
      if (!here) return close();
      const label = '@' + member.name, next = input.value[here.end];
      const suffix = next && /\s|[，。！？；、,.!?;]/.test(next) ? '' : ' ';
      if (input.value.length - (here.end - here.start) + label.length + suffix.length > input.maxLength && input.maxLength >= 0) return;
      before = { start: here.start, end: here.end, text: input.value };
      input.setRangeText(label + suffix, here.start, here.end, 'end');
      reconcile();
      ranges = ranges.filter((m) => m.end <= here.start || m.start >= here.start + label.length);
      ranges.push({ id: member.id, start: here.start, end: here.start + label.length });
      ranges.sort((a, b) => a.start - b.start);
      close();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function draw() {
      const next = current();
      if (!next || dismissed === next.key) return close();
      const oldId = token?.key === next.key ? choices[active]?.id : null;
      token = next; choices = next.matches;
      active = Math.max(0, choices.findIndex((m) => m.id === oldId));
      list.replaceChildren(...choices.map((m, i) => h('div.cobot-mention-option', {
        role: 'option', id: `${list.id}-${i}`, onpointerdown: (e) => e.preventDefault(), onclick: () => choose(m)
      }, h('span', { text: m.name }), next.all.some((other) => other.id !== m.id && other.name === m.name) ? h('small', { text: m.id }) : null)));
      empty.hidden = Boolean(choices.length);
      empty.textContent = tr(next.all.length ? '没有匹配的群成员' : '本群暂无可提及的成员');
      menu.hidden = false;
      highlight(); position(next.caret);
    }
    input.addEventListener('beforeinput', () => { before = { start: input.selectionStart, end: input.selectionEnd, text: input.value }; });
    input.addEventListener('input', () => { reconcile(); draw(); }, true);
    input.addEventListener('compositionstart', () => { composing = true; close(); });
    input.addEventListener('compositionend', () => { composing = false; settled = performance.now(); draw(); });
    input.addEventListener('keyup', (e) => { if (e.key === 'Enter') settled = -Infinity; });
    for (const type of ['click', 'selectionchange', 'focus', 'scroll']) input.addEventListener(type, draw);
    input.addEventListener('blur', close);
    input.addEventListener('keydown', (e) => {
      if (composing || e.isComposing || e.keyCode === 229) {
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === 'Enter' && performance.now() - settled < 65) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (menu.hidden || !token || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (!['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape'].includes(e.key)) return;
      if (e.key === 'Tab' && !choices.length) return close();
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.key === 'Escape') { dismissed = token.key; return close(); }
      if (!choices.length) return;
      if (e.key === 'Enter' || e.key === 'Tab') choose(choices[active]);
      else { active = (active + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length; highlight(); }
    }, true);
    return { snapshot, draw, insert(member) {
      input.focus();
      choose(member, { start: input.selectionStart, end: input.selectionEnd });
    }, restore(value) { previous = input.value; ranges = [...value]; before = dismissed = null; close(); } };
  }
  window.CobotMentions = { attach };
})();
