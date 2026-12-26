import {
  isNoActionChannel,
  isReservedCloudTarget,
  type PermissionMode,
  type PermissionVerdict,
} from "@helloovo/shared";

export interface ShellScanResult {
  blocked: boolean;
  reason?: string;
  subcommands: string[];
}

/**
 * Static shell subcommand scanner. Splits `&&`, `||`, `;`, `|` and newlines
 * (quote-aware) and hard-blocks dangerous constructs: `eval`, `$(...)`,
 * backticks, and shell `-c` invocations.
 */
export function scanShellCommand(command: string): ShellScanResult {
  const subcommands: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) subcommands.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      // Treat standalone `&` (background separator) as a command boundary while preserving >&, <&, &> redirections.
      if (prev !== ">" && prev !== "<" && next !== ">") {
        flush();
        continue;
      }
    }
    if (ch === "|" && command[i + 1] === "|") {
      flush();
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (ch === "\r" && command[i + 1] === "\n") i += 1;
      flush();
      continue;
    }
    current += ch;
  }
  flush();

  if (command.includes("$(")) {
    return {
      blocked: true,
      reason: "Command substitution $(...) is blocked",
      subcommands,
    };
  }
  if (command.includes("`")) {
    return {
      blocked: true,
      reason: "Backtick command substitution is blocked",
      subcommands,
    };
  }
  if (command.includes("<(") || command.includes(">(")) {
    return {
      blocked: true,
      reason: "Process substitution <(...) / >(...) is blocked",
      subcommands,
    };
  }

  const shellNames = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
  const wrapperNames = new Set(["command", "builtin", "env", "exec", "nohup", "sudo"]);
  for (const sub of subcommands) {
    const tokens = tokenizeShellWord(sub);
    let index = 0;
    // Skip leading VAR=value env assignments and transparent command wrappers.
    while (index < tokens.length) {
      const tok = tokens[index]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        index += 1;
        continue;
      }
      const wrapperBase = tok.split("/").pop() ?? tok;
      if (wrapperNames.has(wrapperBase)) {
        index += 1;
        while (index < tokens.length && tokens[index]!.startsWith("-")) {
          index += 1;
        }
        continue;
      }
      break;
    }
    const commandToken = tokens[index];
    if (!commandToken) continue;
    const baseName = commandToken.split("/").pop() ?? commandToken;
    if (baseName === "eval") {
      return {
        blocked: true,
        reason: "eval is blocked",
        subcommands,
      };
    }
    if (shellNames.has(baseName)) {
      const args = tokens.slice(index + 1);
      if (args.some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg) || arg === "-c")) {
        return {
          blocked: true,
          reason: `${baseName} -c is blocked`,
          subcommands,
        };
      }
    }
  }

  return { blocked: false, subcommands };
}

function tokenizeShellWord(input: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;
  for (const ch of input) {
    if (escaped) {
      token += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(token);
        token = "";
        hasToken = false;
      }
      continue;
    }
    token += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(token);
  return tokens;
}

/**
 * Check whether any subcommand in an `exec` call looks destructive or
 * privilege-escalating (used in Build/`ask` mode to auto-allow normal dev
 * commands while still prompting HITL for risky ones).
 */
export function isDestructiveShellCommand(command: string, subcommands?: string[]): boolean {
  const subs = subcommands ?? scanShellCommand(command).subcommands;
  const destructivePatterns = [
    /^\s*(?:sudo|su|doas)\b/i,
    /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force)\b/i,
    /\b(?:mkfs\S*|fdisk|parted|wipefs|shutdown|reboot|poweroff|halt)\b/i,
    /\bdd\s+.*\bof=/i,
    /\b(?:chmod|chown)\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b/i,
    /\bkill\s+-9\b|\b(?:pkill|killall)\b/i,
    /\bgit\s+push\b.*(?:\s--force(?:-with-lease)?|\s-f\b)/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bgit\s+clean\s+-[a-zA-Z]*f/i,
    /\bdocker\s+(?:rm|rmi|system\s+prune|volume\s+rm|volume\s+prune)\b/i,
    /\b(?:apt|apt-get|yum|dnf|brew)\s+(?:remove|purge|uninstall)\b/i,
    /\bnpm\s+publish\b/i,
    /\bsystemctl\s+(?:stop|disable|mask|restart)\b/i,
    /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  ];
  for (const sub of subs) {
    if (destructivePatterns.some((re) => re.test(sub))) return true;
  }
  if (/\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh|dash)\b/i.test(command)) {
    return true;
  }
  return false;
}

export type ToolRiskClass = "read" | "write" | "exec" | "network" | "message" | "external";

