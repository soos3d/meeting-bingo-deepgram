/**
 * Getting audio out of the browser, and the two sounds the card makes.
 *
 * Both capture modes share one path — microphone or sample file, the audio ends
 * up in the same AudioWorklet — so `npm run demo` exercises exactly what a real
 * meeting would.
 */

const SAMPLE_RATE = 16000;

/**
 * Start capturing. `source` is 'mic' or a URL to an audio file.
 * Returns a handle whose `stop()` releases the microphone and the context.
 */
export async function startCapture(source, { onFrame, onEnded }) {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  await context.audioWorklet.addModule('/pcm-worklet.js');

  const framer = new AudioWorkletNode(context, 'pcm-framer', { numberOfOutputs: 1 });
  framer.port.onmessage = (event) => onFrame(event.data);

  // A worklet only runs while it is connected to the destination. Muting the
  // branch keeps the microphone from echoing back through the speakers.
  const mute = new GainNode(context, { gain: 0 });
  framer.connect(mute).connect(context.destination);

  const input =
    source === 'mic'
      ? await connectMicrophone(context)
      : await connectSampleFile(context, source, onEnded);

  input.node.connect(framer);
  await context.resume();

  return {
    context,
    async stop() {
      input.release();
      framer.port.onmessage = null;
      framer.disconnect();
      await context.close();
    },
  };
}

async function connectMicrophone(context) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  return {
    node: new MediaStreamAudioSourceNode(context, { mediaStream: stream }),
    release: () => stream.getTracks().forEach((track) => track.stop()),
  };
}

async function connectSampleFile(context, url, onEnded) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `No sample audio at ${url}. Record one, or see "Demo mode" in the README.`,
    );
  }

  const decoded = await context.decodeAudioData(await response.arrayBuffer());
  const player = new AudioBufferSourceNode(context, { buffer: decoded });

  // Audible as well as analysed, so the demo is something you watch and hear.
  player.connect(context.destination);
  player.onended = () => onEnded?.();
  player.start();

  return { node: player, release: () => player.stop() };
}

/**
 * Sounds, synthesized. No asset files, so nothing to load and nothing to host.
 */
export function createSounds() {
  let context = null;

  const ensure = () => {
    if (!context) context = new AudioContext();
    if (context.state === 'suspended') context.resume();
    return context;
  };

  return {
    /** Call once from a click so the browser lets us make noise later. */
    unlock: ensure,

    /** The stamp: a short wooden knock. */
    thunk() {
      const ctx = ensure();
      const now = ctx.currentTime;

      const body = new OscillatorNode(ctx, { type: 'triangle', frequency: 180 });
      const bodyGain = new GainNode(ctx, { gain: 0 });
      body.frequency.exponentialRampToValueAtTime(70, now + 0.09);
      bodyGain.gain.setValueAtTime(0.35, now);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      body.connect(bodyGain).connect(ctx.destination);
      body.start(now);
      body.stop(now + 0.15);

      const click = new BiquadFilterNode(ctx, { type: 'bandpass', frequency: 2400, Q: 1.4 });
      const clickGain = new GainNode(ctx, { gain: 0.14 });
      clickGain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      noiseBurst(ctx, 0.05).connect(click).connect(clickGain).connect(ctx.destination);
    },

    /** The win: four notes, up. */
    fanfare() {
      const ctx = ensure();
      const now = ctx.currentTime;

      [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
        const at = now + index * 0.11;
        const note = new OscillatorNode(ctx, { type: 'square', frequency });
        const gain = new GainNode(ctx, { gain: 0 });
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.09, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.4);
        note.connect(gain).connect(ctx.destination);
        note.start(at);
        note.stop(at + 0.42);
      });
    },
  };
}

function noiseBurst(context, seconds) {
  const length = Math.floor(context.sampleRate * seconds);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) {
    data[i] = (Math.random() * 2 - 1) * (1 - i / length);
  }

  const source = new AudioBufferSourceNode(context, { buffer });
  source.start();
  return source;
}
