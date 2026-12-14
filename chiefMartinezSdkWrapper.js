import * as DIDClientSDK from '@d-id/client-sdk';

import { ChatMode, AgentActivityState } from '@d-id/client-sdk';

// The D-ID SDK refuses ChatMode.DirectPlayback (and ChatMode.Off) for Expressive (V4) and
// image-based V4 agents: those only stream through V2 sessions, which need a chat-capable mode.
// Functional mode still lets us call speak() with exact text, and it does not start the
// microphone.
const EXPRESSIVE_MODE_ERROR = 'not supported for Expressive agents';

// Timeouts for one V4 speak() call.
const IDLE_WAIT_MS = 10000; // wait for anything already playing to stop before speaking
const START_WAIT_MS = 15000; // wait for our speech to start
const MAX_SPEECH_MS = 90000; // wait for our speech to finish

function isExpressiveModeError(error) {
  const message = String((error && error.message) || error || '');
  return message.indexOf(EXPRESSIVE_MODE_ERROR) !== -1;
}

// Tracks what a V4 agent is doing, and stops speech that the app did not ask for.
// A V4 session's server side can greet on its own when it connects (the agent's greeting
// in D-ID Studio). The interview controls every line the interviewer says, so that
// unrequested greeting is interrupted.
function createActivityTracker() {
  let state = AgentActivityState.Idle;
  let ownSpeechActive = false;
  let manager = null;
  const listeners = new Set();

  function interruptUnrequested() {
    if (ownSpeechActive || !manager || state !== AgentActivityState.Talking) return;
    console.log('[FireLine Prep] Interrupting speech the app did not request (agent greeting)');
    try {
      manager.interrupt({ type: 'click' });
    } catch (error) {
      console.warn('[FireLine Prep] Could not interrupt agent speech', error);
    }
  }

  return {
    attach(agentManager) {
      manager = agentManager;
      interruptUnrequested();
    },
    onState(next) {
      state = next;
      interruptUnrequested();
      listeners.forEach((listener) => listener(next));
    },
    get state() {
      return state;
    },
    set ownSpeechActive(value) {
      ownSpeechActive = value;
    },
    waitFor(predicate, timeoutMs) {
      if (predicate(state)) return Promise.resolve(true);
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
    }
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

  try {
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

    const activity = createActivityTracker();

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

  // Let any interrupted greeting finish stopping so our line is not queued behind it.
  await activity.waitFor(isIdle, IDLE_WAIT_MS);

  activity.ownSpeechActive = true;
  try {
    await agentManager.speak({
      type: 'text',
      input: text
    });

    const started = await activity.waitFor((state) => !isIdle(state), START_WAIT_MS);
    if (!started) {
      console.warn('[FireLine Prep] V4 speech did not start within ' + START_WAIT_MS + 'ms');
      return;
    }

    const finished = await activity.waitFor(isIdle, MAX_SPEECH_MS);
    if (!finished) {
      console.warn('[FireLine Prep] V4 speech did not finish within ' + MAX_SPEECH_MS + 'ms');
    }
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
