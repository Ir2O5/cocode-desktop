'use strict';

((root) => {
  const resolutions = ['1K', '2K', '4K'];
  const ratios = ['1:1', '3:4', '4:3', '9:16'];
  const legacyRatios = ['1:1', '2:3', '3:2'];

  function knownImageModel(id) {
    const name = String(id || '').split('/').pop().toLowerCase();
    if (/^gpt-image-2(?:[.-]|$)/.test(name)) return { transport: 'images', resolutions };
    if (/^(?:gpt-image(?:-|$)|chatgpt-image(?:-|$))/.test(name)) {
      return { transport: 'images', resolutions: ['1K'], ratios: legacyRatios };
    }
    if (name === 'gemini-3.1-flash-image') return { transport: 'responses', resolutions };
    return null;
  }

  function modelConfig(model) {
    const fallback = knownImageModel(model?.id);
    if (model?.isImage === false) return null;
    const config = model?.imageOptions || fallback;
    if (!config && model?.isImage !== true) return null;
    const sizes = resolutions.filter((size) => config?.resolutions?.includes(size));
    const allowedRatios = Array.isArray(config?.ratios) ? config.ratios.filter(parseRatio) : null;
    const range = config?.frameCount;
    const frameCount = Number.isSafeInteger(range?.min) && Number.isSafeInteger(range?.max) &&
      range.min > 0 && range.max > range.min ? {
        min: range.min, max: range.max,
        default: Math.min(range.max, Math.max(range.min, Number.isSafeInteger(range.default) ? range.default : range.min))
      } : null;
    return {
      transport: config?.transport === 'images' ? 'images' : 'responses',
      resolutions: sizes.length ? sizes : resolutions,
      ratios: allowedRatios?.length ? allowedRatios : null,
      frameCount
    };
  }

  function parseRatio(value) {
    const match = /^([1-9]\d{0,2})\s*[:：]\s*([1-9]\d{0,2})$/.exec(String(value || '').trim());
    if (!match) return null;
    const width = Number(match[1]), height = Number(match[2]);
    if (Math.max(width, height) > Math.min(width, height) * 3) return null;
    return [width, height];
  }

  function normalize(config, value = {}) {
    const allowed = config.ratios;
    const parsed = parseRatio(value.aspectRatio);
    const ratio = parsed?.join(':');
    const aspectRatio = ratio && (!allowed || allowed.includes(ratio)) ? ratio : allowed?.[0] || '1:1';
    const options = {
      resolution: config.resolutions.includes(value.resolution) ? value.resolution : config.resolutions[0],
      aspectRatio
    };
    if (config.frameCount) {
      const { min, max, default: initial } = config.frameCount;
      options.frameCount = Number.isSafeInteger(value.frameCount) ? Math.max(min, Math.min(max, value.frameCount)) : initial;
    }
    return options;
  }

  function pixelSize(config, options) {
    const [w, h] = parseRatio(options.aspectRatio);
    if (config.ratios) {
      return w === h ? '1024x1024' : w > h ? '1536x1024' : '1024x1536';
    }
    // GPT Image 2: 16 px grid, 3840 px max edge, 655360–8294400 total pixels.
    const base = { '1K': 1024, '2K': 2048, '4K': 3840 }[options.resolution];
    const shortRatio = Math.min(w, h) / Math.max(w, h);
    const min = Math.ceil(Math.sqrt(655360 / shortRatio) / 16) * 16;
    const max = Math.floor(Math.sqrt(8294400 / shortRatio) / 16) * 16;
    const long = Math.max(min, Math.min(base, max));
    const lower = Math.ceil(Math.max(long / 3, 655360 / long) / 16) * 16;
    const upper = Math.floor(8294400 / long / 16) * 16;
    const short = Math.max(lower, Math.min(upper, Math.round(long * shortRatio / 16) * 16));
    return w >= h ? `${long}x${short}` : `${short}x${long}`;
  }

  const api = { resolutions, ratios, modelConfig, normalize, parseRatio, pixelSize };
  if (typeof module !== 'undefined') module.exports = api;
  else root.ImageOptions = api;
})(typeof window === 'undefined' ? null : window);
