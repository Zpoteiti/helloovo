import { useState } from "react";
import { useSearchParams } from "react-router";
import { Brain, Cpu, KeyRound, MessagesSquare, SlidersHorizontal } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { PageHeader, Tabs } from "../components/ui";
import { SettingsModels } from "../components/settings/SettingsModels";
import { SettingsMemory } from "../components/settings/SettingsMemory";
import { SettingsPreferences } from "../components/settings/SettingsPreferences";
import { SettingsAccount } from "../components/settings/SettingsAccount";
import { SettingsChannels } from "../components/settings/SettingsChannels";

type SettingsTab = "models" | "memory" | "channels" | "preferences" | "account";

function normalizeTab(value: string | null): SettingsTab {
  if (
    value === "memory" ||
    value === "channels" ||
    value === "preferences" ||
    value === "account"
  ) {
    return value;
  }
  return "models";
}

export function SettingsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<SettingsTab>(() => normalizeTab(searchParams.get("tab")));

  const changeTab = (next: string) => {
    const normalized = normalizeTab(next);
    setTab(normalized);
    setSearchParams(normalized === "models" ? {} : { tab: normalized }, { replace: true });
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl space-y-5 px-4 py-6 sm:px-6">
        <PageHeader title={t("settings.title")} subtitle={t("settings.subtitle")} />
        <Tabs
          value={tab}
          onChange={changeTab}
          items={[
            {
              id: "models",
              label: t("settings.tabModels"),
              icon: <Cpu className="h-3.5 w-3.5" />,
            },
            {
              id: "memory",
              label: t("settings.tabMemory"),
              icon: <Brain className="h-3.5 w-3.5" />,
            },
            {
              id: "channels",
              label: t("settings.tabChannels"),
              icon: <MessagesSquare className="h-3.5 w-3.5" />,
            },
            {
              id: "preferences",
              label: t("settings.tabPreferences"),
              icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
            },
            {
              id: "account",
              label: t("settings.tabAccount"),
              icon: <KeyRound className="h-3.5 w-3.5" />,
            },
          ]}
        />
        {tab === "models" ? <SettingsModels /> : null}
        {tab === "memory" ? <SettingsMemory /> : null}
        {tab === "channels" ? <SettingsChannels /> : null}
        {tab === "preferences" ? <SettingsPreferences /> : null}
        {tab === "account" ? <SettingsAccount /> : null}
      </div>
    </div>
  );
}
