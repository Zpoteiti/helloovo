export function formatNumber(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "0";
  if (Math.abs(value) >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return new Intl.NumberFormat().format(Math.round(value));
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "0";
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function formatCost(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "$0.00";
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function isImageName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function safeDate(value: string | number | Date | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

let chatClock: { locale: string; timezone?: string | null; formatter: Intl.DateTimeFormat } | undefined;

export function formatTime(
  value: string | number | Date | null | undefined,
  timezone?: string | null,
  locale = "en",
): string {
  const date = safeDate(value);
  if (!date) return "";
  try {
    if (chatClock?.locale !== locale || chatClock.timezone !== timezone) {
      const formatter = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: timezone || undefined,
      });
      chatClock = { locale, timezone, formatter };
    }
    return chatClock.formatter.format(date);
  } catch {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
}

export function formatDateTime(
  value: string | number | Date | null | undefined,
  timezone?: string | null,
  locale = "en",
): string {
  const date = safeDate(value);
  if (!date) return "—";
  try {
    return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timezone || undefined,
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function formatDate(
  value: string | number | Date | null | undefined,
  timezone?: string | null,
  locale = "en",
): string {
  const date = safeDate(value);
  if (!date) return "—";
  try {
    return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: timezone || undefined,
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

export function relativeTime(
  value: string | number | Date | null | undefined,
  locale = "en",
): string {
  const date = safeDate(value);
  if (!date) return "";
  const diffMs = date.getTime() - Date.now();
  const abs = Math.abs(diffMs);
  const rtf = new Intl.RelativeTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    numeric: "auto",
  });
  if (abs < 60_000) return rtf.format(Math.round(diffMs / 1000), "second");
  if (abs < 3_600_000) return rtf.format(Math.round(diffMs / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diffMs / 3_600_000), "hour");
  return rtf.format(Math.round(diffMs / 86_400_000), "day");
}

export function formatDuration(
  input: number | { startedAt: string; finishedAt?: string | null },
  style: "clock" | "compact" = typeof input === "number" ? "clock" : "compact",
): string {
  let totalSeconds: number;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return "";
    totalSeconds = Math.max(0, Math.floor(input));
  } else {
    const start = new Date(input.startedAt).getTime();
    const end = input.finishedAt ? new Date(input.finishedAt).getTime() : Date.now();
    if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
    totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (style === "clock") {
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  if (totalSeconds < 60) return `${totalSeconds}s`;
  return `${mins}m ${secs}s`;
}

export function parseModelIds(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, arr) => arr.indexOf(item) === index);
}

export function getBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export type ClientPlatform = "win32" | "darwin" | "linux" | "mobile";
export type ClientArch = "x64" | "arm64" | "armv7";

export function detectClientPlatform(
  userAgent?: string,
  platform?: string,
): ClientPlatform {
  const ua = (
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "")
  ).toLowerCase();
  const plat = (
    platform ?? (typeof navigator !== "undefined" ? navigator.platform : "")
  ).toLowerCase();
  if (/android|iphone|ipad|ipod/i.test(ua)) return "mobile";
  if (ua.includes("win") || plat.includes("win")) return "win32";
  if (ua.includes("mac") || plat.includes("mac")) return "darwin";
  return "linux";
}

export function detectPlatform(): "win32" | "darwin" | "linux" {
  const detected = detectClientPlatform();
  return detected === "mobile" ? "linux" : detected;
}

export async function detectClientArch(): Promise<ClientArch | null> {
  try {
    const nav = navigator as Navigator & {
      userAgentData?: {
        getHighEntropyValues?: (
          hints: string[],
        ) => Promise<{ architecture?: string; bitness?: string }>;
      };
    };
    const values = await nav.userAgentData?.getHighEntropyValues?.([
      "architecture",
      "bitness",
    ]);
    if (!values?.architecture) return null;
    const arch = values.architecture.toLowerCase();
    const bitness = String(values.bitness ?? "");
    if (arch === "arm64" || arch === "aarch64") return "arm64";
    if (arch === "arm") return bitness === "32" ? "armv7" : "arm64";
    if (arch === "x86_64" || arch === "amd64" || arch === "x64") return "x64";
    if (arch === "x86" && bitness === "64") return "x64";
    return null;
  } catch {
    return null;
  }
}

export interface MemorySection {
  title: string;
  body: string;
}

export function parseMemorySections(markdown: string): MemorySection[] {
  const lines = (markdown || "").split(/\r?\n/);
  const sections: MemorySection[] = [];
  let currentTitle = "";
  let buffer: string[] = [];
  const flush = () => {
    const body = buffer.join("\n").trim();
    if (currentTitle || body) {
      sections.push({ title: currentTitle || "Notes", body });
    }
    buffer = [];
  };
  for (const line of lines) {
    const match = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (match) {
      flush();
      currentTitle = (match[2] ?? "").trim();
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections.filter((s) => s.title !== "Notes" || s.body.length > 0);
}

export function appendMemoryLine(markdown: string, line: string): string {
  const trimmed = (markdown || "").trimEnd();
  if (!trimmed) return `## Remembered\n- ${line}\n`;
  return `${trimmed}\n- ${line}\n`;
}
