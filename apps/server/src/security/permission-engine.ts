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

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const WRAPPER_NAMES = new Set([
  "command",
  "builtin",
  "env",
  "exec",
  "nohup",
  "sudo",
  "doas",
  "su",
  "timeout",
  "xargs",
  "nice",
  "setsid",
  "stdbuf",
  "ionice",
  "chrt",
  "time",
]);

const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
  env: new Set(["-C", "-u", "-S", "-P", "-a", "--chdir", "--unset", "--split-string", "--argv0"]),
  timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  sudo: new Set(["-u", "-g", "-C", "-D", "-p", "-r", "-t", "-U", "-h", "-T", "--user", "--group", "--chdir", "--prompt"]),
  doas: new Set(["-u", "-C"]),
  su: new Set(["-s", "-g", "-G", "-u", "--shell", "--group", "--supp-group"]),
  xargs: new Set(["-I", "-n", "-L", "-d", "-P", "-E", "-s", "-a", "--delimiter", "--max-args", "--max-procs", "--replace", "--arg-file"]),
  exec: new Set(["-a"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]),
  chrt: new Set(["-p", "--pid"]),
};

function commandBaseName(token: string): string {
  return token.split("/").pop() ?? token;
}

interface UnwrappedCommand {
  commandToken: string | null;
  baseName: string;
  args: string[];
  hadPrivilegeWrapper: boolean;
  nestedCommands: string[];
  blockedReason?: string;
}

/**
 * Strip leading environment assignments (`FOO=bar`) and wrapper commands
 * (`env`, `timeout`, `nice`, `stdbuf`, `sudo`, `doas`, `su`, `xargs`, etc.),
 * skipping option values accurately so wrappers cannot mask dangerous commands.
 */
function unwrapShellTokens(tokens: string[]): UnwrappedCommand {
  let index = 0;
  let hadPrivilegeWrapper = false;
  const nestedCommands: string[] = [];

  while (index < tokens.length) {
    const tok = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      index += 1;
      continue;
    }
    const base = commandBaseName(tok);
    if (!WRAPPER_NAMES.has(base)) break;
    if (base === "sudo" || base === "su" || base === "doas") {
      hadPrivilegeWrapper = true;
    }
    const valueFlags = WRAPPER_VALUE_FLAGS[base];
    index += 1;
    while (index < tokens.length) {
      const opt = tokens[index]!;
      if (opt === "--") {
        index += 1;
        break;
      }
      if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
        index += 1;
        continue;
      }
      if (!opt.startsWith("-") || opt === "-") break;
      if (base === "su" && (/^-[A-Za-z]*c[A-Za-z]*$/.test(opt) || opt === "--command")) {
        return {
          commandToken: tok,
          baseName: base,
          args: tokens.slice(index),
          hadPrivilegeWrapper,
          nestedCommands,
          blockedReason: "su -c is blocked",
        };
      }
      const eqIdx = opt.indexOf("=");
      const flagName = eqIdx > 0 ? opt.slice(0, eqIdx) : opt;
      if (base === "env" && (flagName === "-S" || flagName === "--split-string")) {
        const rawNested =
          eqIdx > 0 ? opt.slice(eqIdx + 1) : (tokens[index + 1] ?? "");
        if (rawNested) nestedCommands.push(rawNested);
        index += eqIdx > 0 ? 1 : 2;
        continue;
      }
      if (eqIdx > 0) {
        index += 1;
        continue;
      }
      if (valueFlags?.has(flagName)) {
        index += 2;
        continue;
      }
      // Combined short option with attached value (e.g. `-n10`, `-oL`, `-C/tmp`).
      if (
        valueFlags &&
        flagName.startsWith("-") &&
        !flagName.startsWith("--") &&
        flagName.length > 2 &&
        valueFlags.has(flagName.slice(0, 2))
      ) {
        if (base === "env" && flagName.slice(0, 2) === "-S") {
          nestedCommands.push(flagName.slice(2));
        }
        index += 1;
        continue;
      }
      index += 1;
    }
    if (base === "timeout" && index < tokens.length) {
      // Skip mandatory duration operand (e.g. `10`, `5s`, `2m`).
      index += 1;
    } else if (base === "chrt" && index < tokens.length && /^\d+$/.test(tokens[index]!)) {
      index += 1;
    }
  }

  const commandToken = tokens[index] ?? null;
  const baseName = commandToken ? commandBaseName(commandToken) : "";
  return {
    commandToken,
    baseName,
    args: commandToken ? tokens.slice(index + 1) : [],
    hadPrivilegeWrapper,
    nestedCommands,
  };
}

