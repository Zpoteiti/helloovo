import type {
  AskQuestionPrompt,
  AskQuestionStatus,
  ToolCallRecord,
} from "../../lib/types";
import type { MessageSegment, WorkStep } from "./WorkSegmentGroup";

function mergeToolCallLists(
  base: ToolCallRecord[],
  incoming: ToolCallRecord[],
): ToolCallRecord[] {
  if (incoming.length === 0) return base;
  const out = [...base];
  const indexById = new Map<string, number>();
  for (let i = 0; i < out.length; i += 1) {
    indexById.set(out[i]!.toolCallId, i);
  }
  for (const call of incoming) {
    const existingIdx = indexById.get(call.toolCallId);
    if (existingIdx === undefined) {
      indexById.set(call.toolCallId, out.length);
      out.push(call);
    } else {
      const prev = out[existingIdx]!;
      out[existingIdx] = {
        ...prev,
        ...call,
        summary: call.summary ?? prev.summary,
        images: call.images?.length ? call.images : prev.images,
        todos: call.todos ?? prev.todos,
        askQuestion: call.askQuestion ?? prev.askQuestion,
      };
    }
  }
  return out;
}

export function isVisibleWorkToolCall(call: ToolCallRecord): boolean {
  if (call.toolName === "todowrite") {
    return call.ok === false || call.status === "error";
  }
  if (call.toolName === "ask_question") {
    return !call.askQuestion && call.status === "error";
  }
  return true;
}

function ensureTrailingWorkStep(
  segments: MessageSegment[],
  stepKey: string,
  startedAt?: string | null,
  forceNewStep = false,
): { segments: MessageSegment[]; workIdx: number; stepIdx: number } {
  const next = [...segments];
  const last = next[next.length - 1];
  if (last && last.kind === "work") {
    const steps = [...last.steps];
    const lastStep = steps[steps.length - 1];
    if (forceNewStep || !lastStep) {
      steps.push({ key: stepKey, thinking: "", toolCalls: [], startedAt });
    }
    next[next.length - 1] = { ...last, steps };
    return { segments: next, workIdx: next.length - 1, stepIdx: steps.length - 1 };
  }
  next.push({
    kind: "work",
    key: `work-${stepKey}`,
    steps: [{ key: stepKey, thinking: "", toolCalls: [], startedAt }],
  });
  return { segments: next, workIdx: next.length - 1, stepIdx: 0 };
}

function appendOpenArtifacts(
  segments: MessageSegment[],
  toolCalls: readonly ToolCallRecord[],
  keyPrefix: string,
): MessageSegment[] {
  let next = segments;
  for (const call of toolCalls) {
    if (call.toolName === "ask_question" && call.askQuestion) {
      const segKey = `ask-${call.toolCallId || keyPrefix}`;
      const existingIdx = next.findIndex(
        (seg) => seg.kind === "ask_question" && seg.call.toolCallId === call.toolCallId,
      );
      if (existingIdx >= 0) {
        const copy = [...next];
        copy[existingIdx] = { kind: "ask_question", key: segKey, call };
        next = copy;
      } else {
        next = [...next, { kind: "ask_question", key: segKey, call }];
      }
    }
    if (call.images && call.images.length > 0) {
      const segKey = `img-${call.toolCallId || keyPrefix}`;
      const existingIdx = next.findIndex((seg) => seg.kind === "images" && seg.key === segKey);
      if (existingIdx >= 0) {
        const copy = [...next];
        copy[existingIdx] = { kind: "images", key: segKey, images: call.images };
        next = copy;
      } else {
        next = [...next, { kind: "images", key: segKey, images: call.images }];
      }
    }
  }
  return next;
}

