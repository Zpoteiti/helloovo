import { useRef, useState } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Plug, Trash2 } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, InlineAlert, Spinner, cn } from "../ui";

type Server = Awaited<ReturnType<typeof api.getDeviceLocalMcp>>["servers"][number];

export function useDeviceMcpFeedback() {
  const latest = useRef(0);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const begin = () => {
    const id = ++latest.current;
    setMessage(undefined);
    return (text: string, error = false) => {
      if (id === latest.current) setMessage({ text, error });
    };
  };
  const alert = message && (
    <InlineAlert tone={message.error ? "error" : "success"}>{message.text}</InlineAlert>
  );
  return { begin, alert };
}

interface ListProps {
  deviceId: string;
  servers: Server[];
  manage?: boolean;
  begin: ReturnType<typeof useDeviceMcpFeedback>["begin"];
}

export function DeviceMcpServers({ servers, ...props }: ListProps) {
  return servers.map((server) => (
    <ServerRow
      key={JSON.stringify([props.deviceId, server.name, server.transport, server.oauth, server.status])}
      server={server}
      {...props}
    />
  ));
}

function ServerRow({ deviceId, server, begin, manage }: Omit<ListProps, "servers"> & { server: Server }) {
  const zh = useI18n().lang === "zh";
  const client = useQueryClient();
  const { name, status, tools } = server;
  const mutationKey = ["deviceLocalMcp", deviceId, name];
  const busy = useIsMutating({ mutationKey }) > 0;
  const canAuthorize = server.oauth && status !== "connected";
  const action = useMutation({
    mutationKey,
    networkMode: "always",
    mutationFn: async (kind: "authorize" | "remove") => {
      if (kind === "authorize") return api.startDeviceLocalMcpOAuth(deviceId, name);
      await api.deleteDeviceLocalMcp(deviceId, name);
      return null;
    },
    onSuccess: (result) => {
      if (!result || result.status === "connected") {
        void client.invalidateQueries({ queryKey: ["deviceLocalMcp", deviceId] });
      }
    },
  });
  const authUrl = canAuthorize && !busy && action.data?.status !== "connected" && action.data?.authUrl;

  function run(kind: "authorize" | "remove") {
    if (client.isMutating({ mutationKey })) return;
    const report = begin();
    // Per-call callbacks detach when this device or server disappears. A late
    // response can refresh the cache but must not open a browser for a closed dialog.
    action.mutate(kind, {
      onSuccess: (result) => {
        if (!result) return report(zh ? `已移除 ${name}` : `Removed ${name}`);
        if (result.status === "connected") return report(zh ? `${name} 已连接` : `${name} connected`);
        if (result.authUrl) {
          window.open(result.authUrl, "_blank", "noopener,noreferrer");
          report(zh
            ? manage
              ? `请在打开的浏览器完成 ${name} 授权（10 分钟内有效，支持跨设备回调）。`
              : `请在打开的浏览器完成 ${name} 授权（10 分钟内有效，通过服务器中继回调）。`
            : manage
              ? `Finish authorizing ${name} in your browser (valid for 10 min, relayed over WSS).`
              : `Finish authorizing ${name} in your browser (10 min TTL, relayed over WSS).`,
          );
        } else if (result.error) report(result.error, true);
      },
      onError: (error) => {
        const fallback = kind === "remove"
          ? zh ? "删除失败" : "Failed to remove server"
          : zh ? "发起授权失败" : "Failed to start OAuth";
        report(errorText(error, fallback), true);
      },
    });
  }

  return (
    <div className={cn(
      "flex items-start justify-between gap-2 rounded-lg border p-3",
      manage ? "border-border bg-surface2/50" : "flex-wrap border-border/80 bg-surface2/40",
    )}>
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Plug className="h-3.5 w-3.5 text-muted" />
          <span className="font-mono text-xs font-medium text-text">{name}</span>
          <Badge>{server.transport}</Badge>
          {!manage && server.oauth && <Badge tone="info">OAuth</Badge>}
          <Badge tone={status === "connected" ? "success" : status === "error" ? "danger" : "warning"}>
            {status}
          </Badge>
        </div>
        {tools.length > 0 && (
          <p className="text-[11px] text-faint">
            {tools.length} {zh ? "个工具：" : "tools: "}
            {tools.slice(0, 6).map((tool) => tool.name).join(", ")}
            {tools.length > 6 ? "…" : ""}
          </p>
        )}
        {server.error && <p className="text-[11px] text-danger">{server.error}</p>}
        {authUrl && (
          <a
            href={authUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[11px] font-medium text-accent underline underline-offset-2"
          >
            <ExternalLink className="h-3 w-3" />
            {zh ? "打开授权页面" : "Open authorization page"}
          </a>
        )}
      </div>
      {(canAuthorize || manage) && (
        <div className="flex shrink-0 items-center gap-1">
          {canAuthorize && (
            <Button size="sm" disabled={busy} onClick={() => run("authorize")}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : zh ? "授权" : "Authorize"}
            </Button>
          )}
          {manage && (
            <Button
              size="iconSm"
              variant="ghost"
              disabled={busy}
              onClick={() => run("remove")}
              title={zh ? "移除" : "Remove"}
            >
              {busy ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
