export type UsageBucket = "day" | "week" | "month";

export function bucketDateKey(date: Date, bucket: UsageBucket): string {
  if (bucket === "month") return date.toISOString().slice(0, 7);
  if (bucket === "week") {
    const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = utc.getUTCDay() || 7; // Mon=1..Sun=7
    utc.setUTCDate(utc.getUTCDate() - (day - 1));
    return utc.toISOString().slice(0, 10);
  }
  return date.toISOString().slice(0, 10);
}

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  requests: number;
}

export type UsageDay = UsageMetrics & { date: string };
export type UsageSeriesPoint = UsageMetrics & { period: string };

export function usageSeries(days: readonly UsageDay[], bucket: UsageBucket): UsageSeriesPoint[] {
  const periods = new Map<string, UsageSeriesPoint>();
  for (const { date, inputTokens, outputTokens, costUsd, requests } of days) {
    const period = bucketDateKey(new Date(date), bucket);
    const point = periods.get(period);
    if (point) {
      point.inputTokens += inputTokens;
      point.outputTokens += outputTokens;
      point.costUsd += costUsd;
      point.requests += requests;
    } else {
      periods.set(period, { period, inputTokens, outputTokens, costUsd, requests });
    }
  }
  return [...periods.values()].sort((a, b) => a.period.localeCompare(b.period));
}