export function appendPersistedStepToSegments(
  segments: MessageSegment[],
  input: {
    key: string;
    thinking: string;
    toolCalls: ToolCallRecord[];
    content: string;
    timestamp?: string | null;
  },
): MessageSegment[] {
  let next = segments;
  const visibleCalls = input.toolCalls.filter(isVisibleWorkToolCall);
  const hasThinking = input.thinking.trim().length > 0;

  if (hasThinking || visibleCalls.length > 0) {
    const target = ensureTrailingWorkStep(next, input.key, input.timestamp, true);
    next = target.segments;
    const work = next[target.workIdx] as Extract<MessageSegment, { kind: "work" }>;
    const steps = [...work.steps];
    const step = steps[target.stepIdx]!;
    steps[target.stepIdx] = {
      ...step,
      thinking: input.thinking,
      toolCalls: mergeToolCallLists(step.toolCalls, visibleCalls),
    };
    next[target.workIdx] = { ...work, steps };
  }

  next = appendOpenArtifacts(next, input.toolCalls, input.key);

  if (input.content.trim().length > 0) {
    next = [...next, { kind: "text", key: `text-${input.key}`, content: input.content }];
  }
  return next;
}

export interface LiveRunState {
  runId: string;
  content: string;
  thinking: string;
  toolCalls: ToolCallRecord[];
  segments: MessageSegment[];
  pendingStepBoundary: boolean;
  error: { code?: string; message?: string } | null;
  failed: boolean;
  status: string;
  startedAt: string;
  thinkingActive: boolean;
}

export function createInitialLiveRun(
  runId: string,
  startedAt = new Date().toISOString(),
): LiveRunState {
  return {
    runId,
    content: "",
    thinking: "",
    toolCalls: [],
    segments: [],
    pendingStepBoundary: true,
    error: null,
    failed: false,
    status: "running",
    startedAt,
    thinkingActive: true,
  };
}

function updateToolCallInSegments(
  segments: MessageSegment[],
  call: ToolCallRecord,
  options: { createIfMissing: boolean; stepKey: string; startedAt: string; forceNewStep: boolean },
): { segments: MessageSegment[]; createdStep: boolean } {
  let found = false;
  const mapped = segments.map((seg) => {
    if (seg.kind !== "work") return seg;
    let changed = false;
    const steps = seg.steps.map((step) => {
      if (!step.toolCalls.some((item) => item.toolCallId === call.toolCallId)) {
        return step;
      }
      found = true;
      changed = true;
      return {
        ...step,
        toolCalls: step.toolCalls.map((item) =>
          item.toolCallId === call.toolCallId ? { ...item, ...call } : item,
        ),
      };
    });
    return changed ? { ...seg, steps } : seg;
  });
  if (found || !options.createIfMissing) {
    return { segments: mapped, createdStep: false };
  }
  const target = ensureTrailingWorkStep(
    mapped,
    options.stepKey,
    options.startedAt,
    options.forceNewStep,
  );
  const work = target.segments[target.workIdx] as Extract<MessageSegment, { kind: "work" }>;
  const steps = [...work.steps];
  const step = steps[target.stepIdx]!;
  steps[target.stepIdx] = {
    ...step,
    toolCalls: mergeToolCallLists(step.toolCalls, [call]),
  };
  target.segments[target.workIdx] = { ...work, steps };
  return { segments: target.segments, createdStep: true };
}

function updateToolCallStatusInSegments(
  segments: MessageSegment[],
  matcher: (call: ToolCallRecord) => boolean,
  updater: (call: ToolCallRecord) => ToolCallRecord,
): MessageSegment[] {
  return segments.map((seg) => {
    if (seg.kind !== "work") return seg;
    let changed = false;
    const steps = seg.steps.map((step) => {
      let stepChanged = false;
      const toolCalls = step.toolCalls.map((item) => {
        if (!matcher(item)) return item;
        stepChanged = true;
        changed = true;
        return updater(item);
      });
      return stepChanged ? { ...step, toolCalls } : step;
    });
    return changed ? { ...seg, steps } : seg;
  });
}

function nextSegKey(state: LiveRunState, prefix: string): string {
  const stepCount = state.segments.reduce(
    (sum, seg) => sum + (seg.kind === "work" ? seg.steps.length : 1),
    0,
  );
  return `${state.runId}-${prefix}-${stepCount}`;
}

