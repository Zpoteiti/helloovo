import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Apple,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Monitor,
  Plus,
  RefreshCw,
  Server,
  Terminal,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import {
  detectClientArch,
  detectClientPlatform,
  type ClientArch,
} from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { PairingCodeResponse } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  CopyButton,
  InlineAlert,
  PageHeader,
  Spinner,
  cn,
} from "../components/ui";
import { DeviceList } from "../components/devices/DeviceList";
import {
  DesktopDownloadModal,
  RELEASES_URL,
  type DesktopOs,
} from "../components/devices/DesktopDownloadModal";

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function CommandRow({ command }: { command: string }) {
  return (
    <div className="mt-1.5 flex min-w-0 items-center gap-2 rounded-md border border-border bg-bg/70 px-2.5 py-1.5">
      <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-text">
        {command}
      </code>
      <CopyButton text={command} className="shrink-0" />
    </div>
  );
}

export function DevicesPage() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: api.getDevices,
    retry: false,
  });
  const [pairing, setPairing] = useState<PairingCodeResponse | null>(null);
  const [generating, setGenerating] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [connectTab, setConnectTab] = useState<"cli" | "desktop">("cli");
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [downloadModalOs, setDownloadModalOs] = useState<DesktopOs | null>(null);
  const [detectedArch, setDetectedArch] = useState<ClientArch | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const generateCode = useCallback(async () => {
    setGenerating(true);
    setPairError(null);
    try {
      const res = await api.createPairingCode();
      setPairing(res);
      setNow(Date.now());
    } catch (err) {
      setPairError(errorText(err, t("common.error")));
    } finally {
      setGenerating(false);
    }
  }, [t]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    void detectClientArch().then((arch) => {
      if (active) setDetectedArch(arch);
    });
    return () => {
      active = false;
    };
  }, []);

  const rawServerUrl =
    devicesQuery.data?.serverUrl ||
    (typeof window !== "undefined" ? window.location.origin : "https://app.helloovo.com");
  const serverUrl = rawServerUrl.replace(/\/+$/, "");
  const installCommand = `curl -fsSL ${serverUrl}/install.sh | bash`;
  const pairCommand = pairing
    ? pairing.command || `ovo pair --server ${serverUrl} --code ${pairing.code}`
    : "";
  const expiresMs = pairing?.expiresAt ? new Date(pairing.expiresAt).getTime() : 0;
  const remaining = expiresMs - now;
  const expired = pairing ? remaining <= 0 : false;
  const manualPairingCode = pairing?.code && !expired ? pairing.code : "<PAIRING_CODE>";
  const manualBundleUrl = `${serverUrl}/install/ovo.mjs`;
  const manualChecksumUrl = `${serverUrl}/install/ovo.mjs.sha256`;
  const manualVerifyCommand = "sha256sum -c ovo-daemon.mjs.sha256";
  const manualPairCommand = `node ovo-daemon.mjs pair --server ${serverUrl} --code ${manualPairingCode} --name "$(hostname)"`;
  const manualStartCommand = "node ovo-daemon.mjs start";
  const detected = detectClientPlatform();
  const isMobileClient = detected === "mobile";
  const detectedLabel =
    detected === "win32"
      ? t("devices.windows")
      : detected === "darwin"
        ? t("devices.macos")
        : detected === "linux"
          ? t("devices.linux")
          : t("devices.choosePlatform");

  const openDownloadPicker = (os: DesktopOs | null) => {
    setDownloadModalOs(os);
    setDownloadModalOpen(true);
  };

  const desktopArtifacts: Array<{
    os: DesktopOs;
    label: string;
    files: string;
    icon: ReactNode;
  }> = [
    {
      os: "win32",
      label: t("devices.windows"),
      files: t("devices.exe"),
      icon: <Monitor className="h-4 w-4" />,
    },
    {
      os: "linux",
      label: t("devices.linux"),
      files: `${t("devices.deb")} / ${t("devices.rpm")} / ${t("devices.appImage")}`,
      icon: <Terminal className="h-4 w-4" />,
    },
    {
      os: "darwin",
      label: t("devices.macos"),
      files: t("devices.dmg"),
      icon: <Apple className="h-4 w-4" />,
    },
  ];
  const detectedArtifact = isMobileClient
    ? undefined
    : desktopArtifacts.find((item) => item.os === detected);

  const scrollToConnect = () => {
    document
      .getElementById("connect-new-device")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const devices = devicesQuery.data?.devices ?? [];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-6 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <div className="flex items-center justify-between gap-3 sm:hidden">
          <h1 className="truncate font-serif text-2xl font-semibold tracking-tight text-text">
            {t("devices.title")}
          </h1>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="iconSm"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["devices"] })}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
            <Button variant="secondary" size="sm" onClick={scrollToConnect} className="rounded-full">
              <Plus className="h-3.5 w-3.5" />
              {t("devices.addDevice")}
            </Button>
          </div>
        </div>
        <PageHeader
          title={t("devices.title")}
          subtitle={t("devices.subtitle")}
          className="hidden sm:flex"
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["devices"] })}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t("common.refresh")}
            </Button>
          }
        />

        <div className="flex flex-col gap-5 sm:gap-6">
        <section id="connect-new-device" className="order-2 space-y-3 lg:order-1">
          <div className="rounded-2xl border border-border bg-surface p-4 lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0">
            <div className="mb-3 lg:hidden">
              <h2 className="font-serif text-lg font-semibold text-text">
                {t("devices.connectNew")}
              </h2>
              <div className="mt-2.5 grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface2/60 p-1">
                <button
                  type="button"
                  onClick={() => setConnectTab("cli")}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-2 text-xs font-medium transition-colors",
                    connectTab === "cli"
                      ? "bg-accent/15 text-accent"
                      : "text-muted hover:text-text",
                  )}
                >
                  {t("devices.cliTab")}
                </button>
                <button
                  type="button"
                  onClick={() => setConnectTab("desktop")}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-2 text-xs font-medium transition-colors",
                    connectTab === "desktop"
                      ? "bg-accent/15 text-accent"
                      : "text-muted hover:text-text",
                  )}
                >
                  {t("devices.desktopTab")}
                </button>
              </div>
            </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <Card
            className={cn(
              "min-w-0 flex-col border-0 bg-transparent p-0 lg:flex lg:rounded-xl lg:border lg:bg-surface lg:p-5",
              connectTab === "cli" ? "flex" : "hidden lg:flex",
            )}
          >
            <div className="hidden items-start gap-3 lg:flex">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent/10 text-accent">
                <Terminal className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-text">{t("devices.cliTitle")}</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted">{t("devices.cliDesc")}</p>
              </div>
            </div>

            <div className="space-y-3 lg:mt-4">
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-medium tracking-wide text-muted uppercase">
                    {t("devices.installOneLiner")}
                  </span>
                </div>
                <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-bg/70 px-3 py-2">
                  <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-accent">
                    {installCommand}
                  </code>
                  <CopyButton text={installCommand} className="shrink-0" />
                </div>

                <details className="ovo-disclosure mt-2.5 rounded-lg border border-border bg-surface2/25">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted transition-colors hover:text-text">
                    <span className="ovo-chev shrink-0 text-faint" aria-hidden="true">
                      <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                    <span>{t("devices.manualTitle")}</span>
                  </summary>
                  <ol className="space-y-3 border-t border-border/70 px-3 py-3 text-[11px] leading-relaxed text-muted">
                    <li className="min-w-0">
                      <p className="font-medium text-text">
                        1. {t("devices.manualStep1Title")}
                      </p>
                      <p className="mt-1">{t("devices.manualStep1Body")}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <a
                          href={RELEASES_URL}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                        >
                          {t("devices.manualReleasesLink")}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                        <a
                          href={manualBundleUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="min-w-0 font-mono text-[11px] break-all text-accent hover:underline"
                        >
                          {manualBundleUrl}
                        </a>
                      </div>
                    </li>

                    <li className="min-w-0">
                      <p className="font-medium text-text">
                        2. {t("devices.manualStep2Title")}
                      </p>
                      <CommandRow command={manualVerifyCommand} />
                      <p className="mt-1 break-words text-faint">
                        {t("devices.manualStep2Note", {
                          bundleUrl: manualBundleUrl,
                          checksumUrl: manualChecksumUrl,
                        })}
                      </p>
                    </li>

                    <li className="min-w-0">
                      <p className="font-medium text-text">
                        3. {t("devices.manualStep3Title")}
                      </p>
                      <CommandRow command={manualPairCommand} />
                    </li>

                    <li className="min-w-0">
                      <p className="font-medium text-text">
                        4. {t("devices.manualStep4Title")}
                      </p>
                      <CommandRow command={manualStartCommand} />
                      <p className="mt-1 text-faint">{t("devices.manualStep4Note")}</p>
                    </li>
                  </ol>
                </details>
              </div>

              <div className="rounded-xl border border-border bg-surface2/40 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-text">{t("devices.pairingCode")}</p>
                    <p className="mt-0.5 text-[11px] text-faint">{t("devices.pairingDesc")}</p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void generateCode()}
                    disabled={generating}
                  >
                    {generating ? (
                      <Spinner className="h-3.5 w-3.5" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    {generating
                      ? t("devices.generating")
                      : pairing
                        ? t("devices.refreshCode")
                        : t("devices.generateCode")}
                  </Button>
                </div>

                {pairError ? (
                  <div className="mt-3">
                    <InlineAlert tone="error">{pairError}</InlineAlert>
                  </div>
                ) : null}

                {pairing ? (
                  <div className="mt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "rounded-lg border px-3 py-1.5 font-mono text-lg font-semibold tracking-[0.18em] tabular-nums",
                          expired
                            ? "border-border bg-surface2 text-faint line-through"
                            : "border-accent/30 bg-accent/10 text-accent",
                        )}
                      >
                        {pairing.code}
                      </span>
                      <CopyButton text={pairing.code} label={t("devices.copyCode")} />
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 text-[11px] tabular-nums",
                          expired ? "text-danger" : "text-muted",
                        )}
                      >
                        <Clock className="h-3.5 w-3.5" />
                        {expired
                          ? t("devices.expired")
                          : t("devices.expiresIn", { time: formatCountdown(remaining) })}
                      </span>
                    </div>
                    {pairCommand ? (
                      <div className="mt-2 flex min-w-0 items-center gap-2 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5">
                        <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-muted">
                          {pairCommand}
                        </code>
                        <CopyButton text={pairCommand} className="shrink-0" />
                      </div>
                    ) : null}
                  </div>
                ) : generating ? (
                  <div className="mt-3 flex items-center gap-2 text-xs text-muted">
                    <Spinner className="h-3.5 w-3.5" />
                    {t("devices.generating")}
                  </div>
                ) : null}
                <p className="mt-2.5 text-[11px] leading-relaxed text-faint">
                  {t("devices.pairingHint")}
                </p>
              </div>

              <div>
                <p className="mb-1.5 text-[11px] font-medium tracking-wide text-muted uppercase">
                  {t("devices.serverUrl")}
                </p>
                <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2">
                  <Server className="h-3.5 w-3.5 shrink-0 text-faint" />
                  <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-muted">
                    {serverUrl}
                  </code>
                  <CopyButton text={serverUrl} className="shrink-0" />
                </div>
              </div>
            </div>
          </Card>

          <Card
            className={cn(
              "min-w-0 flex-col border-0 bg-transparent p-0 lg:flex lg:rounded-xl lg:border lg:bg-surface lg:p-5",
              connectTab === "desktop" ? "flex" : "hidden lg:flex",
            )}
          >
            <div className="hidden items-start gap-3 lg:flex">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent/10 text-accent">
                <Monitor className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-text">{t("devices.desktopTitle")}</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  {t("devices.desktopDesc")}
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-accent/25 bg-accent/[0.04] p-4 lg:mt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-accent">
                    {detectedArtifact?.icon ?? <Download className="h-4 w-4" />}
                  </span>
                  <div className="min-w-0">
                    <p className="text-[11px] text-faint">
                      {isMobileClient ? t("devices.desktopTitle") : t("devices.detectedFor")}
                    </p>
                    <p className="truncate text-sm font-semibold text-text">
                      {detectedLabel}
                      {detectedArtifact ? (
                        <span className="font-normal text-muted">
                          {" "}
                          · {detectedArtifact.files}
                        </span>
                      ) : null}
                    </p>
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => openDownloadPicker(isMobileClient ? null : detected)}
                >
                  <Download className="h-3.5 w-3.5" />
                  {isMobileClient
                    ? t("devices.downloadChoose")
                    : t("devices.downloadFor", { os: detectedLabel })}
                </Button>
              </div>
            </div>

            <div className="mt-3 space-y-1.5">
              {desktopArtifacts.map((artifact) => (
                <button
                  key={artifact.os}
                  type="button"
                  onClick={() => openDownloadPicker(artifact.os)}
                  className={cn(
                    "flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors",
                    artifact.os === detected
                      ? "border-accent/25 bg-accent/[0.04] text-text"
                      : "border-border bg-surface2/30 text-muted hover:border-border-strong hover:text-text",
                  )}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    {artifact.icon}
                    <span className="font-medium">{artifact.label}</span>
                    <span className="font-mono text-[10px] text-faint">{artifact.files}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-[11px] text-accent">
                    {artifact.os === detected ? (
                      <Badge tone="accent">
                        <Check className="h-3 w-3" />
                        {t("devices.detectedFor")}
                      </Badge>
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </span>
                </button>
              ))}
            </div>

            <a
              href={RELEASES_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {t("devices.allReleases")}
            </a>

            <div className="mt-auto pt-4">
              <p className="flex items-start gap-2 rounded-lg border border-border bg-surface2/40 px-3 py-2 text-[11px] leading-relaxed text-muted">
                <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
                {t("devices.deepLinkNote")}
              </p>
            </div>
          </Card>
        </div>
          </div>
        </section>

        <section className="order-1 space-y-2 sm:space-y-3 lg:order-2">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-muted sm:text-base sm:text-text">
                {t("devices.connectedTitle")}
                {devices.length > 0 ? (
                  <span className="ml-1.5 font-mono text-xs text-faint tabular-nums">
                    ({devices.length})
                  </span>
                ) : null}
              </h2>
              <p className="mt-0.5 hidden text-xs text-muted sm:block">
                {t("devices.connectedDesc")}
              </p>
              <p className="mt-0.5 hidden text-[11px] text-faint sm:block">
                {t("devices.reservedNames")}
              </p>
            </div>
          </div>
          {devicesQuery.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted">
              <Spinner className="h-4 w-4" />
              {t("common.loading")}
            </div>
          ) : devicesQuery.isError ? (
            <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
          ) : (
            <DeviceList devices={devices} />
          )}
        </section>
        </div>
      </div>
      <DesktopDownloadModal
        open={downloadModalOpen}
        onClose={() => setDownloadModalOpen(false)}
        initialOs={downloadModalOs}
        detectedOs={detected}
        detectedArch={detectedArch}
        installCommand={installCommand}
      />
    </div>
  );
}
