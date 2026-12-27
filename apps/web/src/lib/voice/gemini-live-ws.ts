import {
  createSilentPcm16Base64,
  PcmMicRecorder,
  PcmPlayer,
} from "./pcm-audio";
import type { VoiceTransport, VoiceTransportConnectParams } from "./types";

const KEEPALIVE_INTERVAL_MS = 60_000;

function toGeminiSchema(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { type: "OBJECT", properties: {} };
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (Array.isArray(src.type)) {
    const nonNull = src.type.filter((item): item is string => typeof item === "string" && item !== "null");
    if (src.type.includes("null")) {
      out.nullable = true;
    }
    if (nonNull[0]) {
      out.type = nonNull[0].toUpperCase();
    }
  } else if (typeof src.type === "string") {
    out.type = src.type.toUpperCase();
  }

  if (typeof src.description === "string") {
    out.description = src.description;
  }
  if (Array.isArray(src.enum)) {
    out.enum = src.enum;
  }
  if (Array.isArray(src.required)) {
    out.required = src.required.filter((item): item is string => typeof item === "string");
  }
  if (typeof src.properties === "object" && src.properties !== null && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src.properties)) {
      props[key] = toGeminiSchema(value);
    }
    out.properties = props;
  }
  if (src.items !== undefined) {
    out.items = toGeminiSchema(src.items);
  }
  if (!out.type && out.properties) {
    out.type = "OBJECT";
  }
  return out;
}

function normalizeGeminiFunctionResponse(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { result: value };
}

async function decodeWsMessage(data: unknown): Promise<string | null> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return await data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return null;
}

