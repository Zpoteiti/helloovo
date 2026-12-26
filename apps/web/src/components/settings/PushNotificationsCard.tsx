import { useEffect, useState } from "react";
import { Bell, BellOff, Send } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, Card, InlineAlert, Spinner } from "../ui";

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isIosNonStandalone(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return !standalone;
}

export function PushNotificationsCard() {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const supported =
    typeof window !== "undefined" &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    "PushManager" in window;

  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported) return;
    let active = true;
    void navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => {
        if (active) setSubscribed(Boolean(sub));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [supported]);

  const enable = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setError(
          zh
            ? "浏览器通知权限被拒绝，请在系统/站点设置中开启。"
            : "Notification permission was denied.",
        );
        return;
      }
      const cfg = await api.getPushConfig();
      const reg = await navigator.serviceWorker.ready;
      const expectedKey = urlBase64ToUint8Array(cfg.publicKey);
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const existingKey = sub.options?.applicationServerKey
          ? new Uint8Array(sub.options.applicationServerKey)
          : null;
        if (existingKey && !uint8ArraysEqual(existingKey, expectedKey)) {
          await sub.unsubscribe().catch(() => undefined);
          sub = null;
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        });
      }
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error(zh ? "浏览器返回的推送订阅格式无效" : "Invalid push subscription returned");
      }
      await api.subscribePush({
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
      setSubscribed(true);
      setNotice(zh ? "已开启推送通知（审批和消息提醒）" : "Push notifications enabled");
    } catch (err) {
      setError(errorText(err, zh ? "开启推送失败" : "Failed to enable push notifications"));
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        const endpoint = sub.endpoint;
        await api.unsubscribePush(endpoint).catch(() => undefined);
        await sub.unsubscribe().catch(() => undefined);
      }
      setSubscribed(false);
      setNotice(zh ? "已关闭此设备的推送通知" : "Push notifications disabled on this device");
    } catch (err) {
      setError(errorText(err, zh ? "关闭推送失败" : "Failed to disable push notifications"));
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.sendTestPush();
      setNotice(
        res.sent > 0
          ? zh
            ? `已发送测试通知（${res.sent} 台设备）`
            : `Test notification sent (${res.sent} device(s))`
          : zh
            ? "未找到有效订阅，请先点击开启"
            : "No active subscription found",
      );
    } catch (err) {
      setError(errorText(err, zh ? "发送测试通知失败" : "Failed to send test notification"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
            {subscribed ? <Bell className="h-4 w-4" /> : <BellOff className="h-4 w-4" />}
          </span>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-text">
                {zh ? "推送通知（PWA）" : "Push notifications (PWA)"}
              </h3>
              <Badge tone={subscribed ? "success" : "default"}>
                {subscribed ? (zh ? "已开启" : "Active") : zh ? "未开启" : "Off"}
              </Badge>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              {zh
                ? "在手机或桌面后台接收 HITL 审批提醒（直达安全确认弹窗）以及新回复 / 定时任务提醒。iOS Safari 请先「添加到主屏幕」再开启。"
                : "Receive background alerts for HITL approvals (deep-linked straight to the confirmation modal) and new replies/automations. On iOS Safari, add helloovo to your Home Screen first."}
            </p>
          </div>
        </div>
        {supported ? (
          <div className="flex flex-wrap items-center gap-2">
            {subscribed ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => void sendTest()} disabled={busy}>
                  <Send className="h-3.5 w-3.5" />
                  {zh ? "发送测试" : "Send test"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void disable()} disabled={busy}>
                  {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
                  {zh ? "关闭" : "Disable"}
                </Button>
              </>
            ) : (
              <Button size="sm" variant="primary" onClick={() => void enable()} disabled={busy}>
                {busy ? <Spinner className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
                {zh ? "开启推送" : "Enable push"}
              </Button>
            )}
          </div>
        ) : isIosNonStandalone() ? (
          <Badge tone="warning">
            {zh ? "请先添加到主屏幕" : "Add to Home Screen first"}
          </Badge>
        ) : (
          <Badge tone="warning">{zh ? "当前浏览器不支持" : "Not supported"}</Badge>
        )}
      </div>
      {error ? (
        <div className="mt-3">
          <InlineAlert tone="error">{error}</InlineAlert>
        </div>
      ) : null}
      {notice ? (
        <div className="mt-3">
          <InlineAlert tone="success">{notice}</InlineAlert>
        </div>
      ) : null}
    </Card>
  );
}