export function applyLiveRunEvent(
  prev: LiveRunState,
  event:
    | { type: "step_start" }
    | { type: "reasoning_delta"; text: string }
    | { type: "text_delta"; text: string }
    | { type: "tool_call"; toolCallId: string; toolName: string; targetDevice?: string | null; args?: unknown }
    | { type: "tool_result"; toolCallId: string; toolName: string; ok: boolean; durationMs?: number; summary?: string; images?: ToolCallRecord["images"] }
    | { type: "approval_required"; toolCallId: string; toolName: string; targetDevice?: string | null; argsSummary?: unknown }
    | { type: "approval_resolved"; status: string }
    | { type: "ask_question_requested"; toolCallId: string; questionId: string; questions: AskQuestionPrompt[] }
    | { type: "ask_question_resolved"; questionId: string; status: AskQuestionStatus; answers?: string[][]; reason?: string | null }
    | { type: "error"; code?: string; message?: string }
    | { type: "done"; status: string },
  questionMeta?: { toolCallId: string; questions: AskQuestionPrompt[] },
): LiveRunState {
  switch (event.type) {
    case "step_start":
      return {
        ...prev,
        pendingStepBoundary: true,
        thinkingActive: true,
      };
    case "reasoning_delta": {
      if (!event.text) return prev;
      const target = ensureTrailingWorkStep(
        prev.segments,
        nextSegKey(prev, "step"),
        new Date().toISOString(),
        prev.pendingStepBoundary,
      );
      const work = target.segments[target.workIdx] as Extract<MessageSegment, { kind: "work" }>;
      const steps = [...work.steps];
      const step = steps[target.stepIdx]!;
      steps[target.stepIdx] = { ...step, thinking: step.thinking + event.text };
      target.segments[target.workIdx] = { ...work, steps };
      return {
        ...prev,
        thinking: prev.thinking + event.text,
        segments: target.segments,
        pendingStepBoundary: false,
        thinkingActive: true,
      };
    }
    case "text_delta": {
      if (!event.text) return prev;
      const segments = [...prev.segments];
      const last = segments[segments.length - 1];
      if (last && last.kind === "text") {
        segments[segments.length - 1] = { ...last, content: last.content + event.text };
      } else {
        segments.push({
          kind: "text",
          key: nextSegKey(prev, "text"),
          content: event.text,
        });
      }
      return {
        ...prev,
        content: prev.content ? prev.content + event.text : event.text,
        segments,
        pendingStepBoundary: false,
        thinkingActive: false,
      };
    }
    case "tool_call": {
      const call: ToolCallRecord = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        targetDevice: event.targetDevice,
        args: event.args,
        status: "running",
      };
      const toolCalls = mergeToolCallLists(prev.toolCalls, [call]);
      const segRes = isVisibleWorkToolCall(call)
        ? updateToolCallInSegments(prev.segments, call, {
            createIfMissing: true,
            stepKey: nextSegKey(prev, "step"),
            startedAt: new Date().toISOString(),
            forceNewStep: prev.pendingStepBoundary,
          })
        : { segments: prev.segments, createdStep: false };
      return {
        ...prev,
        toolCalls,
        segments: segRes.segments,
        pendingStepBoundary: false,
        thinkingActive: false,
      };
    }
    case "tool_result": {
      const updated: ToolCallRecord = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ok: event.ok,
        durationMs: event.durationMs,
        summary: event.summary,
        status: event.ok ? "ok" : "error",
        ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
      };
      const toolCalls = mergeToolCallLists(prev.toolCalls, [updated]);
      let segments: MessageSegment[];
      let createdStep = false;
      if (isVisibleWorkToolCall(updated)) {
        const segRes = updateToolCallInSegments(prev.segments, updated, {
          createIfMissing: true,
          stepKey: nextSegKey(prev, "step"),
          startedAt: new Date().toISOString(),
          forceNewStep: prev.pendingStepBoundary,
        });
        segments = segRes.segments;
        createdStep = segRes.createdStep;
      } else {
        segments = prev.segments.map((seg) =>
          seg.kind !== "work"
            ? seg
            : {
                ...seg,
                steps: seg.steps.map((step) => ({
                  ...step,
                  toolCalls: step.toolCalls.filter(
                    (item) => item.toolCallId !== event.toolCallId,
                  ),
                })),
              },
        );
      }
      segments = appendOpenArtifacts(segments, [updated], event.toolCallId);
      return {
        ...prev,
        toolCalls,
        segments,
        pendingStepBoundary: prev.pendingStepBoundary && !createdStep,
      };
    }
    case "approval_required": {
      const updated: ToolCallRecord = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        targetDevice: event.targetDevice,
        args: event.argsSummary,
        status: "pending_approval",
      };
      const toolCalls = mergeToolCallLists(prev.toolCalls, [updated]);
      const segRes = updateToolCallInSegments(prev.segments, updated, {
        createIfMissing: true,
        stepKey: nextSegKey(prev, "step"),
        startedAt: new Date().toISOString(),
        forceNewStep: prev.pendingStepBoundary,
      });
      return {
        ...prev,
        toolCalls,
        segments: segRes.segments,
        pendingStepBoundary: false,
        thinkingActive: false,
      };
    }
    case "approval_resolved":
      return {
        ...prev,
        toolCalls: prev.toolCalls.map((item) =>
          item.status === "pending_approval"
            ? { ...item, status: event.status === "approved" ? "running" : "error" }
            : item,
        ),
        segments: updateToolCallStatusInSegments(
          prev.segments,
          (item) => item.status === "pending_approval",
          (item) => ({ ...item, status: event.status === "approved" ? "running" : "error" }),
        ),
      };
    case "ask_question_requested": {
      const updated: ToolCallRecord = {
        toolCallId: event.toolCallId,
        toolName: "ask_question",
        args: { questions: event.questions },
        status: "pending_approval",
      };
      return {
        ...prev,
        toolCalls: mergeToolCallLists(prev.toolCalls, [updated]),
        thinkingActive: false,
      };
    }
    case "ask_question_resolved": {
      if (!questionMeta) return prev;
      const resolvedCall: ToolCallRecord = {
        toolCallId: questionMeta.toolCallId,
        toolName: "ask_question",
        args: { questions: questionMeta.questions },
        ok: event.status === "answered",
        status: event.status === "answered" ? "ok" : "error",
        askQuestion: {
          questionId: event.questionId,
          status: event.status,
          questions: questionMeta.questions,
          ...(event.answers ? { answers: event.answers } : {}),
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        },
      };
      return {
        ...prev,
        toolCalls: mergeToolCallLists(prev.toolCalls, [resolvedCall]),
        segments: appendOpenArtifacts(prev.segments, [resolvedCall], event.questionId),
      };
    }
    case "error":
      return {
        ...prev,
        error: { code: event.code, message: event.message },
        failed: true,
        thinkingActive: false,
      };
    case "done":
      return {
        ...prev,
        status: event.status,
        thinkingActive: false,
      };
  }
}

