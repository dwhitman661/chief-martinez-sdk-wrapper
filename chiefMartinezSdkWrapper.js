import * as DIDClientSDK from '@d-id/client-sdk';

import { ChatMode, AgentActivityState } from '@d-id/client-sdk';

// The D-ID SDK refuses ChatMode.DirectPlayback (and ChatMode.Off) for Expressive (V4) and
// image-based V4 agents: those only stream through V2 sessions, which need a chat-capable mode.
// Functional mode still lets us call speak() with exact text, and it does not start the
// microphone.
const EXPRESSIVE_MODE_ERROR = 'not supported for Expressive agents';

// Timeouts for one V4 speak() call.
const IDLE_WAIT_MS = 2500; // at most this long for an interrupted greeting to stop
const START_WAIT_MS = 15000; // wait for our speech to start
const SILENCE_END_MS = 1200; // this much silence after speech means the line is over
const SILENCE_PEAK = 4; // audio peak (0-128) below which a sample counts as silence
const MS_PER_WORD_CAP = 650; // hard cap on speech length: words * this + CAP_EXTRA_MS
const CAP_EXTRA_MS = 5000;

function isExpressiveModeError(error) {
  const message = String((error && error.message) || error || '');
  return message.indexOf(EXPRESSIVE_MODE_ERROR) !== -1;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Tracks what a V4 agent is doing, and stops speech that the app did not ask for.
// A V4 session's server side can greet on its own when it connects (the agent's greeting
// in D-ID Studio). The interview controls every line the interviewer says, so that
// unrequested greeting is interrupted.
//
// D-ID reports TALKING when a video starts, but only reports IDLE at the end of a
// conversational turn, which a speak() call may never send. So the end of speech is also
// detected from the stream's audio going quiet, with a length cap as a last resort.
function createActivityTracker() {
  let state = AgentActivityState.Idle;
  let ownSpeechActive = false;
  let unrequestedSpeech = false;
  let manager = null;
  let stream = null;
  const listeners = new Set();

  function notify() {
    listeners.forEach((listener) => listener(state));
  }

  function interruptUnrequested() {
    if (ownSpeechActive || !manager || state !== AgentActivityState.Talking) return;
    unrequestedSpeech = true;
    console.log('[FireLine Prep] Interrupting speech the app did not request (agent greeting)');
    try {
      manager.interrupt({ type: 'click' });
    } catch (error) {
      console.warn('[FireLine Prep] Could not interrupt agent speech', error);
    }
  }

  // Resolves with true once the stream's audio has been loud and then quiet for
  // SILENCE_END_MS, or false if audio cannot be measured. `heard` starts as true when
  // speech is already known to be playing.
  function waitForAudioEnd(isCancelled, onHeard) {
    return new Promise((resolve) => {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      const tracks = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
      if (!AudioContextClass || !tracks.some((track) => track.readyState === 'live')) {
        resolve(false);
        return;
      }
      let context;
      let source;
      let analyser;
      let timer;
      try {
        context = new AudioContextClass();
        source = context.createMediaStreamSource(new MediaStream(tracks));
        analyser = context.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        if (context.state === 'suspended' && typeof context.resume === 'function') {
          context.resume().catch(() => {});
        }
      } catch (error) {
        resolve(false);
        return;
      }
      const samples = new Uint8Array(analyser.fftSize);
      let heard = false;
      let quietSince = 0;
      function done(result) {
        clearInterval(timer);
        try { source.disconnect(); } catch (_) {}
        try { analyser.disconnect(); } catch (_) {}
        try { context.close().catch(() => {}); } catch (_) {}
        resolve(result);
      }
      timer = setInterval(() => {
        if (isCancelled()) { done(true); return; }
        if (context.state !== 'running') { quietSince = 0; return; }
        analyser.getByteTimeDomainData(samples);
        let peak = 0;
        for (let i = 0; i < samples.length; i++) {
          peak = Math.max(peak, Math.abs(samples[i] - 128));
        }
        if (peak >= SILENCE_PEAK) {
          if (!heard) { heard = true; onHeard(); }
          quietSince = 0;
          return;
        }
        if (!heard) return;
        if (!quietSince) quietSince = Date.now();
        else if (Date.now() - quietSince >= SILENCE_END_MS) done(true);
      }, 100);
    });
  }

  return {
    attach(agentManager) {
      manager = agentManager;
      interruptUnrequested();
    },
    setStream(value) {
      stream = value;
    },
    onState(next) {
      state = next;
      if (next === AgentActivityState.Idle) unrequestedSpeech = false;
      interruptUnrequested();
      notify();
    },
    get state() {
      return state;
    },
    get unrequestedSpeech() {
      return unrequestedSpeech;
    },
    clearUnrequested() {
      unrequestedSpeech = false;
    },
    set ownSpeechActive(value) {
      ownSpeechActive = value;
    },
    waitFor(predicate, timeoutMs, onlyFutureStates = false) {
      if (!onlyFutureStates && predicate(state)) return Promise.resolve(true);
      return new Promise((resolve) => {
        const listener = (next) => {
          if (!predicate(next)) return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve(true);
        };
        const timer = setTimeout(() => {
          listeners.delete(listener);
          resolve(false);
        }, timeoutMs);
        listeners.add(listener);
      });
    },
    waitForAudioEnd
  };
}

export async function createDirectPlaybackAgent(
  agentId,
  clientKey,
  videoElement,
  options = {}
) {
  if (!agentId || !clientKey) {
    throw new Error('D-ID DirectPlayback wrapper: agentId and clientKey are required.');
  }

  if (!(videoElement instanceof HTMLVideoElement)) {
    throw new Error('D-ID DirectPlayback wrapper: videoElement must be an HTMLVideoElement.');
  }

  const streamOptions = options.streamOptions || {};
  const userCallbacks = options.callbacks || {};
  let activity = null;

  const managerOptions = (mode, extraCallbacks = {}) => ({
    auth: {
      type: 'key',
      clientKey: clientKey
    },

    mode,

    streamOptions,

    callbacks: {
      onSrcObjectReady(value) {
        console.log('[FireLine Prep] D-ID onSrcObjectReady fired');

        videoElement.srcObject = value;
        if (activity) activity.setStream(value);

        console.log('[FireLine Prep] Chief video stream attached');

        videoElement.play().catch(() => {
          console.warn(
            'D-ID DirectPlayback wrapper: video playback was blocked by the browser.'
          );
        });
      },

      ...userCallbacks,

      ...extraCallbacks
    }
  });

  let agentManager;

  // Once an agent is known to be Expressive (V4), skip the DirectPlayback attempt next time:
  // it costs an extra round trip to D-ID before every connection.
  const expressiveKey = 'fireline-expressive-agent:' + agentId;
  let knownExpressive = false;
  try { knownExpressive = !options.mode && window.localStorage.getItem(expressiveKey) === '1'; } catch (_) {}

  try {
    if (knownExpressive) {
      throw new Error('Known Expressive agent: ' + EXPRESSIVE_MODE_ERROR);
    }
    // Talks (V2) and Clips (V3) agents keep the original DirectPlayback behaviour.
    agentManager = await DIDClientSDK.createAgentManager(
      agentId,
      managerOptions(options.mode || ChatMode.DirectPlayback)
    );
  } catch (error) {
    if (options.mode || !isExpressiveModeError(error)) {
      throw error;
    }

    console.log('[FireLine Prep] Expressive (V4) agent detected; using Functional mode for speak()');
    try { window.localStorage.setItem(expressiveKey, '1'); } catch (_) {}

    activity = createActivityTracker();

    agentManager = await DIDClientSDK.createAgentManager(
      agentId,
      managerOptions(ChatMode.Functional, {
        onAgentActivityStateChange(state) {
          activity.onState(state);
          if (typeof userCallbacks.onAgentActivityStateChange === 'function') {
            userCallbacks.onAgentActivityStateChange(state);
          }
        }
      })
    );

    // speakText() uses this to resolve only once a V4 agent has finished speaking.
    agentManager.__firelineActivity = activity;
    agentManager.__firelineWaitsForSpeechEnd = true;
    activity.attach(agentManager);
  }

  await agentManager.connect();

  return agentManager;
}

async function speakExpressive(agentManager, activity, text) {
  const isIdle = (state) => state === AgentActivityState.Idle;
  const isTalking = (state) => state === AgentActivityState.Talking;
  const startedAt = Date.now();

  // An interrupted greeting may never report IDLE; give it a short moment, then go ahead.
  if (activity.unrequestedSpeech || !isIdle(activity.state)) {
    await activity.waitFor(isIdle, IDLE_WAIT_MS);
    activity.clearUnrequested();
  }

  activity.ownSpeechActive = true;
  try {
    const words = text.split(/\s+/).filter(Boolean).length;
    const capMs = words * MS_PER_WORD_CAP + CAP_EXTRA_MS;
    let finished = false;
    let audioHeard = false;
    const isFinished = () => finished;

    // Start listening before speaking so the first syllable is caught.
    let markHeard;
    const heardPromise = new Promise((resolve) => { markHeard = resolve; });
    const audioEnd = activity.waitForAudioEnd(isFinished, () => {
      audioHeard = true;
      markHeard(true);
    });

    await agentManager.speak({
      type: 'text',
      input: text
    });

    const started = await Promise.race([
      activity.waitFor(isTalking, START_WAIT_MS),
      heardPromise,
      delay(START_WAIT_MS).then(() => false)
    ]);
    if (!started) {
      finished = true;
      console.warn('[FireLine Prep] V4 speech did not start within ' + START_WAIT_MS + 'ms');
      return;
    }
    console.log('[FireLine Prep] V4 speech started after ' + (Date.now() - startedAt) + 'ms');

    // Done at whichever comes first: D-ID reports IDLE, the audio goes quiet, or the cap.
    const idleAfterTalk = activity.waitFor(isIdle, capMs, true).then((ok) => ok && 'idle event');
    const audioDone = audioEnd.then((measured) => (measured ? 'audio silence' : new Promise(() => {})));
    const how = await Promise.race([
      idleAfterTalk.then((reason) => reason || new Promise(() => {})),
      audioDone,
      delay(capMs).then(() => 'length cap')
    ]);
    finished = true;
    console.log('[FireLine Prep] V4 speech finished (' + how + ', audio heard: ' + audioHeard +
      ') after ' + (Date.now() - startedAt) + 'ms');
  } finally {
    activity.ownSpeechActive = false;
  }
}

export async function speakText(agentManager, text) {
  if (!agentManager) {
    throw new Error('D-ID DirectPlayback wrapper: agentManager is required.');
  }

  const trimmed = (text || '').trim();

  if (!trimmed) {
    return;
  }

  const activity = agentManager.__firelineActivity;

  if (activity) {
    // Expressive (V4): resolves once the agent has finished saying this text.
    await speakExpressive(agentManager, activity, trimmed);
    return;
  }

  // Talks (V2) / Clips (V3): resolves once D-ID accepts the request, as before.
  await agentManager.speak({
    type: 'text',
    input: trimmed
  });
}
