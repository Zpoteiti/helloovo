import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileJson, Plus, RefreshCw, Save } from "lucide-react";
import { SETTINGS_FILE, SETTINGS_KEY_PROMPT } from "@helloovo/shared";
import { api, ApiError } from "../../lib/api";
import { sessionQuery, useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import { editSettingsDraft, formatSettings, parseSettingsDraft } from "../../lib/settingsFile";
import { Button, Card, Field, Input, InlineAlert, Select, Spinner } from "../ui";

export function SettingsFile() {
  const { me } = useAuth();
  return me ? <Editor key={me.user.id} userId={me.user.id} /> : null;
}

function Editor({ userId }: { userId: string }) {
  const { t, setLang } = useI18n();
  const client = useQueryClient();
  const key = ["settings-file", userId];
  const file = useQuery({ queryKey: key, queryFn: api.settings, gcTime: 0, refetchOnWindowFocus: false });
  const owners = file.data?.managedOrganizations ?? [];
  const [orgId, setOrgId] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<"idle" | "busy" | "saved" | "conflict" | "failed">("idle");
  const lines = useRef<HTMLPreElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const text = draft ?? (file.data ? formatSettings(file.data) : "");
  const parsed = useMemo(() => parseSettingsDraft(text), [text]);
  const busy = status === "busy";
  const changed = draft !== null && draft !== formatSettings(file.data);
  const dirty = changed || Object.values(inputs).some(Boolean);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  const write = (next: string) => {
    const edit = editSettingsDraft(next, inputs);
    setDraft(edit.text); setInputs(edit.inputs); setStatus("idle");
  };
  const reset = async () => {
    if (dirty && !window.confirm(t("settings.fileDiscard"))) return;
    const loaded = await file.refetch();
    if (loaded.isError) { setStatus("failed"); return; }
    setDraft(null); setInputs({}); setOrgId(""); setStatus("idle");
  };
  const add = () => {
    if (!parsed.document) return;
    const provider = { orgId: orgId || null, label: "OpenAI", provider: "openai", capability: "chat",
      baseUrl: null, modelIds: [], apiKey: SETTINGS_KEY_PROMPT };
    write(formatSettings({ ...parsed.document, providers: [...parsed.document.providers, provider] }));
    requestAnimationFrame(() => {
      if (editor.current) { editor.current.focus(); editor.current.scrollTop = editor.current.scrollHeight; }
    });
  };
  const save = async () => {
    if (!parsed.document || busy) return;
    const secrets: Record<string, string> = {};
    for (const prompt of parsed.prompts) secrets[prompt.field] = (inputs[prompt.id] ?? "").trim();
    // Avoid mutation caches, local storage and error messages containing raw input.
    setStatus("busy"); setDraft(formatSettings(parsed.document)); setInputs({});
    try {
      const fresh = await api.saveSettings(parsed.document, secrets);
      if (client.getQueryData(sessionQuery.queryKey)?.user.id !== userId) return;
      client.setQueryData(key, fresh);
      setDraft(null); setStatus("saved"); setLang(fresh.language);
      for (const topic of ["me", "credentials", "voice-models", "automations"]) {
        void client.invalidateQueries({ queryKey: [topic] });
      }
    } catch (error) {
      setStatus(error instanceof ApiError && error.status === 409 ? "conflict" : "failed");
    }
  };
  if (file.isLoading) return <Spinner />;
  if (!file.data) return <Button onClick={() => void reset()}>{t("common.retry")}</Button>;
  const needsKey = parsed.prompts?.some(({ id }) => !inputs[id]?.trim());

  return <section className="space-y-3">
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-3 sm:p-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <FileJson className="h-4 w-4 text-accent" /><code>{SETTINGS_FILE}</code>
          {dirty && <span className="size-2 rounded-full bg-warning" aria-label={t("settings.fileDirty")} />}
        </h2>
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => void reset()}><RefreshCw className="size-3.5" />{t("common.refresh")}</Button>
          <Button size="sm" variant="primary" disabled={busy || !dirty || !parsed.document || needsKey} onClick={() => void save()}>
            {busy ? <Spinner /> : <Save className="size-3.5" />}{t("common.save")}
          </Button>
        </div>
      </div>
      <div className="flex h-[min(52vh,32rem)] min-h-60 resize-y overflow-hidden bg-surface2/50 font-mono text-xs leading-6 focus-within:ring-1 focus-within:ring-inset focus-within:ring-accent sm:text-[13px]">
        <pre ref={lines} aria-hidden="true" className="min-w-9 shrink-0 select-none overflow-hidden border-r border-border px-2 py-3 text-right text-faint sm:min-w-12">
          {text.split("\n").map((_, i) => i + 1).join("\n")}
        </pre>
        <textarea ref={editor} value={text} onChange={(e) => write(e.target.value)} disabled={busy}
          onScroll={(e) => { if (lines.current) lines.current.scrollTop = e.currentTarget.scrollTop; }}
          aria-label={SETTINGS_FILE} wrap="off" spellCheck={false} autoCorrect="off" autoCapitalize="none" autoComplete="off"
          className="min-w-0 flex-1 resize-none overflow-auto bg-transparent p-3 font-mono leading-6 text-text outline-none" />
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border p-3">
        <Select aria-label={t("settings.providerOwner")} value={orgId} onChange={(e) => setOrgId(e.target.value)} disabled={busy}>
          <option value="">{t("workspace.personal")}</option>
          {owners.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
        </Select>
        <Button size="sm" onClick={add} disabled={busy || !parsed.document}><Plus className="size-4" />{t("settings.fileAddProvider")}</Button>
      </div>
    </Card>
    <div role="status">
      {parsed.error === "json" && <InlineAlert tone="error">{t("settings.fileJsonError", { line: parsed.line })}</InlineAlert>}
      {parsed.error === "schema" && <InlineAlert tone="error">{t("settings.fileFieldError", { field: parsed.path })}</InlineAlert>}
      {status === "saved" && <InlineAlert tone="success">{t("common.saved")}</InlineAlert>}
      {status === "conflict" && <InlineAlert tone="warning">{t("settings.fileConflict")}</InlineAlert>}
      {status === "failed" && <InlineAlert tone="error">{t("settings.fileFailed")}</InlineAlert>}
    </div>
    <p className="text-xs leading-relaxed text-faint">{t("settings.fileSecretHint")}</p>
    {parsed.prompts?.map(({ provider, id }) => <Field key={id}
      label={[provider.label, owners.find((o) => o.id === provider.orgId)?.name ?? provider.orgId ?? t("workspace.personal"),
        provider.baseUrl ?? provider.provider].join(" · ")}>
      <Input type="password" placeholder="API Key" autoComplete="new-password" maxLength={16384} value={inputs[id] ?? ""}
        onChange={(e) => setInputs({ ...inputs, [id]: e.target.value })} disabled={busy} />
    </Field>)}
  </section>;
}
