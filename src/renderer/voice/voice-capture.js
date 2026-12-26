'use strict';

class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // Five blocks give an exact 200 ms cloud packet. At 80 ms the first
    // complete packet was not available until the third block (240 ms).
    this.size = Math.round(sampleRate * (options?.processorOptions?.cloudTakeover ? .04 : .08));
    this.frame = new Float32Array(this.size);
    this.used = 0;
    this.stopped = false;
    this.port.onmessage = ({ data }) => {
      if (data !== 'stop' || this.stopped) return;
      this.stopped = true;
      this.flush();
      this.port.postMessage({ stopped: true });
    };
  }

  flush() {
    if (!this.used) return;
    const samples = this.frame.subarray(0, this.used);
    this.port.postMessage({ samples }, [samples.buffer]);
    this.frame = new Float32Array(this.size);
    this.used = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    const samples = inputs[0]?.[0];
    for (let offset = 0; offset < (samples?.length || 0);) {
      const length = Math.min(this.size - this.used, samples.length - offset);
      this.frame.set(samples.subarray(offset, offset + length), this.used);
      this.used += length;
      offset += length;
      if (this.used === this.size) this.flush();
    }
    return true;
  }
}

registerProcessor('cocode-voice-capture', VoiceCapture);
