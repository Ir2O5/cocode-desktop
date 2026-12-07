'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const COBOT_REQUEST_HEADER = 'x-cocode-cobot-request';

class CoBotRequestPacer {
  constructor({ spacing = 750, now = Date.now, wait = (ms, signal) => delay(ms, undefined, { signal }) } = {}) {
    this.spacing = spacing;
    this.now = now;
    this.wait = wait;
    this.nextAt = 0;
    this.tail = Promise.resolve();
  }

  reserve(signal) {
    const turn = this.tail.then(async () => {
      signal?.throwIfAborted();
      while (this.nextAt > this.now()) await this.wait(this.nextAt - this.now(), signal);
      signal?.throwIfAborted();
      this.nextAt = this.now() + this.spacing;
    });
    this.tail = turn.catch(() => {});
    return turn;
  }

  backOff(headers) {
    const seconds = headers.get('retry-after');
    const millis = headers.get('retry-after-ms');
    const fromSeconds = !seconds ? NaN : Number.isFinite(Number(seconds))
      ? Number(seconds) * 1000 : Date.parse(seconds) - this.now();
    const ms = Math.max(1000, Number(millis) || 0, Number.isFinite(fromSeconds) ? fromSeconds : 0);
    const cooldown = ms === 1000 && !seconds && !millis ? 30000 : ms;
    this.nextAt = Math.max(this.nextAt, this.now() + cooldown);
    return cooldown <= 90000;
  }
}

module.exports = { COBOT_REQUEST_HEADER, CoBotRequestPacer };
