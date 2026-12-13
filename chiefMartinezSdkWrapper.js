import * as DIDClientSDK from '@d-id/client-sdk';

import { ChatMode } from '@d-id/client-sdk';

// The D-ID SDK refuses ChatMode.DirectPlayback (and ChatMode.Off) for Expressive (V4) and
// image-based V4 agents: those only stream through V2 sessions, which need a chat-capable mode.
// Functional mode still lets us call speak() with exact text, and it does not start the
// microphone or make the agent talk on its own, so follow-up questions behave the same.
const EXPRESSIVE_MODE_ERROR = 'not supported for Expressive agents';

function isExpressiveModeError(error) {
  const message = String((error && error.message) || error || '');
  return message.indexOf(EXPRESSIVE_MODE_ERROR) !== -1;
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

  const managerOptions = (mode) => ({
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

      ...(options.callbacks || {})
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

    agentManager = await DIDClientSDK.createAgentManager(
      agentId,
      managerOptions(ChatMode.Functional)
    );
  }

  await agentManager.connect();

  return agentManager;
}

export async function speakText(agentManager, text) {
  if (!agentManager) {
    throw new Error('D-ID DirectPlayback wrapper: agentManager is required.');
  }

  const trimmed = (text || '').trim();

  if (!trimmed) {
    return;
  }

  await agentManager.speak({
    type: 'text',
    input: trimmed
  });
}
