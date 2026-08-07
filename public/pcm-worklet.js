/**
 * Cuts the audio graph into the frames Deepgram wants: 80ms of 16-bit mono PCM.
 *
 * The AudioContext is created at 16kHz, so the browser has already resampled by
 * the time audio reaches here. All this does is buffer 128-sample render quanta
 * up to a frame and convert float to int16.
 */

/** 80ms at 16kHz. */
const FRAME_SAMPLES = 1280;

class PcmFramer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(FRAME_SAMPLES);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(FRAME_SAMPLES - this.filled, channel.length - offset);
      this.frame.set(channel.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;

      if (this.filled === FRAME_SAMPLES) {
        const pcm = toInt16(this.frame);
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
        this.filled = 0;
      }
    }

    return true;
  }
}

function toInt16(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return pcm;
}

registerProcessor('pcm-framer', PcmFramer);
