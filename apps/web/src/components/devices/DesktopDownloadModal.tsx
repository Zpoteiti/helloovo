import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Apple,
  Download,
  ExternalLink,
  Monitor,
  Terminal,
} from "lucide-react";
import type { ClientArch, ClientPlatform } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { Badge, CopyButton, Modal, cn } from "../ui";

export const RELEASES_URL = "https://github.com/Zpoteiti/helloovo/releases/latest";

export type DesktopOs = "win32" | "darwin" | "linux";

function releaseDownloadUrl(file: string): string {
  return `${RELEASES_URL}/download/${file}`;
}

function OptionCard({
  selected,
  onClick,
  title,
  description,
  badge,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  description: string;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "flex w-full cursor-pointer items-start justify-between gap-2 rounded-xl border p-3 text-left transition-colors",
        selected
          ? "border-accent/50 bg-accent/10 text-text"
          : "border-border bg-surface2/40 text-muted hover:border-border-strong hover:text-text",
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-text">{title}</span>
          {badge}
        </div>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{description}</p>
      </div>
    </button>
  );
}

function DownloadLinkRow({
  file,
  title,
  description,
  recommended = false,
}: {
  file: string;
  title: string;
  description: string;
  recommended?: boolean;
}) {
  const { t } = useI18n();
  return (
    <a
      href={releaseDownloadUrl(file)}
      target="_blank"
      rel="noreferrer noopener"
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3 transition-colors",
        recommended
          ? "border-accent/40 bg-accent/[0.06] hover:bg-accent/[0.11]"
          : "border-border bg-surface2/40 hover:border-border-strong hover:bg-surface2/70",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-xs font-semibold text-text">{title}</span>
          {recommended ? (
            <Badge tone="accent">{t("devices.pickerRecommended")}</Badge>
          ) : null}
        </div>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{description}</p>
        <p className="mt-0.5 truncate font-mono text-[10px] text-faint">{file}</p>
      </div>
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-bg">
        <Download className="h-3.5 w-3.5" />
        <span>{t("devices.pickerDownloadFile", { file: title })}</span>
      </span>
    </a>
  );
}