export const COBROWSER_READ_TOOLS = new Set([
  "cobrowser_tabs_list",
  "cobrowser_snapshot",
  "cobrowser_screenshot",
  "cobrowser_wait",
]);

export const SELF_CONFIG_READ_TOOLS = new Set([
  "ovo_profile_get",
  "ovo_models_list",
  "ovo_mcp_list",
  "ovo_skill_list",
  "ovo_automation_list",
  "ovo_org_list",
  "ovo_channel_list",
  "ovo_device_list",
]);

export const COBROWSER_INTERACTIVE_TOOLS = new Set([
  "cobrowser_open",
  "cobrowser_tabs_open",
  "cobrowser_tabs_close",
  "cobrowser_click",
  "cobrowser_type",
  "cobrowser_press",
  "cobrowser_scroll",
  "cobrowser_evaluate",
]);

export function classifyTool(toolName: string): ToolRiskClass {
  if (
    [
      "read_file",
      "glob",
      "grep",
      "memory_search",
      "tool_search",
      "skill",
      "delegate_subagent",
      "manage_task",
      "read_channel_attachment",
    ].includes(toolName) ||
    COBROWSER_READ_TOOLS.has(toolName) ||
    SELF_CONFIG_READ_TOOLS.has(toolName)
  ) {
    return "read";
  }
  if (["web_search", "web_fetch"].includes(toolName)) return "network";
  if (["write_file", "edit_file", "memory_save", "memory_update_doc"].includes(toolName)) {
    return "write";
  }
  if (toolName === "exec") return "exec";
  if (toolName === "message") return "message";
  return "external";
}

export interface PolicyRule {
  tool?: string;
  toolPattern?: string;
  commandPattern?: string;
  verdict: PermissionVerdict;
  reason?: string;
}

export interface SavedApproval {
  tool?: string;
  toolPattern?: string;
  commandPattern?: string;
  targetDevice?: string | null;
}

export interface PermissionRequest {
  mode: PermissionMode;
  toolName: string;
  args?: unknown;
  command?: string;
  targetDevice?: string | null;
  unattended?: boolean;
  managedRules?: PolicyRule[];
  savedApprovals?: Array<SavedApproval | string>;
}

