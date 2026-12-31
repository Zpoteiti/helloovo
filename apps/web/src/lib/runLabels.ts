import type { TranslationKey, useI18n } from "./i18n";

const labels: Record<string, TranslationKey> = {
  running: "computer.task.running", completed: "computer.task.completed", failed: "computer.task.failed",
  cancelled: "computer.task.cancelled", interrupted: "computer.task.interrupted", queued: "computer.task.queued",
  waiting_approval: "computer.task.waiting",
};

export function runLabel(status: string | null, t: ReturnType<typeof useI18n>["t"]) {
  const key = status && labels[status];
  return key ? t(key) : status ?? "";
}