function stripPersistedOverlap(raw: string, existing: readonly string[]): string {
  const candidate = raw.trim();
  if (!candidate) return "";
  let bestPrefixLen = 0;
  for (const prev of existing) {
    if (!prev) continue;
    if (prev === candidate || prev.startsWith(candidate) || prev.endsWith(candidate)) {
      return "";
    }
    if (candidate.startsWith(prev) && prev.length > bestPrefixLen) {
      bestPrefixLen = prev.length;
    }
  }
  return bestPrefixLen > 0 ? candidate.slice(bestPrefixLen).trim() : raw;
}

interface SeenSegmentState {
  seenToolCallIds: Set<string>;
  seenAskIds: Set<string>;
  seenImageKeys: Set<string>;
  existingTexts: string[];
  existingThinkings: string[];
}

function collectSeenSegmentState(segments: MessageSegment[]): SeenSegmentState {
  const seenToolCallIds = new Set<string>();
  const seenAskIds = new Set<string>();
  const seenImageKeys = new Set<string>();
  const existingTexts: string[] = [];
  const existingThinkings: string[] = [];

  for (const seg of segments) {
    if (seg.kind === "text") {
      const trimmed = seg.content.trim();
      if (trimmed) existingTexts.push(trimmed);
    } else if (seg.kind === "ask_question") {
      seenAskIds.add(seg.call.toolCallId);
    } else if (seg.kind === "images") {
      seenImageKeys.add(seg.key);
    } else {
      for (const step of seg.steps) {
        const trimmed = step.thinking.trim();
        if (trimmed) existingThinkings.push(trimmed);
        for (const call of step.toolCalls) {
          if (call.toolCallId) seenToolCallIds.add(call.toolCallId);
        }
      }
    }
  }

  return { seenToolCallIds, seenAskIds, seenImageKeys, existingTexts, existingThinkings };
}

function stringsSignificantlyOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (Math.min(a.length, b.length) < 12) return false;
  return a === b || a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a);
}

export function assistantSegmentsOverlapLive(
  persistedSegments: MessageSegment[],
  liveSegments: MessageSegment[],
): boolean {
  if (persistedSegments.length === 0 || liveSegments.length === 0) return false;
  const persisted = collectSeenSegmentState(persistedSegments);
  const live = collectSeenSegmentState(liveSegments);

  for (const id of persisted.seenToolCallIds) {
    if (live.seenToolCallIds.has(id)) return true;
  }
  for (const id of persisted.seenAskIds) {
    if (live.seenAskIds.has(id)) return true;
  }
  for (const key of persisted.seenImageKeys) {
    if (live.seenImageKeys.has(key)) return true;
  }
  for (const pText of persisted.existingTexts) {
    if (live.existingTexts.some((lText) => stringsSignificantlyOverlap(pText, lText))) {
      return true;
    }
  }
  for (const pThought of persisted.existingThinkings) {
    if (live.existingThinkings.some((lThought) => stringsSignificantlyOverlap(pThought, lThought))) {
      return true;
    }
  }
  return false;
}

export function stripPersistedSegmentsFromLive(
  priorSegments: MessageSegment[],
  liveSegments: MessageSegment[],
): MessageSegment[] {
  if (priorSegments.length === 0 || liveSegments.length === 0) return liveSegments;
  const {
    seenToolCallIds,
    seenAskIds,
    seenImageKeys,
    existingTexts,
    existingThinkings,
  } = collectSeenSegmentState(priorSegments);
  const out: MessageSegment[] = [];

  for (const seg of liveSegments) {
    if (seg.kind === "text") {
      const deduped = stripPersistedOverlap(seg.content, existingTexts);
      if (!deduped.trim()) continue;
      out.push(deduped === seg.content ? seg : { ...seg, content: deduped });
      existingTexts.push(deduped.trim());
      continue;
    }
    if (seg.kind === "ask_question") {
      if (seenAskIds.has(seg.call.toolCallId)) continue;
      seenAskIds.add(seg.call.toolCallId);
      out.push(seg);
      continue;
    }
    if (seg.kind === "images") {
      if (seenImageKeys.has(seg.key)) continue;
      seenImageKeys.add(seg.key);
      out.push(seg);
      continue;
    }

    const filteredSteps: WorkStep[] = [];
    for (const step of seg.steps) {
      const toolCalls = step.toolCalls.filter((call) => {
        if (!call.toolCallId) return true;
        if (seenToolCallIds.has(call.toolCallId)) return false;
        seenToolCallIds.add(call.toolCallId);
        return true;
      });
      const dedupedThinking = stripPersistedOverlap(step.thinking, existingThinkings);
      if (dedupedThinking.trim()) existingThinkings.push(dedupedThinking.trim());
      if (dedupedThinking.trim() || toolCalls.length > 0) {
        filteredSteps.push({ ...step, thinking: dedupedThinking, toolCalls });
      }
    }
    if (filteredSteps.length > 0) {
      out.push({ ...seg, steps: filteredSteps });
    }
  }
  return out;
}

