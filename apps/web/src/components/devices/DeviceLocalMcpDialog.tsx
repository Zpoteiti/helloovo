import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Plug, Plus, Trash2 } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, Field, InlineAlert, Input, Modal, Select, Spinner } from "../ui";

export function DeviceLocalMcpDialog({
  open,
  onClose,
  deviceId,
  deviceName,
}: {
  open: boolean;
  onClose: () => void;
  deviceId: string;
  deviceName: string;
}) {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http" | "sse">("stdio");
  const [command, setCommand] = useState("uvx");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [oauth, setOauth] = useState(false);
  const [cwd, setCwd] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [authUrlByName, setAuthUrlByName] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ["deviceLocalMcp", deviceId],
    queryFn: () => api.getDeviceLocalMcp(deviceId),
    enabled: open,
    retry: false,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["deviceLocalMcp", deviceId] });
  };

  const handleSave = async () => {
    setError(null);
    setNotice(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(zh ? "请输入 MCP 名称" : "Server name is required");
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setError(zh ? "stdio 模式需要填写命令" : "Command is required for stdio");
      return;
    }
    if (transport !== "stdio" && !url.trim()) {
      setError(zh ? "http/sse 模式需要填写 URL" : "URL is required for http/sse");
      return;
    }
    setSaving(true);
    try {
      const args = argsText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const res = await api.upsertDeviceLocalMcp(deviceId, {
        name: trimmedName,
        transport,
        ...(transport === "stdio"
          ? {
              command: command.trim(),
              args,
              ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
            }
          : { url: url.trim(), ...(oauth ? { oauth: true } : {}) }),
      });
      setName("");
      setArgsText("");
      setUrl("");
      setOauth(false);
      setCwd("");
      setNotice(
        res.server.status === "connected"
          ? zh
            ? `已连接 ${res.server.name}（发现 ${res.server.tools.length} 个工具）`
            : `Connected ${res.server.name} (${res.server.tools.length} tools)`
          : res.server.error
            ? `${res.server.name}: ${res.server.status} (${res.server.error})`
            : `${res.server.name}: ${res.server.status}`,
      );
      refresh();
    } catch (err) {
      setError(errorText(err, zh ? "保存失败" : "Failed to save server"));
    } finally {
      setSaving(false);
    }
  };

  const handleAuthorize = async (serverName: string) => {
    setError(null);
    setNotice(null);
    setBusyName(serverName);
    try {
      const res = await api.startDeviceLocalMcpOAuth(deviceId, serverName);
      if (res.status === "connected") {
        setNotice(zh ? `${serverName} 已连接` : `${serverName} connected`);
        refresh();
        return;
      }
      if (res.authUrl) {
        setAuthUrlByName((prev) => ({ ...prev, [serverName]: res.authUrl! }));
        window.open(res.authUrl, "_blank", "noopener,noreferrer");
        setNotice(
          zh
            ? `请在打开的浏览器完成 ${serverName} 授权（10 分钟内有效，支持跨设备回调）。`
            : `Finish authorizing ${serverName} in your browser (valid for 10 min, relayed over WSS).`,
        );
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(errorText(err, zh ? "发起授权失败" : "Failed to start OAuth"));
    } finally {
      setBusyName(null);
    }
  };

  const handleDelete = async (serverName: string) => {
    setError(null);
    setNotice(null);
    setBusyName(serverName);
    try {
      await api.deleteDeviceLocalMcp(deviceId, serverName);
      setNotice(zh ? `已移除 ${serverName}` : `Removed ${serverName}`);
      refresh();
    } catch (err) {
      setError(errorText(err, zh ? "删除失败" : "Failed to remove server"));
    } finally {
      setBusyName(null);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={zh ? `本地 MCP · ${deviceName}` : `Local MCP · ${deviceName}`}
      description={
        zh
          ? "管理此设备 ~/.helloovo/mcp.json 中的本地 stdio / HTTP / SSE MCP 服务，保存后自动重载并同步至 tool_search。"
          : "Manage local stdio / HTTP / SSE MCP servers in ~/.helloovo/mcp.json on this device. Changes reload and sync to tool_search automatically."
      }
      maxWidth="max-w-xl"
    >
      <div className="space-y-4">
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">
              {zh ? "已配置服务" : "Configured servers"}
            </span>
            <Button size="sm" variant="ghost" onClick={refresh} disabled={listQuery.isFetching}>
              {listQuery.isFetching ? <Spinner className="h-3.5 w-3.5" /> : zh ? "刷新" : "Refresh"}
            </Button>
          </div>
          {listQuery.isLoading ? (
            <div className="flex items-center gap-2 text-xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              {zh ? "读取设备配置中…" : "Loading device config…"}
            </div>
          ) : listQuery.isError ? (
            <InlineAlert tone="error">
              {errorText(listQuery.error, zh ? "无法读取设备本地 MCP" : "Failed to load local MCP")}
            </InlineAlert>
          ) : (listQuery.data?.servers.length ?? 0) === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-faint">
              {zh ? "暂无本地 MCP 服务" : "No local MCP servers configured yet."}
            </p>
          ) : (
            <div className="space-y-2">
              {listQuery.data!.servers.map((srv) => (
                <div
                  key={srv.name}
                  className="flex items-start justify-between gap-2 rounded-lg border border-border bg-surface2/50 p-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Plug className="h-3.5 w-3.5 text-muted" />
                      <span className="font-mono text-xs font-medium text-text">{srv.name}</span>
                      <Badge tone="default">{srv.transport}</Badge>
                      <Badge
                        tone={
                          srv.status === "connected"
                            ? "success"
                            : srv.status === "error"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {srv.status}
                      </Badge>
                    </div>
                    {srv.tools.length > 0 ? (
                      <p className="text-[11px] text-faint">
                        {srv.tools.length} {zh ? "个工具：" : "tools: "}
                        {srv.tools
                          .slice(0, 6)
                          .map((t) => t.name)
                          .join(", ")}
                        {srv.tools.length > 6 ? "…" : ""}
                      </p>
                    ) : null}
                    {srv.error ? (
                      <p className="text-[11px] text-danger">{srv.error}</p>
                    ) : null}
                    {authUrlByName[srv.name] ? (
                      <a
                        href={authUrlByName[srv.name]}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-accent underline underline-offset-2"
                      >
                        <ExternalLink className="h-3 w-3" />
                        {zh ? "打开授权页面" : "Open authorization page"}
                      </a>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {srv.oauth && srv.status !== "connected" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busyName === srv.name}
                        onClick={() => void handleAuthorize(srv.name)}
                      >
                        {busyName === srv.name ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          zh ? "授权" : "Authorize"
                        )}
                      </Button>
                    ) : null}
                    <Button
                      size="iconSm"
                      variant="ghost"
                      disabled={busyName === srv.name}
                      onClick={() => void handleDelete(srv.name)}
                      title={zh ? "移除" : "Remove"}
                    >
                      {busyName === srv.name ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-3 border-t border-border pt-3">
          <p className="text-xs font-medium text-muted">
            {zh ? "添加 / 更新本地 MCP" : "Add or update local MCP"}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={zh ? "名称" : "Name"}>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="blender"
              />
            </Field>
            <Field label={zh ? "传输方式" : "Transport"}>
              <Select
                value={transport}
                onChange={(e) => setTransport(e.target.value as "stdio" | "http" | "sse")}
              >
                <option value="stdio">stdio</option>
                <option value="http">http</option>
                <option value="sse">sse</option>
              </Select>
            </Field>
          </div>
          {transport === "stdio" ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={zh ? "命令" : "Command"}>
                  <Input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="uvx"
                  />
                </Field>
                <Field label={zh ? "工作目录（可选）" : "Working dir (optional)"}>
                  <Input
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder="/path/to/dir"
                  />
                </Field>
              </div>
              <Field label={zh ? "参数（空格分隔）" : "Arguments (space-separated)"}>
                <Input
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="blender-mcp"
                />
              </Field>
            </>
          ) : (
            <div className="space-y-2.5">
              <Field label={zh ? "端点 URL（支持 localhost）" : "Endpoint URL (localhost allowed)"}>
                <Input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://connect.composio.dev/mcp"
                />
              </Field>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={oauth}
                  onChange={(e) => setOauth(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-border accent-accent"
                />
                <span>
                  {zh
                    ? "启用 OAuth 2.1（通过服务器中继回调，Token 仅存此设备）"
                    : "Enable OAuth 2.1 (Server-Relayed callback; tokens stay on this device)"}
                </span>
              </label>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {zh ? "关闭" : "Close"}
            </Button>
            <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
              {saving ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {zh ? "保存并重载" : "Save & reload"}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