export async function connectGeminiLiveWs(
  params: VoiceTransportConnectParams,
): Promise<VoiceTransport> {
  const { session, instructions, tools, callbacks } = params;
  const player = new PcmPlayer();
  let closed = false;
  let setupComplete = false;
  let muted = false;
  let turnInProgress = false;
  let userBuffer = "";
  let assistantBuffer = "";
  const cancelledToolCallIds = new Set<string>();
  const pendingNotices: string[] = [];
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let ws: WebSocket | null = null;

  const sendJson = (payload: Record<string, unknown>) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(payload));
  };

  const flushPendingNotices = () => {
    if (!setupComplete || closed || turnInProgress || pendingNotices.length === 0) {
      return;
    }
    const combined = pendingNotices.splice(0).join("\n");
    turnInProgress = true;
    sendJson({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [
              {
                text: `[Background task update] ${combined}\nPlease briefly tell the user in 1-2 short spoken sentences.`,
              },
            ],
          },
        ],
        turnComplete: true,
      },
    });
  };

  const recorder = new PcmMicRecorder((base64Pcm16) => {
    if (!setupComplete || closed) return;
    sendJson({
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: base64Pcm16,
        },
      },
    });
  });

  const flushUserBuffer = () => {
    const text = userBuffer.trim();
    userBuffer = "";
    if (text) callbacks.onUserTranscriptDone(text);
  };

  const flushAssistantBuffer = () => {
    const text = assistantBuffer.trim();
    assistantBuffer = "";
    if (text) callbacks.onAssistantTranscriptDone(text);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    recorder.stop();
    player.close();
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "client hangup");
        }
      } catch {
        // Ignore close errors.
      }
      ws = null;
    }
  };

  try {
    await recorder.start();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(session.endpointUrl);
      socket.binaryType = "arraybuffer";
      ws = socket;
      const textDecoder = new TextDecoder();
      let messageChain = Promise.resolve();
      let pendingQueuedFrames = 0;

      socket.onopen = () => {
        if (closed) {
          socket.close(1000);
          return;
        }
        const generationConfig: Record<string, unknown> = {
          responseModalities: ["AUDIO"],
        };
        if (session.voice) {
          generationConfig.speechConfig = {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: session.voice,
              },
            },
          };
        }

        const setup: Record<string, unknown> = {
          model: session.modelId.startsWith("models/")
            ? session.modelId
            : `models/${session.modelId}`,
          generationConfig,
          systemInstruction: {
            parts: [{ text: instructions }],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        };

        if (tools.length > 0) {
          setup.tools = [
            {
              functionDeclarations: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: toGeminiSchema(tool.parameters),
              })),
            },
          ];
        }

        sendJson({ setup });
      };

      const handleToolCalls = async (
        functionCalls: Array<{
          id?: string;
          name?: string;
          args?: Record<string, unknown>;
        }>,
      ) => {
        const functionResponses: Array<{
          id: string;
          name: string;
          response: Record<string, unknown>;
        }> = [];

        for (const fc of functionCalls) {
          const callId = typeof fc.id === "string" && fc.id ? fc.id : crypto.randomUUID();
          const toolName = typeof fc.name === "string" ? fc.name : "";
          if (!toolName || cancelledToolCallIds.delete(callId)) continue;
          const args =
            typeof fc.args === "object" && fc.args !== null && !Array.isArray(fc.args)
              ? fc.args
              : {};
          try {
            const result = await callbacks.onToolCall({
              toolCallId: callId,
              toolName,
              args,
            });
            if (cancelledToolCallIds.delete(callId)) continue;
            functionResponses.push({
              id: callId,
              name: toolName,
              response: normalizeGeminiFunctionResponse(
                result.result ?? { ok: result.ok },
              ),
            });
          } catch (error) {
            if (cancelledToolCallIds.delete(callId)) continue;
            const message = error instanceof Error ? error.message : String(error);
            functionResponses.push({
              id: callId,
              name: toolName,
              response: { error: message },
            });
          }
        }

        if (!closed && functionResponses.length > 0) {
          sendJson({
            toolResponse: { functionResponses },
          });
        }
      };

      const processMessage = (raw: string | null) => {
        if (closed || !raw) return;

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.setupComplete !== undefined) {
          setupComplete = true;
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }

        const toolCallCancellation = msg.toolCallCancellation as
          | { ids?: unknown[] }
          | undefined;
        if (Array.isArray(toolCallCancellation?.ids)) {
          for (const id of toolCallCancellation.ids) {
            if (typeof id === "string" && id) {
              cancelledToolCallIds.add(id);
            }
          }
        }

        const serverContent = msg.serverContent as Record<string, unknown> | undefined;
        if (serverContent) {
          if (serverContent.interrupted === true) {
            turnInProgress = false;
            player.clear();
            flushAssistantBuffer();
            flushPendingNotices();
          }

          const inputTx = serverContent.inputTranscription as
            | { text?: string }
            | undefined;
          if (typeof inputTx?.text === "string" && inputTx.text.length > 0) {
            userBuffer += inputTx.text;
            callbacks.onUserTranscriptDelta?.(userBuffer);
          }

          const outputTx = serverContent.outputTranscription as
            | { text?: string }
            | undefined;
          if (typeof outputTx?.text === "string" && outputTx.text.length > 0) {
            turnInProgress = true;
            if (userBuffer.trim()) {
              flushUserBuffer();
            }
            assistantBuffer += outputTx.text;
            callbacks.onAssistantTranscriptDelta(outputTx.text);
          }

          const modelTurn = serverContent.modelTurn as
            | { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }
            | undefined;
          if (Array.isArray(modelTurn?.parts)) {
            turnInProgress = true;
            for (const part of modelTurn.parts) {
              const mime = part.inlineData?.mimeType ?? "";
              const data = part.inlineData?.data;
              if (typeof data === "string" && mime.startsWith("audio/pcm")) {
                player.enqueue(data);
              }
            }
          }

          if (serverContent.turnComplete === true) {
            turnInProgress = false;
            flushUserBuffer();
            flushAssistantBuffer();
            flushPendingNotices();
          }
        }

        const toolCall = msg.toolCall as
          | {
              functionCalls?: Array<{
                id?: string;
                name?: string;
                args?: Record<string, unknown>;
              }>;
            }
          | undefined;
        if (Array.isArray(toolCall?.functionCalls) && toolCall.functionCalls.length > 0) {
          turnInProgress = true;
          flushUserBuffer();
          void handleToolCalls(toolCall.functionCalls);
        }

        if (msg.goAway !== undefined) {
          callbacks.onError("Gemini Live session is closing (server goAway)");
        }
      };

      socket.onmessage = (event) => {
        if (closed) return;
        const data: unknown = event.data;
        if (pendingQueuedFrames === 0 && typeof data === "string") {
          processMessage(data);
          return;
        }
        if (pendingQueuedFrames === 0 && data instanceof ArrayBuffer) {
          processMessage(textDecoder.decode(data));
          return;
        }
        pendingQueuedFrames += 1;
        messageChain = messageChain
          .then(async () => {
            if (typeof data === "string") return data;
            if (data instanceof ArrayBuffer) return textDecoder.decode(data);
            return decodeWsMessage(data);
          })
          .then((raw) => processMessage(raw))
          .catch(() => {})
          .finally(() => {
            pendingQueuedFrames = Math.max(0, pendingQueuedFrames - 1);
          });
      };

      socket.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error("Failed to connect to Gemini Live WebSocket"));
          return;
        }
        if (!closed) {
          callbacks.onError("Gemini Live WebSocket error");
        }
      };

      socket.onclose = (event) => {
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `Gemini Live WebSocket closed before setup completed (code ${event.code})`,
            ),
          );
          return;
        }
        const finalizeClose = () => {
          if (!closed) {
            flushUserBuffer();
            flushAssistantBuffer();
            cleanup();
            callbacks.onClosed?.();
          }
        };
        if (pendingQueuedFrames > 0) {
          void messageChain.finally(finalizeClose);
        } else {
          finalizeClose();
        }
      };
    });

    // Keep the WebSocket alive while muted to avoid Gemini's 120s inactivity timeout.
    keepaliveTimer = setInterval(() => {
      if (!closed && setupComplete && muted) {
        sendJson({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=16000",
              data: createSilentPcm16Base64(1600),
            },
          },
        });
      }
    }, KEEPALIVE_INTERVAL_MS);

    return {
      injectNotice(text: string) {
        if (!setupComplete || closed) return;
        pendingNotices.push(text);
        flushPendingNotices();
      },
      setMuted(nextMuted: boolean) {
        muted = nextMuted;
        recorder.setMuted(nextMuted);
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
