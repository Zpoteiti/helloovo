import { Link } from "react-router";
import { useI18n } from "../../lib/i18n";

export function AuthFooter({
  tab,
  onSwitch,
}: {
  tab: "login" | "signup" | "verify" | "forgot";
  onSwitch: (tab: "login" | "signup") => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <div className="mt-4 flex items-center justify-center gap-2 text-xs text-muted">
        {tab === "signup" ? (
          <>
            {t("auth.haveAccount")}
            <button
              type="button"
              onClick={() => onSwitch("login")}
              className="cursor-pointer font-medium text-accent hover:underline"
            >
              {t("auth.login")}
            </button>
          </>
        ) : tab === "login" ? (
          <>
            {t("auth.noAccount")}
            <button
              type="button"
              onClick={() => onSwitch("signup")}
              className="cursor-pointer font-medium text-accent hover:underline"
            >
              {t("auth.signup")}
            </button>
          </>
        ) : null}
      </div>
      <p className="mt-5 text-center text-[11px] leading-relaxed text-faint">
        {t("auth.legalPrefix")}{" "}
        <Link to="/privacy" className="text-muted underline-offset-2 hover:text-text hover:underline">
          {t("auth.privacy")}
        </Link>{" "}
        {t("auth.legalAnd")}{" "}
        <Link to="/terms" className="text-muted underline-offset-2 hover:text-text hover:underline">
          {t("auth.terms")}
        </Link>
      </p>
    </>
  );
}