export function mergeLiveSegmentsOntoPersisted(
  persistedSegments: MessageSegment[],
  liveSegments: MessageSegment[],
): MessageSegment[] {
  if (liveSegments.length === 0) return persistedSegments;
  const out = [...persistedSegments];
  const {
    seenToolCallIds,
    seenAskIds,
    seenImageKeys,
    existingTexts,
    existingThinkings,
  } = collectSeenSegmentState(out);

  for (const seg of liveSegments) {
    if (seg.kind === "text") {
      const liveTrimmed = seg.content.trim();
      if (!liveTrimmed) continue;
      const prev = out[out.length - 1];
      if (prev && prev.kind === "text") {
        const prevTrimmed = prev.content.trim();
        if (prevTrimmed && liveTrimmed.startsWith(prevTrimmed) && liveTrimmed.length > prevTrimmed.length) {
          out[out.length - 1] = { ...prev, content: seg.content };
          existingTexts.push(liveTrimmed);
          continue;
        }
      }
      const deduped = stripPersistedOverlap(seg.content, existingTexts);
      if (!deduped.trim()) continue;
      out.push(deduped === seg.content ? seg : { ...seg, content: deduped });
      existingTexts.push(deduped.trim());
      continue;
    }
    if (seg.kind === "ask_question") {
      if (seenAskIds.has(seg.call.toolCallId)) continue;
      seenAskIds.add(seg.call.toolCallId);
      out.push(seg);
      continue;
    }
    if (seg.kind === "images") {
      if (seenImageKeys.has(seg.key)) continue;
      seenImageKeys.add(seg.key);
      out.push(seg);
      continue;
    }

    const filteredSteps: WorkStep[] = [];
    for (const step of seg.steps) {
      const toolCalls = step.toolCalls.filter((call) => {
        if (!call.toolCallId) return true;
        if (seenToolCallIds.has(call.toolCallId)) return false;
        seenToolCallIds.add(call.toolCallId);
        return true;
      });
      const liveThinking = step.thinking.trim();
      let dedupedThinking = "";
      if (liveThinking) {
        const prevOut = out[out.length - 1];
        const prevStep =
          prevOut && prevOut.kind === "work"
            ? prevOut.steps[prevOut.steps.length - 1]
            : undefined;
        const prevThinking = prevStep?.thinking.trim() ?? "";
        if (
          prevOut &&
          prevOut.kind === "work" &&
          prevStep &&
          prevThinking &&
          liveThinking.startsWith(prevThinking) &&
          liveThinking.length > prevThinking.length
        ) {
          const steps = [...prevOut.steps];
          steps[steps.length - 1] = {
            ...prevStep,
            thinking: step.thinking,
            toolCalls: mergeToolCallLists(prevStep.toolCalls, toolCalls),
          };
          out[out.length - 1] = { ...prevOut, steps };
          existingThinkings.push(liveThinking);
          continue;
        }
        dedupedThinking = stripPersistedOverlap(step.thinking, existingThinkings);
      }
      if (dedupedThinking.trim()) existingThinkings.push(dedupedThinking.trim());
      if (dedupedThinking.trim() || toolCalls.length > 0) {
        filteredSteps.push({ ...step, thinking: dedupedThinking, toolCalls });
      }
    }
    if (filteredSteps.length === 0) continue;

    const prev = out[out.length - 1];
    if (prev && prev.kind === "work") {
      out[out.length - 1] = {
        ...prev,
        steps: [...prev.steps, ...filteredSteps],
      };
    } else {
      out.push({ ...seg, steps: filteredSteps });
    }
  }
  return out;
}

export { mergeToolCallLists };
