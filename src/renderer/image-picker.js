'use strict';

((root) => {
  const choices = root.ImageOptions;
  const tr = (...args) => root.I18N.t(...args);

  function create({ config, value, prices, change }) {
    const { h } = root.UI;
    let current = choices.normalize(config, value);
    let custom = !config.ratios && (value?.custom === true || !choices.ratios.includes(current.aspectRatio));
    const panel = h('div.image-picker');
    const picks = (items, label, update, className) => h(`div.segmented.${className}`, {
      role: 'group', 'aria-label': label
    }, items.map((id) => h('button', {
      type: 'button', 'data-value': id,
      text: id === 'custom' ? tr('自定义') : id.replaceAll(':', '∶'),
      onclick: () => update(id)
    })));
    const formatPrice = (n) => `¥${Number(n.toFixed(4))}`;
    const price = h('span.image-price', { 'aria-live': 'polite' });
    const draw = (group, value) => group.querySelectorAll('button').forEach((button) => {
      const selected = button.dataset.value === value;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const publish = () => {
      const unitPrice = prices?.[current.resolution];
      price.textContent = Number.isFinite(unitPrice) ? tr('{0} / 张', [formatPrice(unitPrice)]) : '';
      change?.({ ...current, custom });
    };
    const res = picks(choices.resolutions, tr('分辨率'), (resolution) => {
      current.resolution = resolution;
      draw(res, resolution);
      publish();
    }, 'image-resolution-seg');
    for (const button of res.children) button.disabled = !config.resolutions.includes(button.dataset.value);
    if (prices) for (const button of res.children) {
      const cost = prices[button.dataset.value];
      if (Number.isFinite(cost)) button.title = tr('{0} / 张', [formatPrice(cost)]);
    }

    const width = h('input.text-input', { type: 'text', inputmode: 'numeric', maxlength: '3', 'aria-label': tr('比例宽度') });
    const height = h('input.text-input', { type: 'text', inputmode: 'numeric', maxlength: '3', 'aria-label': tr('比例高度') });
    const hint = h('span.image-ratio-hint', { 'aria-live': 'polite' });
    const customFields = h('div.image-picker-fold', null, h('div.image-picker-fold-inner', null,
      h('div.image-custom-fields', null, width, h('span', { text: '：', 'aria-hidden': 'true' }), height, hint)));
    const pickRatio = picks(config.ratios || [...choices.ratios, 'custom'],
      tr('宽高比'), (ratio) => {
        if (ratio === 'custom') {
          custom = !custom;
          if (custom) {
            fill();
          } else if (!choices.ratios.includes(current.aspectRatio)) current.aspectRatio = '1:1';
        } else {
          custom = false;
          current.aspectRatio = ratio;
          fill();
        }
        syncRatio();
        if (custom) {
          width.focus({ preventScroll: true });
          width.select();
        }
        publish();
      }, 'image-ratio-seg');
    function fill() {
      [width.value, height.value] = current.aspectRatio.split(':');
      for (const field of [width, height]) field.removeAttribute('aria-invalid');
      hint.textContent = tr('宽 : 高');
    }
    function syncRatio() {
      draw(pickRatio, custom ? 'custom' : current.aspectRatio);
      customFields.classList.toggle('open', custom);
      customFields.inert = !custom;
      pickRatio.querySelector('[data-value="custom"]')?.setAttribute('aria-expanded', String(custom));
    }
    function updateRatio() {
      const ratio = choices.parseRatio(`${width.value}:${height.value}`);
      for (const field of [width, height]) field.setAttribute('aria-invalid', String(!ratio));
      hint.textContent = ratio ? tr('宽 : 高') : tr('请输入 1–999 的整数，最长边不超过短边 3 倍');
      if (ratio) {
        current.aspectRatio = ratio.join(':');
        publish();
      }
    }
    for (const field of [width, height]) {
      field.addEventListener('input', updateRatio);
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          updateRatio();
          if (field.getAttribute('aria-invalid') === 'false') field.blur();
        }
      });
    }
    panel.append(
      h('div.menu-header.image-picker-title', null, h('span', { text: tr('分辨率') }), price),
      res,
      h('div.menu-header.image-picker-subtitle', { text: tr('宽高比') }),
      pickRatio, customFields
    );
    if (config.frameCount) {
      const { min, max } = config.frameCount;
      const field = h('input.text-input.image-frame-count', {
        type: 'number', min, max, step: 1, value: current.frameCount, 'aria-label': tr('帧数')
      });
      field.addEventListener('input', () => {
        const n = field.valueAsNumber;
        const valid = Number.isSafeInteger(n) && n >= min && n <= max;
        field.setAttribute('aria-invalid', String(!valid));
        if (valid) {
          current.frameCount = n;
          publish();
        }
      });
      field.addEventListener('change', () => {
        field.value = current.frameCount;
        field.setAttribute('aria-invalid', 'false');
      });
      panel.append(h('label.image-frame-row', null, h('span', { text: tr('帧数') }),
        h('span.image-frame-range', { text: `${min}–${max}` }), field, h('span', { text: tr('帧') })));
    }
    fill();
    syncRatio();
    draw(res, current.resolution);
    const initialPrice = prices?.[current.resolution];
    if (Number.isFinite(initialPrice)) price.textContent = tr('{0} / 张', [formatPrice(initialPrice)]);
    return panel;
  }

  // Both layouts live in the grid so the popover remains anchored and grows
  // around the controls; inactive controls leave the keyboard tab order.
  function showImage(text, image, on) {
    for (const [node, visible] of [[text, !on], [image, on]]) {
      node.classList.toggle('open', visible);
      node.inert = !visible;
    }
  }

  root.ImagePicker = { create, showImage };
})(window);
