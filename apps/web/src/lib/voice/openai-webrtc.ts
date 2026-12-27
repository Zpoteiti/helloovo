import type { VoiceTransport, VoiceTransportConnectParams } from "./types";

const OPENAI_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") {
    return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function connectOpenAiWebRtc(
  params: VoiceTransportConnectParams,
): Promise<VoiceTransport> {
  const { session, instructions, tools, callbacks } = params;
  const pc = new RTCPeerConnection();
  const audioEl = document.createElement("audio");
  audioEl.autoplay = true;
  audioEl.setAttribute("playsinline", "");
  audioEl.style.display = "none";
  document.body.appendChild(audioEl);

  let closed = false;
  let muted = false;
  let assistantBuffer = "";
  let userBuffer = "";
  let hasActiveResponse = false;
  let responseRequested = false;
  let pendingToolCalls = 0;
  let needsResponseAfterTools = false;
  const pendingNotices: string[] = [];
  let localStream: MediaStream | null = null;
  let dataChannel: RTCDataChannel | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      dataChannel?.close();
    } catch {
      // Ignore close errors.
    }
    dataChannel = null;
    try {
      pc.close();
    } catch {
      // Ignore close errors.
    }
    if (localStream) {
      localStream.getTracks().forEach((track) => track.stop());
      localStream = null;
    }
    audioEl.srcObject = null;
    audioEl.remove();
  };

  const sendEvent = (payload: Record<string, unknown>) => {
    if (closed || !dataChannel || dataChannel.readyState !== "open") return;
    dataChannel.send(JSON.stringify(payload));
  };

  const flushAssistantBuffer = () => {
    const text = assistantBuffer.trim();
    assistantBuffer = "";
    if (text) {
      callbacks.onAssistantTranscriptDone(text);
    }
  };

  const maybeDispatchNextResponse = () => {
    if (closed || hasActiveResponse || responseRequested || pendingToolCalls > 0) {
      return;
    }
    if (pendingNotices.length > 0) {
      const combined = pendingNotices.splice(0).join("\n");
      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `[Background task update] ${combined}\nPlease briefly tell the user in 1-2 short spoken sentences.`,
            },
          ],
        },
      });
      needsResponseAfterTools = true;
    }
    if (needsResponseAfterTools) {
      needsResponseAfterTools = false;
      responseRequested = true;
      sendEvent({ type: "response.create" });
    }
  };

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    for (const track of localStream.getAudioTracks()) {
      track.enabled = !muted;
      pc.addTrack(track, localStream);
    }

    pc.ontrack = (event) => {
      if (event.streams[0]) {
        audioEl.srcObject = event.streams[0];
        void audioEl.play().catch(() => {});
      }
    };

    pc.onconnectionstatechange = () => {
      if (closed) return;
      if (pc.connectionState === "failed") {
        callbacks.onError("OpenAI Realtime WebRTC connection failed");
        cleanup();
        callbacks.onClosed?.();
      } else if (pc.connectionState === "closed") {
        cleanup();
        callbacks.onClosed?.();
      }
    };

    dataChannel = pc.createDataChannel("oai-events");

    dataChannel.onopen = () => {
      if (closed) return;
      const outputConfig: Record<string, unknown> = {
        format: { type: "audio/pcm", rate: 24000 },
      };
      if (session.voice) {
        outputConfig.voice = session.voice;
      }
      sendEvent({
        type: "session.update",
        session: {
          type: "realtime",
          model: session.modelId,
          instructions,
          output_modalities: ["audio"],
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24000 },
              transcription: { model: OPENAI_TRANSCRIPTION_MODEL },
              turn_detection: { type: "server_vad" },
            },
            output: outputConfig,
          },
          tools: tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        },
      });
    };

    dataChannel.onmessage = (event) => {
      if (closed || typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = typeof msg.type === "string" ? msg.type : "";

      if (type === "response.created") {
        hasActiveResponse = true;
        responseRequested = false;
        assistantBuffer = "";
        return;
      }

      if (type === "response.done" || type === "response.cancelled") {
        hasActiveResponse = false;
        responseRequested = false;
        flushAssistantBuffer();
        maybeDispatchNextResponse();
        return;
      }

      if (type === "conversation.item.input_audio_transcription.delta") {
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        if (delta) {
          userBuffer += delta;
          callbacks.onUserTranscriptDelta?.(userBuffer);
        }
        return;
      }

      if (type === "conversation.item.input_audio_transcription.completed") {
        const transcript =
          typeof msg.transcript === "string" ? msg.transcript.trim() : userBuffer.trim();
        userBuffer = "";
        if (transcript) {
          callbacks.onUserTranscriptDone(transcript);
        }
        return;
      }

      if (type === "response.output_audio_transcript.delta") {
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        if (delta) {
          assistantBuffer += delta;
          callbacks.onAssistantTranscriptDelta(delta);
        }
        return;
      }

      if (type === "response.output_audio_transcript.done") {
        const transcript =
          typeof msg.transcript === "string" ? msg.transcript.trim() : assistantBuffer.trim();
        assistantBuffer = "";
        if (transcript) {
          callbacks.onAssistantTranscriptDone(transcript);
        }
        return;
      }

      if (type === "response.function_call_arguments.done") {
        const callId = typeof msg.call_id === "string" ? msg.call_id : "";
        const toolName = typeof msg.name === "string" ? msg.name : "";
        const args = safeParseArgs(msg.arguments);
        if (!callId || !toolName) return;

        pendingToolCalls += 1;
        void callbacks
          .onToolCall({ toolCallId: callId, toolName, args })
          .then((toolResult) => {
            if (closed) return;
            sendEvent({
              type: "conversation.item.create",
              item: {
                type: "function_call_output",
                call_id: callId,
                output: JSON.stringify(toolResult.result ?? { ok: toolResult.ok }),
              },
            });
            if (!toolResult.endCall) {
              needsResponseAfterTools = true;
            }
          })
          .catch((error: unknown) => {
            if (closed) return;
            const message = error instanceof Error ? error.message : String(error);
            sendEvent({
              type: "conversation.item.create",
              item: {
                type: "function_call_output",
                call_id: callId,
                output: JSON.stringify({ error: message }),
              },
            });
            needsResponseAfterTools = true;
          })
          .finally(() => {
            pendingToolCalls = Math.max(0, pendingToolCalls - 1);
            maybeDispatchNextResponse();
          });
        return;
      }

      if (type === "error") {
        responseRequested = false;
        const errObj = msg.error as Record<string, unknown> | undefined;
        const message =
          typeof errObj?.message === "string"
            ? errObj.message
            : "OpenAI Realtime session error";
        callbacks.onError(message);
      }
    };

    dataChannel.onerror = () => {
      if (!closed) {
        callbacks.onError("OpenAI Realtime data channel error");
      }
    };

    dataChannel.onclose = () => {
      if (!closed) {
        cleanup();
        callbacks.onClosed?.();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (!offer.sdp) {
      throw new Error("Failed to generate WebRTC SDP offer");
    }

    const sdpResponse = await fetch(session.endpointUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.ephemeralToken}`,
        "Content-Type": "application/sdp",
      },
      body: offer.sdp,
    });

    if (!sdpResponse.ok) {
      const text = await sdpResponse.text().catch(() => "");
      throw new Error(
        `OpenAI Realtime SDP exchange failed (HTTP ${sdpResponse.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
      );
    }

    const answerSdp = await sdpResponse.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

    return {
      injectNotice(text: string) {
        if (closed) return;
        pendingNotices.push(text);
        maybeDispatchNextResponse();
      },
      setMuted(nextMuted: boolean) {
        muted = nextMuted;
        if (!localStream) return;
        for (const track of localStream.getAudioTracks()) {
          track.enabled = !muted;
        }
      },
      close() {
        cleanup();
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
