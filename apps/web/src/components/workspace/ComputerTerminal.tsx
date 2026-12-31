import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Terminal } from "@xterm/xterm";
import { TerminalEventSchema, type ComputerStatus, type TerminalInput, type TerminalSummary } from "@helloovo/shared";
import { Hand, OctagonX, Power, RefreshCw, Save } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, InlineAlert, Spinner, cn } from "../ui";

type Control = TerminalSummary["controller"];
function blockHostRequests(terminal: Terminal) {
  const p = terminal.parser;
  const block = () => true;
  p.registerOscHandler(52, block);
  for (const id of [4, 10, 11, 12]) p.registerOscHandler(id, data => data.includes("?"));
  p.registerEscHandler({ final: "Z" }, block);
  for (const id of [{ final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" },
    { final: "n" }, { prefix: "?", final: "n" }, { prefix: ">", final: "q" },
    { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, { prefix: "?", final: "u" }]) {
    p.registerCsiHandler(id, block);
  }
  for (const intermediates of ["$", "+"]) p.registerDcsHandler({ intermediates, final: "q" }, block);
}

export function TerminalShell({ ref, target, active, compute, onReady, onEnd }: {
  ref?: Ref<{ focus: () => void }>;
  target: string;
  active: boolean;
  compute?: ComputerStatus["compute"];
  onReady: (id: string) => void;
  onEnd: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [status, setStatus] = useState<"waiting" | "open" | "closed">("waiting");
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (status !== "waiting") { setSlow(false); return; }
    const timer = window.setTimeout(() => setSlow(true), 4_000);
    return () => window.clearTimeout(timer);
  }, [status]);
  const [control, setControl] = useState<Control>();
  const [message, setMessage] = useState("");
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const measure = () => setInset(viewport.scale > 1.05 ? 0 :
      Math.max(0, Math.round(innerHeight - viewport.height - viewport.offsetTop)));
    viewport.addEventListener("resize", measure);
    measure();
    return () => viewport.removeEventListener("resize", measure);
  }, []);
  const host = useRef<HTMLDivElement>(null);
  const props = useRef({ onReady, onEnd, t });
  const shell = useRef<Terminal | null>(null);
  const interactive = active && status === "open" && control === "user";
  useImperativeHandle(ref, () => ({
    focus() { if (interactive) shell.current?.focus(); },
  }), [interactive]);
  useEffect(() => {
    if (interactive) shell.current?.focus();
  }, [interactive]);
  const initial = useRef(target);
  const retry = useRef<() => void>(() => undefined);
  const send = useRef<(cmd: TerminalInput) => void>(() => undefined);
  useEffect(() => { props.current = { onReady, onEnd, t }; });
  useEffect(() => {
    let disposed = false, canWrite = false, seq = 0, offset = 0n;
    let session = initial.current;
    let ws: WebSocket | undefined, x: Terminal | undefined, observer: ResizeObserver | undefined;
    const refresh = () => { void client.invalidateQueries({ queryKey: ["computer"] }); };
    const fail = (code: string) => {
      canWrite = false; setStatus("closed"); setMessage(code);
      if (x) x.options.disableStdin = true;
    };
    const paste = (e: ClipboardEvent) => {
      if (canWrite && /[\r\n]/.test(e.clipboardData?.getData("text") ?? "") &&
        !window.confirm(props.current.t("terminal.pasteWarning"))) {
        e.stopImmediatePropagation(); e.preventDefault();
      }
    };
    const init = async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed || !host.current) return;
      const root = host.current;
      const fit = new FitAddon();
      const term = x = new Terminal({ theme: { background: "#0d1016", foreground: "#e1e6ee", cursor: "#2dd4bf" },
        fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace', fontSize: innerWidth < 640 ? 12 : 14,
        scrollback: 5000, cursorBlink: true, disableStdin: true, allowProposedApi: false });
      shell.current = term;
      term.loadAddon(fit); blockHostRequests(term); term.open(root);
      root.addEventListener("paste", paste, true);
      send.current = cmd => {
        if (ws?.readyState !== WebSocket.OPEN) return;
        if (cmd.type === "control") { canWrite = false; term.options.disableStdin = true; }
        if (cmd.type === "input") setMessage(m => m === "saved" ? "" : m);
        ws.send(JSON.stringify(cmd));
      };
      const size = () => {
        if (root.clientWidth < 36 || root.clientHeight < 36) return;
        fit.fit();
        if (canWrite) send.current({ type: "resize", cols: Math.max(2, Math.min(512, term.cols)), rows: Math.max(2, Math.min(256, term.rows)) });
      };
      observer = new ResizeObserver(size); observer.observe(root);
      term.onData(data => {
        if (!canWrite) return;
        for (let i = 0; i < data.length;) {
          let end = Math.min(i + 8000, data.length);
          if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
          send.current({ type: "input", data: data.slice(i, end) }); i = end;
        }
      });
      const connect = () => {
        if (disposed || ws && ws.readyState < WebSocket.CLOSING) return;
        setStatus("waiting"); setMessage("");
        const token = ++seq;
        const address = new URL("/ws/computer/terminal", location.href);
        address.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        address.search = new URLSearchParams({ session, since: String(offset) }).toString();
        ws = new WebSocket(address);
        ws.binaryType = "arraybuffer";
        ws.onmessage = ev => {
          if (disposed || token !== seq) return;
          if (ev.data instanceof ArrayBuffer) {
            if (ev.data.byteLength < 8) return;
            const start = new DataView(ev.data).getBigUint64(0), bytes = new Uint8Array(ev.data, 8);
            if (start > offset) setMessage("gap");
            if (start + BigInt(bytes.length) > offset) {
              term.write(bytes.subarray(start < offset ? Number(offset - start) : 0));
              offset = start + BigInt(bytes.length);
            }
            return;
          }
          let event;
          try { event = TerminalEventSchema.parse(JSON.parse(String(ev.data))); }
          catch { fail("protocol"); ws?.close(); return; }
          if (event.type === "error") { setMessage(event.code); return; }
          if (event.type === "exit") { props.current.onEnd(); refresh(); return; }
          if (event.type === "saved") { setMessage("saved"); refresh(); return; }
          if (event.type === "ready") { session = event.id; props.current.onReady(session); }
          setControl(event.controller); setStatus("open"); setMessage(m => m === "saved" ? "" : m);
          canWrite = event.controller === "user"; term.options.disableStdin = !canWrite;
          size();
          if (!canWrite && root.clientWidth) root.focus({ preventScroll: true });
          refresh();
        };
        ws.onclose = () => {
          if (disposed || token !== seq) return;
          canWrite = false; term.options.disableStdin = true;
          setStatus("closed"); setMessage(m => m && !["saved", "gap", "sync_failed"].includes(m) ? m : "closed"); refresh();
        };
      };
      retry.current = connect;
      connect();
    };
    void init().catch(() => { if (!disposed) fail("terminal_unavailable"); });
    const el = host.current;
    return () => {
      disposed = true; seq++; el?.removeEventListener("paste", paste, true);
      observer?.disconnect(); ws?.close(); x?.dispose(); shell.current = null;
    };
  }, [client]);
  const user = control === "user";
  const remaining = compute && Math.ceil(Math.max(0, compute.limitSeconds - compute.usedSeconds) / 60);
  const info = message === "saved" ? t("terminal.synced") : message === "sync_failed" ? t("terminal.syncError") :
    message === "computer_time_exhausted" ? t("computer.clockSpent") : message === "terminal_idle" ? t("terminal.idle") : message === "gap" ? t("terminal.gap") :
    message === "terminal_taken" ? t("terminal.other") : message === "terminal_limit" ? t("terminal.limit") :
    ["terminal_expired", "terminal_gone"].includes(message) ? t("terminal.expired") : t("terminal.error");
  return <section className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ paddingBottom: inset }}>
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-2">
      {status === "waiting" ? <div className="flex items-center gap-2 text-xs text-muted"><Spinner />{t(slow ? "terminal.preparing" : "terminal.wait")}</div>
        : status === "closed" ? <>
          {target !== "new" && !["terminal_expired", "terminal_gone"].includes(message) && <Button size="sm" onClick={() => retry.current()}><RefreshCw className="size-4" />{t("terminal.reconnect")}</Button>}
          <Button size="sm" variant="ghost" onClick={onEnd}>{t("common.close")}</Button>
        </> : <>
          <Badge tone={user ? "accent" : "default"}>{t(user ? "terminal.user" : "terminal.agent")}</Badge>
          <Button size="sm" variant={user ? "secondary" : "primary"} onClick={() => {
            if (!user || window.confirm(t("terminal.givePrompt"))) {
              host.current?.focus({ preventScroll: true });
              send.current({ type: "control", controller: user ? "agent" : "user" });
            }
          }}><Hand className="size-3.5" />{t(user ? "terminal.give" : "terminal.take")}</Button>
          {user && <div className="ml-auto flex">
            <Button variant="ghost" size="iconSm" title={t("terminal.save")} aria-label={t("terminal.save")} onClick={() => send.current({ type: "save" })}><Save className="size-4" /></Button>
            <Button variant="ghost" size="iconSm" title={t("terminal.interrupt")} aria-label={t("terminal.interrupt")} onClick={() => send.current({ type: "interrupt" })}><OctagonX className="size-4" /></Button>
            <Button variant="ghost" size="iconSm" title={t("terminal.close")} aria-label={t("terminal.close")}
              onClick={() => { if (window.confirm(t("terminal.endConfirm"))) send.current({ type: "close" }); }}><Power className="size-4 text-danger" /></Button>
          </div>}
        </>}
    </div>
    {message && <InlineAlert className="m-2" tone={message === "saved" ? "success" : "warning"}>{info}</InlineAlert>}
    <div ref={host} tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-hidden bg-[#0d1016] p-2 outline-none" aria-label={t("terminal.interactive")} />
    {inset === 0 && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2 text-xs text-muted">
      <p>{t(control === "agent" ? "terminal.given" : "terminal.sessionHint")}</p>
      {remaining !== undefined && <span className="tabular-nums" title={t("computer.clockHint")}>
        {remaining > 0 ? t("computer.clockLeft", { minutes: remaining }) : t("computer.clockSpent")}
      </span>}
    </div>}
  </section>;
}
