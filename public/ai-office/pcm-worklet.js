// Gemini Live needs 16kHz mono 16-bit PCM input. The browser's mic almost
// always arrives at 44.1kHz or 48kHz, so this worklet linearly resamples
// down to 16kHz, converts to Int16, and posts ~100ms chunks to the main
// thread — small enough for low latency, large enough not to flood postMessage.
class PCMDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.inputRate = sampleRate; // AudioWorkletGlobalScope sampleRate
    this.targetRate = 16000;
    this.ratio = this.inputRate / this.targetRate;
    this.buffer = [];
    this.chunkSamples = Math.round(this.targetRate * 0.1); // ~100ms
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    // Linear-interpolation downsample, accumulated across process() calls.
    for (let i = 0; i < channel.length; i += this.ratio) {
      const idx = Math.floor(i);
      const frac = i - idx;
      const a = channel[idx] ?? 0;
      const b = channel[idx + 1] ?? a;
      this.buffer.push(a + (b - a) * frac);
    }
    while (this.buffer.length >= this.chunkSamples) {
      const slice = this.buffer.splice(0, this.chunkSamples);
      const pcm16 = new Int16Array(slice.length);
      for (let i = 0; i < slice.length; i++) {
        const s = Math.max(-1, Math.min(1, slice[i]));
        pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    }
    return true;
  }
}
registerProcessor("pcm-downsampler", PCMDownsampler);