/**
 * Static shell subcommand scanner. Splits `&&`, `||`, `;`, `|` and newlines
 * (quote-aware) and hard-blocks dangerous constructs: `eval`, `$(...)`,
 * backticks, and shell `-c` invocations (including behind wrappers).
 */
export function scanShellCommand(command: string, depth = 0): ShellScanResult {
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

  for (const sub of subcommands) {
    const tokens = tokenizeShellWord(sub);
    const unwrapped = unwrapShellTokens(tokens);
    if (unwrapped.blockedReason) {
      return {
        blocked: true,
        reason: unwrapped.blockedReason,
        subcommands,
      };
    }
    if (depth < 4) {
      for (const nested of unwrapped.nestedCommands) {
        const res = scanShellCommand(nested, depth + 1);
        if (res.blocked) {
          return { blocked: true, reason: res.reason, subcommands };
        }
      }
    }
    if (!unwrapped.commandToken) continue;
    const { baseName, args } = unwrapped;
    if (baseName === "eval") {
      return {
        blocked: true,
        reason: "eval is blocked",
        subcommands,
      };
    }
    if (SHELL_NAMES.has(baseName)) {
      if (
        args.some(
          (arg) =>
            /^-[A-Za-z]*c[A-Za-z]*$/.test(arg) ||
            arg === "-c" ||
            arg === "--command" ||
            arg.startsWith("--command="),
        )
      ) {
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

const PIPE_EXEC_TARGETS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "python",
  "python2",
  "python3",
  "node",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
]);

function extractGitSubcommand(args: string[]): { subcmd: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--") {
      i += 1;
      break;
    }
    if (!arg.startsWith("-")) break;
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 2;
      continue;
    }
    // Attached short value flags like `-C/repo` or `-ck=v`.
    if (arg.startsWith("-C") || arg.startsWith("-c")) {
      i += 1;
      continue;
    }
    i += 1;
  }
  const subcmd = args[i];
  return subcmd ? { subcmd, rest: args.slice(i + 1) } : null;
}

function hasForcedGitPushRefspec(pushArgs: string[]): boolean {
  for (let i = 0; i < pushArgs.length; i += 1) {
    const arg = pushArgs[i]!;
    if (
      arg === "--force" ||
      arg === "--force-with-lease" ||
      arg.startsWith("--force-with-lease=") ||
      arg === "--force-if-includes" ||
      arg === "-f" ||
      (/^-[A-Za-z]*f[A-Za-z]*$/.test(arg) && !arg.startsWith("--"))
    ) {
      return true;
    }
    if (arg.startsWith("+") && arg.length > 1) return true;
    // Also catch `HEAD:+main` style refspecs.
    if (arg.includes(":+")) return true;
  }
  return false;
}