export function DesktopDownloadModal({
  open,
  onClose,
  initialOs,
  detectedOs,
  detectedArch,
  installCommand,
}: {
  open: boolean;
  onClose: () => void;
  initialOs: DesktopOs | null;
  detectedOs: ClientPlatform;
  detectedArch: ClientArch | null;
  installCommand: string;
}) {
  const { t } = useI18n();
  const [os, setOs] = useState<DesktopOs | null>(initialOs);
  const [linuxArch, setLinuxArch] = useState<"x64" | "arm">("x64");
  const [winArch, setWinArch] = useState<"x64" | "arm64">("x64");

  useEffect(() => {
    if (!open) return;
    setOs(initialOs);
    setLinuxArch(detectedArch === "arm64" || detectedArch === "armv7" ? "arm" : "x64");
    setWinArch(detectedArch === "arm64" ? "arm64" : "x64");
  }, [open, initialOs, detectedArch]);

  const osOptions: Array<{ id: DesktopOs; label: string; icon: ReactNode }> = [
    { id: "darwin", label: t("devices.macos"), icon: <Apple className="h-3.5 w-3.5" /> },
    { id: "win32", label: t("devices.windows"), icon: <Monitor className="h-3.5 w-3.5" /> },
    { id: "linux", label: t("devices.linux"), icon: <Terminal className="h-3.5 w-3.5" /> },
  ];

  const isDetectedX64 = detectedArch === "x64";
  const isDetectedArm = detectedArch === "arm64" || detectedArch === "armv7";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("devices.pickerTitle")}
      description={t("devices.pickerSubtitle")}
      maxWidth="max-w-lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-faint">{t("devices.pickerChecksumNote")}</p>
          <a
            href={RELEASES_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("devices.pickerAllReleases")}
          </a>
        </div>
      }
    >
      <div className="max-h-[65dvh] space-y-4 overflow-y-auto pr-0.5">
        {detectedOs === "mobile" && os === null ? (
          <p className="rounded-lg border border-border bg-surface2/50 px-3 py-2 text-xs text-muted">
            {t("devices.mobileHint")}
          </p>
        ) : null}

        <div className="space-y-2">
          <p className="text-xs font-medium text-text">{t("devices.pickerOsPrompt")}</p>
          <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-border bg-surface2/60 p-1">
            {osOptions.map((item) => {
              const active = os === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setOs(item.id)}
                  aria-pressed={active}
                  className={cn(
                    "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium transition-colors",
                    active
                      ? "bg-accent/15 text-accent"
                      : "text-muted hover:bg-surface3 hover:text-text",
                  )}
                >
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {os === "linux" ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-text">{t("devices.pickerArchPrompt")}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <OptionCard
                  selected={linuxArch === "x64"}
                  onClick={() => setLinuxArch("x64")}
                  title={t("devices.pickerLinuxX64")}
                  description={t("devices.pickerLinuxX64Desc")}
                  badge={
                    isDetectedX64 && detectedOs === "linux" ? (
                      <Badge tone="accent">{t("devices.pickerDetected")}</Badge>
                    ) : undefined
                  }
                />
                <OptionCard
                  selected={linuxArch === "arm"}
                  onClick={() => setLinuxArch("arm")}
                  title={t("devices.pickerLinuxArm")}
                  description={t("devices.pickerLinuxArmDesc")}
                  badge={
                    isDetectedArm && detectedOs === "linux" ? (
                      <Badge tone="accent">{t("devices.pickerDetected")}</Badge>
                    ) : undefined
                  }
                />
              </div>
            </div>

            {linuxArch === "x64" ? (
              <div className="space-y-2">
                <p className="text-xs font-medium text-text">
                  {t("devices.pickerLinuxDistroPrompt")}
                </p>
                <div className="space-y-2">
                  <DownloadLinkRow
                    file="helloovo-Linux-x64.deb"
                    title={t("devices.deb")}
                    description={t("devices.pickerDebDesc")}
                    recommended
                  />
                  <DownloadLinkRow
                    file="helloovo-Linux-x64.rpm"
                    title={t("devices.rpm")}
                    description={t("devices.pickerRpmDesc")}
                  />
                  <DownloadLinkRow
                    file="helloovo-Linux-x64.AppImage"
                    title={t("devices.appImage")}
                    description={t("devices.pickerAppImageDesc")}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2.5 rounded-xl border border-border bg-surface2/45 p-3.5">
                <p className="text-xs leading-relaxed text-muted">
                  {t("devices.pickerLinuxArmNote")}
                </p>
                <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-bg/70 px-3 py-2">
                  <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-accent">
                    {installCommand}
                  </code>
                  <CopyButton text={installCommand} className="shrink-0" />
                </div>
              </div>
            )}
          </div>
        ) : null}

        {os === "darwin" ? (
          <div className="space-y-2.5">
            <div>
              <p className="text-xs font-medium text-text">{t("devices.pickerMacChipPrompt")}</p>
              <p className="mt-0.5 text-[11px] text-faint">{t("devices.pickerMacChipHint")}</p>
            </div>
            <div className="space-y-2">
              <DownloadLinkRow
                file="helloovo-macOS-arm64.dmg"
                title={t("devices.pickerMacArm")}
                description={t("devices.pickerMacArmDesc")}
                recommended={detectedOs !== "darwin" || isDetectedArm || !isDetectedX64}
              />
              <DownloadLinkRow
                file="helloovo-macOS-x64.dmg"
                title={t("devices.pickerMacIntel")}
                description={t("devices.pickerMacIntelDesc")}
                recommended={detectedOs === "darwin" && isDetectedX64}
              />
            </div>
          </div>
        ) : null}

        {os === "win32" ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-text">{t("devices.pickerArchPrompt")}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <OptionCard
                  selected={winArch === "x64"}
                  onClick={() => setWinArch("x64")}
                  title={t("devices.pickerWinX64")}
                  description={t("devices.pickerWinX64Desc")}
                  badge={
                    isDetectedX64 && detectedOs === "win32" ? (
                      <Badge tone="accent">{t("devices.pickerDetected")}</Badge>
                    ) : undefined
                  }
                />
                <OptionCard
                  selected={winArch === "arm64"}
                  onClick={() => setWinArch("arm64")}
                  title={t("devices.pickerWinArm")}
                  description={t("devices.pickerWinArmDesc")}
                  badge={
                    detectedArch === "arm64" && detectedOs === "win32" ? (
                      <Badge tone="accent">{t("devices.pickerDetected")}</Badge>
                    ) : undefined
                  }
                />
              </div>
            </div>

            {winArch === "x64" ? (
              <DownloadLinkRow
                file="helloovo-Windows-x64-setup.exe"
                title={t("devices.exe")}
                description={t("devices.pickerWinX64Desc")}
                recommended
              />
            ) : (
              <div className="rounded-xl border border-border bg-surface2/45 p-3.5 text-xs leading-relaxed text-muted">
                {t("devices.pickerWinArmNote")}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