export interface PermissionDecision {
  verdict: PermissionVerdict;
  layer: "base" | "managed" | "saved" | "unattended";
  reason: string;
  shellScan?: ShellScanResult;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const withWildcards = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${withWildcards}$`, "i");
}

function matchesPattern(value: string | undefined, pattern: string | undefined): boolean {
  if (!pattern) return true;
  if (!value) return false;
  if (pattern === "*") return true;
  if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
    const last = pattern.lastIndexOf("/");
    try {
      const regex = new RegExp(pattern.slice(1, last), pattern.slice(last + 1));
      return regex.test(value);
    } catch {
      return false;
    }
  }
  return globToRegExp(pattern).test(value);
}

function extractCommand(toolName: string, args: unknown, explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (toolName !== "exec") return undefined;
  if (args && typeof args === "object" && "command" in args) {
    const command = (args as { command?: unknown }).command;
    if (typeof command === "string") return command;
  }
  return undefined;
}

interface LayerOutcome {
  verdict: PermissionVerdict;
  layer: PermissionDecision["layer"];
  reason: string;
}

function evaluateBase(
  request: PermissionRequest,
  shellScan: ShellScanResult | undefined,
): LayerOutcome {
  if (shellScan?.blocked) {
    return {
      verdict: "deny",
      layer: "base",
      reason: shellScan.reason ?? "Blocked shell construct",
    };
  }
  const risk = classifyTool(request.toolName);
  if (request.mode === "read_only") {
    if (risk === "read" || risk === "network") {
      return { verdict: "allow", layer: "base", reason: "read_only allows read operations" };
    }
    if (risk === "message") {
      const ch =
        request.args && typeof request.args === "object" && "channel" in request.args
          ? String((request.args as { channel?: unknown }).channel ?? "")
          : "";
      if (isNoActionChannel(ch)) {
        return { verdict: "allow", layer: "base", reason: "read_only allows NO_ACTION sentinel" };
      }
      return { verdict: "deny", layer: "base", reason: "read_only mode denies outbound message sends" };
    }
    return {
      verdict: "deny",
      layer: "base",
      reason: `read_only mode denies ${risk} tool ${request.toolName}`,
    };
  }
  if (request.mode === "turbo") {
    return { verdict: "allow", layer: "base", reason: "turbo mode allows tool" };
  }
  if (risk === "read" || risk === "network" || risk === "message") {
    return { verdict: "allow", layer: "base", reason: "ask mode allows read operations" };
  }
  if (risk === "write") {
    if (!request.unattended) {
      return {
        verdict: "allow",
        layer: "base",
        reason: "build mode allows file and memory writes",
      };
    }
    if (
      ["write_file", "edit_file"].includes(request.toolName) &&
      isReservedCloudTarget(request.targetDevice)
    ) {
      return {
        verdict: "allow",
        layer: "base",
        reason: "build mode allows cloud workspace file writes",
      };
    }
  }
  if (risk === "exec" && !request.unattended) {
    const command = extractCommand(request.toolName, request.args, request.command) ?? "";
    if (!isDestructiveShellCommand(command, shellScan?.subcommands)) {
      return {
        verdict: "allow",
        layer: "base",
        reason: "build mode allows non-destructive exec commands",
      };
    }
    return {
      verdict: "ask",
      layer: "base",
      reason: "build mode requires approval for destructive exec command",
    };
  }
  if (COBROWSER_INTERACTIVE_TOOLS.has(request.toolName) && !request.unattended) {
    return {
      verdict: "allow",
      layer: "base",
      reason: "build mode allows isolated Co-Browser actions during interactive runs",
    };
  }
  return {
    verdict: "ask",
    layer: "base",
    reason: `build mode requires approval for ${request.toolName}`,
  };
}

function evaluateManaged(
  request: PermissionRequest,
  command: string | undefined,
): LayerOutcome | null {
  const rules = request.managedRules ?? [];
  let outcome: LayerOutcome | null = null;
  const precedence: Record<PermissionVerdict, number> = { allow: 0, ask: 1, deny: 2 };
  for (const rule of rules) {
    const toolPattern = rule.toolPattern ?? rule.tool;
    if (!matchesPattern(request.toolName, toolPattern)) continue;
    if (!matchesPattern(command, rule.commandPattern)) continue;
    const next: LayerOutcome = {
      verdict: rule.verdict,
      layer: "managed",
      reason: rule.reason ?? `Managed policy ${rule.verdict}`,
    };
    if (!outcome || precedence[next.verdict] > precedence[outcome.verdict]) {
      outcome = next;
    }
  }
  return outcome;
}

function evaluateSaved(request: PermissionRequest, command: string | undefined): LayerOutcome | null {
  for (const approval of request.savedApprovals ?? []) {
    if (typeof approval === "string") {
      if (matchesPattern(request.toolName, approval)) {
        return { verdict: "allow", layer: "saved", reason: "Matched saved approval" };
      }
      continue;
    }
    const toolPattern = approval.toolPattern ?? approval.tool;
    if (!matchesPattern(request.toolName, toolPattern)) continue;
    if (!matchesPattern(command, approval.commandPattern)) continue;
    if (approval.targetDevice !== undefined) {
      if (approval.targetDevice === null) {
        if (!isReservedCloudTarget(request.targetDevice)) continue;
      } else if (
        (request.targetDevice ?? "").trim().toLowerCase() !==
        approval.targetDevice.trim().toLowerCase()
      ) {
        continue;
      }
    }
    return { verdict: "allow", layer: "saved", reason: "Matched saved approval" };
  }
  return null;
}

export class PermissionEngine {
  evaluate(request: PermissionRequest): PermissionDecision {
    const command = extractCommand(request.toolName, request.args, request.command);
    const shellScan =
      request.toolName === "exec" && command
        ? scanShellCommand(command)
        : undefined;

    const outcomes: LayerOutcome[] = [evaluateBase(request, shellScan)];
    const managed = evaluateManaged(request, command);
    const precedence: Record<PermissionVerdict, number> = { allow: 0, ask: 1, deny: 2 };

    // Base -> ManagedPolicy: any deny wins, ask escalates above allow.
    let combined = outcomes[0]!;
    if (managed && precedence[managed.verdict] > precedence[combined.verdict]) {
      combined = managed;
    }

    // SavedApprovals: explicit saved approvals downgrade `ask` to `allow`,
    // but can never override a `deny`.
    const saved = evaluateSaved(request, command);
    if (saved && combined.verdict !== "deny") {
      combined = saved;
    }

    // Unattended layer: no human is present to answer an `ask`.
    if (request.unattended && combined.verdict === "ask") {
      combined = {
        verdict: "deny",
        layer: "unattended",
        reason: "Approval required but run is unattended",
      };
    }

    return {
      ...combined,
      shellScan,
    };
  }
}

export const permissionEngine = new PermissionEngine();

export function evaluatePermission(request: PermissionRequest): PermissionDecision {
  return permissionEngine.evaluate(request);
}