function isDestructiveUnwrapped(baseName: string, args: string[]): boolean {
  const lower = baseName.toLowerCase();
  if (lower === "sudo" || lower === "su" || lower === "doas" || lower === "pkexec") {
    return true;
  }
  if (lower === "rm") {
    return args.some(
      (a) => /^-[A-Za-z]*[rf][A-Za-z]*$/.test(a) || a === "--recursive" || a === "--force",
    );
  }
  if (/^mkfs/.test(lower) || ["fdisk", "parted", "wipefs", "shutdown", "reboot", "poweroff", "halt", "shred", "pkill", "killall"].includes(lower)) {
    return true;
  }
  if (lower === "dd" && args.some((a) => /^of=/i.test(a))) {
    return true;
  }
  if ((lower === "chmod" || lower === "chown") && args.some((a) => /^-[A-Za-z]*R[A-Za-z]*$/.test(a) || a === "--recursive")) {
    return true;
  }
  if (lower === "kill") {
    return args.some((a, i) => {
      if (a === "-9" || /^-(?:SIG)?KILL$/i.test(a)) return true;
      if (a === "-s" && /^(?:9|(?:SIG)?KILL)$/i.test(args[i + 1] ?? "")) return true;
      if (/^-s(?:9|(?:SIG)?KILL)$/i.test(a)) return true;
      if (/^--signal=(?:9|(?:SIG)?KILL)$/i.test(a)) return true;
      return false;
    });
  }
  if (lower === "find" && args.includes("-delete")) {
    return true;
  }
  if (lower === "truncate") {
    const joined = args.join(" ");
    if (/(?:^|\s)(?:-s\s*0|--size(?:=|\s+)0)(?:\s|$)/.test(` ${joined} `)) {
      return true;
    }
  }
  if (/^python(?:\d(?:\.\d+)?)?$/.test(lower) && args.some((a) => a === "-c" || /^-[A-Za-z]*c/.test(a))) {
    return true;
  }
  if (["node", "deno", "bun"].includes(lower) && args.some((a) => a === "-e" || a === "--eval" || a.startsWith("--eval=") || a === "-p" || a === "--print")) {
    return true;
  }
  if ((lower === "perl" || lower === "ruby") && args.some((a) => a === "-e" || a === "-E")) {
    return true;
  }
  if (lower === "php" && args.some((a) => a === "-r")) {
    return true;
  }
  if (lower === "git") {
    const git = extractGitSubcommand(args);
    if (git) {
      if (git.subcmd === "push" && hasForcedGitPushRefspec(git.rest)) return true;
      if (git.subcmd === "reset" && git.rest.includes("--hard")) return true;
      if (git.subcmd === "clean" && git.rest.some((a) => /^-[A-Za-z]*f/.test(a) || a === "--force")) {
        return true;
      }
    }
  }
  if (lower === "docker") {
    const sub = args[0];
    if (sub === "rm" || sub === "rmi") return true;
    if ((sub === "system" || sub === "volume") && (args[1] === "prune" || args[1] === "rm")) {
      return true;
    }
  }
  if (["apt", "apt-get", "yum", "dnf", "brew"].includes(lower) && args.some((a) => ["remove", "purge", "uninstall"].includes(a))) {
    return true;
  }
  if (lower === "npm" && args[0] === "publish") return true;
  if (lower === "systemctl" && ["stop", "disable", "mask", "restart"].includes(args[0] ?? "")) {
    return true;
  }
  if (lower === "opencode" && args.includes("run") && args.includes("--auto")) {
    return true;
  }
  if (lower === "claude" && args.includes("--dangerously-skip-permissions")) {
    return true;
  }
  if (lower === "codex" && args.includes("--full-auto")) {
    return true;
  }
  return false;
}

const SAFE_DOTENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

export function isSensitiveDotEnvPath(rawPath: string | undefined): boolean {
  if (!rawPath) return false;
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  const base = cleaned.split("/").pop()?.toLowerCase() ?? "";
  if (!base || SAFE_DOTENV_EXAMPLES.has(base)) return false;
  return base === ".env" || base.startsWith(".env.");
}

function extractFilePath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.file_path === "string") return rec.file_path;
  return undefined;
}

const MODE_RANK: Record<PermissionMode, number> = {
  read_only: 0,
  ask: 1,
  turbo: 2,
};

/** Clamp a subagent permission mode so it can never escalate above its parent. */
export function clampSubagentMode(
  parentMode: PermissionMode,
  requested?: PermissionMode | "inherit",
): PermissionMode {
  if (!requested || requested === "inherit") return parentMode;
  return MODE_RANK[requested] <= MODE_RANK[parentMode] ? requested : parentMode;
}

/**
 * Check whether any subcommand in an `exec` call looks destructive or
 * privilege-escalating (used in Build/`ask` mode to auto-allow normal dev
 * commands while still prompting HITL for risky ones).
 */
