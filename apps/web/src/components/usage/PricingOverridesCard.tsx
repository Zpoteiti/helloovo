import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Coins, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { formatCost } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import {
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  Spinner,
} from "../ui";

function numberOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function PricingOverridesCard() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [modelId, setModelId] = useState("");
  const [provider, setProvider] = useState("");
  const [inputCost, setInputCost] = useState("");
  const [outputCost, setOutputCost] = useState("");
  const [cacheRead, setCacheRead] = useState("");
  const [cacheWrite, setCacheWrite] = useState("");
  const [contextWindow, setContextWindow] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const overridesQuery = useQuery({
    queryKey: ["pricing-overrides"],
    queryFn: api.getPricingOverrides,
    retry: false,
  });
  const overrides = overridesQuery.data ?? [];

  const handleSave = async () => {
    if (!modelId.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.putPricingOverride({
        modelId: modelId.trim(),
        provider: provider.trim() || null,
        inputCostPerMillion: numberOrNull(inputCost),
        outputCostPerMillion: numberOrNull(outputCost),
        cacheReadCostPerMillion: numberOrNull(cacheRead),
        cacheWriteCostPerMillion: numberOrNull(cacheWrite),
        contextWindow: numberOrNull(contextWindow),
      });
      await queryClient.invalidateQueries({ queryKey: ["pricing-overrides"] });
      await queryClient.invalidateQueries({ queryKey: ["usage"] });
      setModelId("");
      setProvider("");
      setInputCost("");
      setOutputCost("");
      setCacheRead("");
      setCacheWrite("");
      setContextWindow("");
      setNotice(t("usage.pricingSaved"));
      window.setTimeout(() => setNotice(null), 2200);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setError(null);
    try {
      await api.deletePricingOverride(id);
      await queryClient.invalidateQueries({ queryKey: ["pricing-overrides"] });
      await queryClient.invalidateQueries({ queryKey: ["usage"] });
      setNotice(t("usage.pricingDeleted"));
      window.setTimeout(() => setNotice(null), 2200);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <Coins className="h-4 w-4 text-accent" />
        <div>
          <h2 className="text-sm font-semibold text-text">
            {t("usage.pricingOverrides")}
          </h2>
          <p className="text-[11px] text-muted">
            {t("usage.pricingOverridesDesc")}
          </p>
        </div>
      </div>
      <div className="space-y-3 p-4">
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("usage.pricingModelId")}>
            <Input
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
              placeholder={t("usage.pricingModelIdPlaceholder")}
            />
          </Field>
          <Field label={t("usage.pricingProvider")}>
            <Input
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
              placeholder={t("usage.pricingProviderPlaceholder")}
            />
          </Field>
          <Field label={t("usage.pricingInput")}>
            <Input
              type="number"
              min="0"
              step="any"
              value={inputCost}
              onChange={(event) => setInputCost(event.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label={t("usage.pricingOutput")}>
            <Input
              type="number"
              min="0"
              step="any"
              value={outputCost}
              onChange={(event) => setOutputCost(event.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label={t("usage.pricingCacheRead")}>
            <Input
              type="number"
              min="0"
              step="any"
              value={cacheRead}
              onChange={(event) => setCacheRead(event.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label={t("usage.pricingCacheWrite")}>
            <Input
              type="number"
              min="0"
              step="any"
              value={cacheWrite}
              onChange={(event) => setCacheWrite(event.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label={t("usage.pricingContext")}>
            <Input
              type="number"
              min="1"
              step="1"
              value={contextWindow}
              onChange={(event) => setContextWindow(event.target.value)}
              placeholder="128000"
            />
          </Field>
          <div className="flex items-end">
            <Button
              variant="primary"
              size="sm"
              className="w-full"
              onClick={() => void handleSave()}
              disabled={saving || !modelId.trim()}
            >
              {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("usage.pricingSave")}
            </Button>
          </div>
        </div>
        <p className="text-[10px] text-faint">{t("usage.pricingPerMillion")}</p>

        {overridesQuery.isLoading ? (
          <div className="flex items-center gap-2 py-3 text-xs text-muted">
            <Spinner className="h-3.5 w-3.5" />
            {t("common.loading")}
          </div>
        ) : overridesQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : overrides.length === 0 ? (
          <p className="py-3 text-center text-xs text-muted">
            {t("usage.pricingEmpty")}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-[11px]">
              <thead className="border-b border-border bg-surface2/40 text-[10px] tracking-wider text-faint uppercase">
                <tr>
                  <th className="px-3 py-2 font-medium">{t("usage.model")}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t("usage.pricingInput")}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t("usage.pricingOutput")}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t("usage.pricingCacheRead")}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {t("usage.pricingContext")}
                  </th>
                  <th className="px-3 py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {overrides.map((row) => (
                  <tr key={row.id} className="hover:bg-surface2/30">
                    <td className="max-w-[220px] px-3 py-2">
                      <div className="truncate font-mono text-text">
                        {row.modelId}
                      </div>
                      {row.provider ? (
                        <div className="text-[10px] text-faint">{row.provider}</div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-right text-muted">
                      {row.inputCostPerMillion != null
                        ? formatCost(row.inputCostPerMillion)
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-right text-muted">
                      {row.outputCostPerMillion != null
                        ? formatCost(row.outputCostPerMillion)
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-right text-muted">
                      {row.cacheReadCostPerMillion != null
                        ? formatCost(row.cacheReadCostPerMillion)
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-right text-faint">
                      {row.contextWindow != null ? row.contextWindow : "—"}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => void handleDelete(row.id)}
                        disabled={deletingId === row.id}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] text-muted transition-colors hover:border-danger/40 hover:text-danger disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                        {t("usage.pricingDelete")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
