'use strict';

/*
 * The menu-bar mark. Template images only carry coverage, so the shape is the
 * CoCode "C": a thick round-cap arc with a centred dot once something is unread.
 * Drawing is supersampled and box-filtered; a small dot rasterised at 1x was the
 * blurry speck this replaces.
 */

const LOGICAL_SIZE = 18;
const SCALE = 2;
const SUPERSAMPLE = 4;

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Coverage of a signed distance, in supersampled pixels. */
function edge(distance) {
  return clamp01(0.5 - distance);
}

/**
 * Alpha mask of the mark at `LOGICAL_SIZE * SCALE` pixels.
 * @param {boolean} unread draw the dot inside the C
 * @returns {{ size: number, alpha: Float32Array }}
 */
function macTrayAlpha(unread) {
  const size = LOGICAL_SIZE * SCALE;
  const n = size * SUPERSAMPLE;
  const hi = new Float32Array(n * n);
  const center = n / 2;
  const radius = n * 0.334;
  const stroke = n * 0.122;
  const half = stroke / 2;
  // The logo opens to the right; roughly 37° above and below the horizontal.
  const gap = (37 * Math.PI) / 180;
  const capX = Math.cos(gap) * radius;
  const capY = Math.sin(gap) * radius;
  const dotRadius = unread ? n * 0.084 : 0;

  for (let y = 0; y < n; y++) {
    const dy = y + 0.5 - center;
    for (let x = 0; x < n; x++) {
      const dx = x + 0.5 - center;
      const len = Math.hypot(dx, dy);
      let alpha;
      if (Math.abs(Math.atan2(dy, dx)) >= gap) {
        alpha = edge(Math.abs(len - radius) - half);
      } else {
        // Inside the mouth: only the two rounded caps reach into this sector.
        alpha = edge(Math.min(
          Math.hypot(dx - capX, dy - capY) - half,
          Math.hypot(dx - capX, dy + capY) - half
        ));
      }
      if (dotRadius) alpha = Math.max(alpha, edge(len - dotRadius));
      hi[y * n + x] = alpha;
    }
  }

  const alpha = new Float32Array(size * size);
  const area = SUPERSAMPLE * SUPERSAMPLE;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        const row = (y * SUPERSAMPLE + sy) * n + x * SUPERSAMPLE;
        for (let sx = 0; sx < SUPERSAMPLE; sx++) sum += hi[row + sx];
      }
      alpha[y * size + x] = sum / area;
    }
  }
  return { size, alpha };
}

/** macOS template image: black pixels, alpha carries the shape. */
function macTrayIcon(nativeImage, unread) {
  const { size, alpha } = macTrayAlpha(Boolean(unread));
  const bitmap = Buffer.alloc(size * size * 4);
  for (let i = 0; i < alpha.length; i++) {
    bitmap[i * 4 + 3] = Math.round(alpha[i] * 255);
  }
  const image = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: SCALE });
  image.setTemplateImage(true);
  return image;
}

module.exports = { macTrayAlpha, macTrayIcon, LOGICAL_SIZE, SCALE };
