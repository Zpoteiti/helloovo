import { useI18n } from "../../lib/i18n";
import { Button, Spinner, cn } from "../ui";

export function oauthLabel(provider: string): string {
  if (provider.toLowerCase() === "google") return "Google";
  if (provider.toLowerCase() === "discord") return "Discord";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function OAuthButtons({
  providers,
  busy,
  onOAuth,
}: {
  providers: string[];
  busy: string | null;
  onOAuth: (provider: string) => void;
}) {
  const { t } = useI18n();
  if (providers.length === 0) return null;
  return (
    <>
      <div className="flex items-center gap-3 py-1">
        <span className="h-px flex-1 bg-border" />
        <span className="text-[11px] text-faint">{t("auth.or")}</span>
        <span className="h-px flex-1 bg-border" />
      </div>
      <div className="grid gap-2">
        {providers.map((provider) => {
          const lower = provider.toLowerCase();
          return (
            <Button
              key={provider}
              variant="secondary"
              size="md"
              className="w-full"
              onClick={() => onOAuth(provider)}
              disabled={busy !== null}
            >
              {busy === `oauth-${provider}` ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <span
                  className={cn(
                    "flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold text-white",
                    lower === "discord" ? "bg-[#5865F2]" : "bg-[#1a73e8]",
                  )}
                >
                  {oauthLabel(provider).charAt(0)}
                </span>
              )}
              {t("auth.continueWith", { provider: oauthLabel(provider) })}
            </Button>
          );
        })}
      </div>
    </>
  );
}