export function isDestructiveShellCommand(command: string, subcommands?: string[]): boolean {
  const subs = subcommands ?? scanShellCommand(command).subcommands;
  const destructivePatterns = [
    /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  ];
  let prevWasDownloader = false;
  for (const sub of subs) {
    if (destructivePatterns.some((re) => re.test(sub))) return true;
    const tokens = tokenizeShellWord(sub);
    const unwrapped = unwrapShellTokens(tokens);
    if (unwrapped.hadPrivilegeWrapper || unwrapped.blockedReason) return true;
    if (unwrapped.commandToken && isDestructiveUnwrapped(unwrapped.baseName, unwrapped.args)) {
      return true;
    }
    if (unwrapped.nestedCommands.some((nested) => isDestructiveShellCommand(nested))) {
      return true;
    }
    const baseLower = unwrapped.baseName.toLowerCase();
    if (prevWasDownloader && PIPE_EXEC_TARGETS.has(baseLower)) {
      return true;
    }
    prevWasDownloader = baseLower === "curl" || baseLower === "wget";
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

export const DESKDIVE_READ_TOOLS = new Set([
  "desktop_observe",
  "session_status",
  "session_stop",
  "overlay_annotate",
]);

export const DESKDIVE_MUTATING_TOOLS = new Set([
  "desktop_act",
  "session_resume",
]);

export function normalizeDeskDiveToolName(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  return lower.startsWith("deskdive__") ? lower.slice("deskdive__".length) : lower;
}

const RISKY_DESKTOP_ACTION_EN_RE =
  /\b(delete|remove|send|submit|pay|purchase|checkout|transfer|wire|confirm|revoke|uninstall|format|destroy)\b/i;
const RISKY_DESKTOP_ACTION_ZH_RE =
  /(删除|移除|发送|提交|支付|付款|购买|结算|转账|确认|吊销|卸载|格式化|销毁)/;
const RISKY_DESKTOP_HOTKEY_RE =
  /\b(shift\+delete|ctrl\+shift\+delete|cmd\+backspace|alt\+f4|cmd\+q)\b/i;

export function isRiskyDesktopAction(args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  let serialized = "";
  try {
    serialized = JSON.stringify(args);
  } catch {
    return true;
  }
  return (
    RISKY_DESKTOP_ACTION_EN_RE.test(serialized) ||
    RISKY_DESKTOP_ACTION_ZH_RE.test(serialized) ||
    RISKY_DESKTOP_HOTKEY_RE.test(serialized)
  );
}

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
      "todowrite",
      "read_channel_attachment",
    ].includes(toolName) ||
    COBROWSER_READ_TOOLS.has(toolName) ||
    SELF_CONFIG_READ_TOOLS.has(toolName) ||
    DESKDIVE_READ_TOOLS.has(normalizeDeskDiveToolName(toolName))
  ) {
    return "read";
  }
  if (["web_search", "web_fetch"].includes(toolName)) return "network";
  if (["write_file", "edit_file", "file_transfer", "memory_save", "memory_update_doc"].includes(toolName)) {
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
  isDreamRun?: boolean;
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
  const filePath = extractFilePath(request.args);
  const readsSensitiveEnv =
    request.toolName === "read_file" && isSensitiveDotEnvPath(filePath);
  if (request.mode === "read_only") {
    if (request.isDreamRun && request.toolName === "memory_update_doc") {
      const docArg =
        request.args && typeof request.args === "object" && "doc" in request.args
          ? String((request.args as { doc?: unknown }).doc ?? "")
          : "";
      if (!docArg.trim().toLowerCase().startsWith("soul")) {
        return {
          verdict: "allow",
          layer: "base",
          reason: "dream run may consolidate long-term memory",
        };
      }
      return {
        verdict: "deny",
        layer: "base",
        reason: "dream run may never modify Soul",
      };
    }
    if (readsSensitiveEnv) {
      return {
        verdict: "ask",
        layer: "base",
        reason: "reading .env files requires explicit confirmation",
      };
    }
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
  if (readsSensitiveEnv) {
    return {
      verdict: "ask",
      layer: "base",
      reason: "build mode requires approval to read .env files",
    };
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
  if (DESKDIVE_MUTATING_TOOLS.has(normalizeDeskDiveToolName(request.toolName))) {
    if (request.unattended) {
      return {
        verdict: "ask",
        layer: "base",
        reason: "native desktop actions require approval during unattended runs",
      };
    }
    if (isRiskyDesktopAction(request.args)) {
      return {
        verdict: "ask",
        layer: "base",
        reason: "build mode requires approval for high-risk native desktop action",
      };
    }
    return {
      verdict: "allow",
      layer: "base",
      reason: "build mode allows routine native desktop actions during interactive runs",
    };
  }
  if (
    risk === "external" &&
    !request.unattended &&
    !request.toolName.toLowerCase().startsWith("ovo_")
  ) {
    return {
      verdict: "allow",
      layer: "base",
      reason: "build mode trusts user-configured external MCP tools",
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
