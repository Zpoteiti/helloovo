import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  Building2,
  Coins,
  Cpu,
  RefreshCw,
  Users,
} from "lucide-react";
import { api } from "../lib/api";
import { formatCompactNumber, formatCost, formatNumber } from "../lib/format";
import { useI18n } from "../lib/i18n";
import {
  Badge,
  Button,
  Card,
  InlineAlert,
  PageHeader,
  Select,
  Spinner,
  cn,
} from "../components/ui";
import { UsageHeatmap } from "../components/usage/UsageHeatmap";

const RANGES = [7, 30, 90] as const;
const BUCKETS = ["day", "week", "month"] as const;

export function UsagePage() {
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [bucket, setBucket] = useState<"day" | "week" | "month">("day");
  const [orgId, setOrgId] = useState("");

  const isOrgScope = Boolean(orgId && orgId !== "personal");
  const orgsQuery = useQuery({
    queryKey: ["organizations"],
    queryFn: api.getOrganizations,
    staleTime: 60_000,
    retry: false,
  });
  const usageQuery = useQuery({
    queryKey: ["usage", days, orgId, bucket],
    queryFn: () => api.getUsage(days, orgId || undefined, bucket),
    retry: false,
  });

  const data = usageQuery.data;
  const totals = data?.totals ?? {};
  const inputTokens = totals.inputTokens ?? 0;
  const outputTokens = totals.outputTokens ?? 0;
  const totalTokens = totals.totalTokens ?? inputTokens + outputTokens;
  const totalCost = totals.costUsd ?? 0;
  const requests = totals.requests ?? totals.runs ?? 0;
  const cacheTokens = (totals.cacheReadTokens ?? 0) + (totals.cacheWriteTokens ?? 0);
  const avgCost = requests > 0 ? totalCost / requests : 0;

  const summaryCards = [
    {
      key: "tokens",
      label: t("usage.totalTokens"),
      value: formatNumber(totalTokens),
      sub: `${t("usage.inputTokens")}: ${formatNumber(inputTokens)} · ${t("usage.outputTokens")}: ${formatNumber(outputTokens)}`,
      icon: <BarChart3 className="h-4 w-4" />,
    },
    {
      key: "cost",
      label: t("usage.totalCost"),
      value: formatCost(totalCost),
      sub: `${t("usage.cacheTokens")}: ${formatNumber(cacheTokens)}`,
      icon: <Coins className="h-4 w-4" />,
    },
    {
      key: "requests",
      label: t("usage.requests"),
      value: formatNumber(requests),
      sub: `${t("usage.runs")}: ${formatNumber(totals.runs ?? requests)}`,
      icon: <Activity className="h-4 w-4" />,
    },
    {
      key: "avg",
      label: t("usage.avgCost"),
      value: formatCost(avgCost),
      sub: t("usage.membersCanView"),
      icon: <Cpu className="h-4 w-4" />,
    },
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-4 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-5 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader
          title={t("usage.title")}
          subtitle={t("usage.subtitle")}
          actions={
            <>
              <div className="flex items-center gap-1 rounded-lg border border-border bg-surface2/50 p-1">
                {RANGES.map((range) => (
                  <button
                    key={range}
                    type="button"
                    onClick={() => setDays(range)}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      days === range
                        ? "bg-accent/15 text-accent"
                        : "text-muted hover:bg-surface3 hover:text-text",
                    )}
                  >
                    {range === 7
                      ? t("usage.last7")
                      : range === 30
                        ? t("usage.last30")
                        : t("usage.last90")}
                  </button>
                ))}
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void usageQuery.refetch()}
                disabled={usageQuery.isFetching}
              >
                {usageQuery.isFetching ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {t("common.refresh")}
              </Button>
            </>
          }
        />

        <div className="flex flex-wrap items-center gap-2">
          <span className="shrink-0 text-xs text-muted">{t("usage.orgFilter")}</span>
          <Select
            value={orgId}
            onChange={(event) => setOrgId(event.target.value)}
            className="h-8 min-w-0 flex-1 text-xs sm:w-auto sm:min-w-[200px] sm:flex-none"
          >
            <option value="">{t("usage.allOrgs")}</option>
            <option value="personal">{t("usage.personalByok")}</option>
            {(orgsQuery.data ?? []).map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </Select>
        </div>

        {usageQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : usageQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
              {summaryCards.map((card) => (
                <Card key={card.key} className="min-w-0 p-3 sm:p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[10px] font-medium tracking-wide text-muted uppercase sm:text-[11px]">
                      {card.label}
                    </span>
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-accent sm:h-7 sm:w-7">
                      {card.icon}
                    </span>
                  </div>
                  <p className="mt-2 truncate text-xl font-semibold tracking-tight text-text tabular-nums sm:mt-2.5 sm:text-2xl">
                    {card.value}
                  </p>
                  <p className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-faint tabular-nums sm:text-[11px]">
                    {card.sub}
                  </p>
                </Card>
              ))}
            </div>

            <Card className="min-w-0 p-3.5 sm:p-5">
              <div className="mb-3 flex flex-wrap items-start justify-between gap-2 sm:mb-4">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-text">{t("usage.dailyActivity")}</h2>
                  <p className="mt-0.5 text-xs text-muted">{t("usage.dailyActivityDesc")}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1 rounded-lg border border-border bg-surface2/50 p-0.5">
                    {BUCKETS.map((b) => (
                      <button
                        key={b}
                        type="button"
                        onClick={() => setBucket(b)}
                        className={cn(
                          "cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                          bucket === b
                            ? "bg-accent/15 text-accent"
                            : "text-muted hover:bg-surface3 hover:text-text",
                        )}
                      >
                        {b === "day"
                          ? zh
                            ? "按日"
                            : "Day"
                          : b === "week"
                            ? zh
                              ? "按周"
                              : "Week"
                            : zh
                              ? "按月"
                              : "Month"}
                      </button>
                    ))}
                  </div>
                  <span className="hidden sm:inline-flex">
                    <Badge tone="default">{t("usage.membersCanView")}</Badge>
                  </span>
                </div>
              </div>
              {bucket === "day" ? (
                <UsageHeatmap data={data?.dailyHeatmap ?? []} days={days} />
              ) : (data?.series?.length ?? 0) === 0 ? (
                <p className="py-8 text-center text-xs text-muted">{t("usage.noUsage")}</p>
              ) : (
                <div className="space-y-2">
                  {(() => {
                    const maxCost = Math.max(
                      ...((data?.series ?? []).map((p) => p.costUsd || 0)),
                      0.0001,
                    );
                    return (data?.series ?? []).map((point) => {
                      const tokens = point.inputTokens + point.outputTokens;
                      const pct = Math.max(2, Math.round((point.costUsd / maxCost) * 100));
                      return (
                        <div key={point.period} className="flex min-w-0 items-center gap-2 text-xs sm:gap-3">
                          <span className="w-16 shrink-0 truncate font-mono text-[11px] text-muted sm:w-24">
                            {point.period}
                          </span>
                          <div className="h-3 min-w-0 flex-1 overflow-hidden rounded-full bg-surface2">
                            <div
                              className="h-full rounded-full bg-accent/70"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="w-14 shrink-0 text-right font-mono text-[11px] text-text tabular-nums sm:w-20">
                            {formatCost(point.costUsd)}
                          </span>
                          <span className="hidden w-20 shrink-0 text-right text-[11px] text-faint tabular-nums sm:inline">
                            {formatCompactNumber(tokens)}
                          </span>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </Card>

            <div className="grid gap-4 lg:grid-cols-2">
              <Card className="min-w-0 overflow-hidden">
                <div className="flex items-center gap-2 border-b border-border px-4 py-3">
                  <Cpu className="h-4 w-4 text-accent" />
                  <h2 className="text-sm font-semibold text-text">{t("usage.byModel")}</h2>
                </div>
                {(data?.byModel?.length ?? 0) === 0 ? (
                  <p className="px-4 py-10 text-center text-xs text-muted">{t("usage.noUsage")}</p>
                ) : (
                  <>
                    <div className="divide-y divide-border/60 sm:hidden">
                      {(data?.byModel ?? []).map((row, index) => {
                        const model = row.modelId || row.model || t("common.unknown");
                        const tokens =
                          row.totalTokens ??
                          (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                        return (
                          <div key={`${model}-${index}`} className="px-4 py-3">
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="min-w-0 truncate font-mono text-xs font-medium text-text">
                                {model}
                              </span>
                              <span className="shrink-0 font-mono text-xs font-medium text-text tabular-nums">
                                {formatCompactNumber(tokens)}
                              </span>
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-faint tabular-nums">
                              <span className="min-w-0 truncate">
                                {[
                                  row.provider,
                                  t("usage.reqsShort", {
                                    count: formatCompactNumber(row.requests ?? 0),
                                  }),
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                              <span className="shrink-0 font-mono text-accent">
                                {formatCost(row.costUsd)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div className="hidden overflow-x-auto sm:block">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-border bg-surface2/40 text-[10px] tracking-wider text-faint uppercase">
                          <tr>
                            <th className="px-4 py-2.5 font-medium">{t("usage.model")}</th>
                            <th className="px-3 py-2.5 text-right font-medium">{t("usage.tokensCol")}</th>
                            <th className="px-3 py-2.5 text-right font-medium">{t("usage.costCol")}</th>
                            <th className="px-4 py-2.5 text-right font-medium">{t("usage.reqCol")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/60">
                          {(data?.byModel ?? []).map((row, index) => {
                            const model = row.modelId || row.model || t("common.unknown");
                            const tokens =
                              row.totalTokens ??
                              (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                            return (
                              <tr key={`${model}-${index}`} className="hover:bg-surface2/30">
                                <td className="max-w-[220px] px-4 py-2.5">
                                  <div className="truncate font-mono text-[11px] text-text">{model}</div>
                                  {row.provider ? (
                                    <div className="text-[10px] text-faint">{row.provider}</div>
                                  ) : null}
                                </td>
                                <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                  {formatCompactNumber(tokens)}
                                </td>
                                <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                  {formatCost(row.costUsd)}
                                </td>
                                <td className="px-4 py-2.5 text-right text-faint tabular-nums">
                                  {formatCompactNumber(row.requests ?? 0)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </Card>

              {isOrgScope ? (
                <Card className="min-w-0 overflow-hidden">
                  <div className="flex items-center gap-2 border-b border-border px-4 py-3">
                    <Users className="h-4 w-4 text-accent" />
                    <h2 className="text-sm font-semibold text-text">{t("usage.byUser")}</h2>
                  </div>
                  {(data?.byUser?.length ?? 0) === 0 ? (
                    <p className="px-4 py-10 text-center text-xs text-muted">{t("usage.noUsage")}</p>
                  ) : (
                    <>
                      <div className="divide-y divide-border/60 sm:hidden">
                        {(data?.byUser ?? []).map((row, index) => {
                          const tokens =
                            row.totalTokens ??
                            (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                          return (
                            <div key={`${row.userId ?? row.user ?? index}`} className="px-4 py-3">
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="min-w-0 truncate text-xs font-medium text-text">
                                  {row.name || row.user || row.email || row.userId || t("common.unknown")}
                                </span>
                                <span className="shrink-0 font-mono text-xs font-medium text-text tabular-nums">
                                  {formatCompactNumber(tokens)}
                                </span>
                              </div>
                              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-faint tabular-nums">
                                <span className="min-w-0 truncate">
                                  {[
                                    row.email && row.name ? row.email : null,
                                    t("usage.reqsShort", {
                                      count: formatCompactNumber(row.requests ?? 0),
                                    }),
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </span>
                                <span className="shrink-0 font-mono text-accent">
                                  {formatCost(row.costUsd)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <div className="hidden overflow-x-auto sm:block">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-border bg-surface2/40 text-[10px] tracking-wider text-faint uppercase">
                            <tr>
                              <th className="px-4 py-2.5 font-medium">{t("usage.user")}</th>
                              <th className="px-3 py-2.5 text-right font-medium">{t("usage.tokensCol")}</th>
                              <th className="px-3 py-2.5 text-right font-medium">{t("usage.costCol")}</th>
                              <th className="px-4 py-2.5 text-right font-medium">{t("usage.reqCol")}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/60">
                            {(data?.byUser ?? []).map((row, index) => {
                              const tokens =
                                row.totalTokens ??
                                (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                              return (
                                <tr key={`${row.userId ?? row.user ?? index}`} className="hover:bg-surface2/30">
                                  <td className="max-w-[220px] px-4 py-2.5">
                                    <div className="truncate text-xs text-text">
                                      {row.name || row.user || row.email || row.userId || t("common.unknown")}
                                    </div>
                                    {row.email && row.name ? (
                                      <div className="truncate text-[10px] text-faint">{row.email}</div>
                                    ) : null}
                                  </td>
                                  <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                    {formatCompactNumber(tokens)}
                                  </td>
                                  <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                    {formatCost(row.costUsd)}
                                  </td>
                                  <td className="px-4 py-2.5 text-right text-faint tabular-nums">
                                    {formatCompactNumber(row.requests ?? 0)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </Card>
              ) : (
                <Card className="min-w-0 overflow-hidden">
                  <div className="flex items-center gap-2 border-b border-border px-4 py-3">
                    <Building2 className="h-4 w-4 text-accent" />
                    <h2 className="text-sm font-semibold text-text">{t("usage.bySource")}</h2>
                  </div>
                  {(data?.bySource?.length ?? 0) === 0 ? (
                    <p className="px-4 py-10 text-center text-xs text-muted">{t("usage.noUsage")}</p>
                  ) : (
                    <>
                      <div className="divide-y divide-border/60 sm:hidden">
                        {(data?.bySource ?? []).map((row) => {
                          const tokens = (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                          return (
                            <div key={row.sourceKey} className="px-4 py-3">
                              <div className="flex items-center justify-between gap-2">
                                <Badge tone={row.sourceType === "org" ? "accent" : "default"}>
                                  {row.sourceType === "org"
                                    ? row.orgName || t("workspace.shared")
                                    : t("usage.personalByok")}
                                </Badge>
                                <span className="shrink-0 font-mono text-xs font-medium text-text tabular-nums">
                                  {formatCompactNumber(tokens)}
                                </span>
                              </div>
                              <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-faint tabular-nums">
                                <span>
                                  {t("usage.reqsShort", {
                                    count: formatCompactNumber(row.requests ?? 0),
                                  })}
                                </span>
                                <span className="shrink-0 font-mono text-accent">
                                  {formatCost(row.costUsd)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <div className="hidden overflow-x-auto sm:block">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-border bg-surface2/40 text-[10px] tracking-wider text-faint uppercase">
                            <tr>
                              <th className="px-4 py-2.5 font-medium">{t("usage.sourceCol")}</th>
                              <th className="px-3 py-2.5 text-right font-medium">{t("usage.tokensCol")}</th>
                              <th className="px-3 py-2.5 text-right font-medium">{t("usage.costCol")}</th>
                              <th className="px-4 py-2.5 text-right font-medium">{t("usage.reqCol")}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/60">
                            {(data?.bySource ?? []).map((row) => {
                              const tokens = (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
                              return (
                                <tr key={row.sourceKey} className="hover:bg-surface2/30">
                                  <td className="max-w-[220px] px-4 py-2.5">
                                    <div className="flex items-center gap-2">
                                      <Badge tone={row.sourceType === "org" ? "accent" : "default"}>
                                        {row.sourceType === "org"
                                          ? row.orgName || t("workspace.shared")
                                          : t("usage.personalByok")}
                                      </Badge>
                                    </div>
                                  </td>
                                  <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                    {formatCompactNumber(tokens)}
                                  </td>
                                  <td className="px-3 py-2.5 text-right text-muted tabular-nums">
                                    {formatCost(row.costUsd)}
                                  </td>
                                  <td className="px-4 py-2.5 text-right text-faint tabular-nums">
                                    {formatCompactNumber(row.requests ?? 0)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </Card>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
