import {
  formatAvailableSkillsBlock,
  type SkillSummary,
} from "../skills/registry.js";

export interface DeviceStatusEventLike {
  deviceId: string;
  deviceName: string;
  eventType: "online" | "offline";
  occurredAt: Date;
}

export interface McpNamespaceSummary {
  name: string;
  toolCount: number | null;
}

export interface AccessibleDeviceSummary {
  id?: string;
  name: string;
  online: boolean;
  ownerName?: string | null;
  shared?: boolean;
  deferredToolGroups?: Array<{ name: string; count: number }>;
}

/**
 * Collapse consecutive online/offline flicker per device to the latest state
 * transition and its timestamp. Result is ordered by latest occurrence time.
 */
export function collapseDeviceStatusEvents(
  events: DeviceStatusEventLike[],
): DeviceStatusEventLike[] {
  const latestByDevice = new Map<string, DeviceStatusEventLike>();
  const ordered = [...events].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
  for (const event of ordered) {
    latestByDevice.set(event.deviceId, event);
  }
  return [...latestByDevice.values()].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
  );
}

function resolveEffectiveTimezone(timezone?: string | null): string {
  const tz = timezone?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function formatTimestampInTimezone(
  date: Date,
  timezone?: string | null,
): string {
  const tz = resolveEffectiveTimezone(timezone);
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return formatted.replace(",", "");
}

export function formatDeviceUpdates(
  events: DeviceStatusEventLike[],
  options: { timezone?: string | null } = {},
): string | null {
  const collapsed = collapseDeviceStatusEvents(events);
  if (collapsed.length === 0) return null;
  const tz = options.timezone?.trim() || "UTC";
  const lines = collapsed.map((event) => {
    const timestamp = formatTimestampInTimezone(event.occurredAt, tz);
    return `- ${event.deviceName}: ${event.eventType} at ${timestamp} (${tz})`;
  });
  return `<device_updates>\n${lines.join("\n")}\n</device_updates>`;
}

export interface SandboxWorkspaceSummary {
  mountPath: string;
  name: string;
  writable: boolean;
}

export function buildTrailingDynamicContext(input: {
  deviceEvents?: DeviceStatusEventLike[];
  timezone?: string | null;
  now?: Date;
  mcpNamespaces?: McpNamespaceSummary[];
  devices?: AccessibleDeviceSummary[];
  skills?: SkillSummary[];
  selfConfigToolCount?: number;
  defaultSubagentModel?: string | null;
  sandboxWorkspaces?: SandboxWorkspaceSummary[];
  agentTerminals?: string[];
}): string | null {
  const blocks: string[] = [];
  const updates = formatDeviceUpdates(input.deviceEvents ?? [], {
    timezone: input.timezone,
  });
  if (updates) blocks.push(updates);

  const skillsBlock = formatAvailableSkillsBlock(input.skills ?? []);
  if (skillsBlock) blocks.push(skillsBlock);

  const lines: string[] = [];
  const now = input.now ?? new Date();
  const effectiveTz = resolveEffectiveTimezone(input.timezone);
  const utcNow = formatTimestampInTimezone(now, "UTC");
  lines.push(
    effectiveTz === "UTC"
      ? `Current time: ${utcNow} UTC`
      : `Current time: ${utcNow} UTC | invoker (${effectiveTz}): ${formatTimestampInTimezone(now, effectiveTz)}`,
  );
  if (input.defaultSubagentModel?.trim()) {
    lines.push(`Default subagent model: ${input.defaultSubagentModel.trim()}`);
  }
  const sbxWorkspaces = input.sandboxWorkspaces ?? [];
  if (input.agentTerminals?.length) {
    lines.push("Collaborative terminals available in this conversation (exec with ovo_target_device=cloud and terminal_id): " +
      input.agentTerminals.join(", ") + ". Wait for an explicit instruction before sending new input.");
  }
  if (sbxWorkspaces.length > 0) {
    const rendered = sbxWorkspaces
      .map((ws) => `${ws.mountPath} (${ws.name}, ${ws.writable ? "read-write" : "read-only"})`)
      .join(", ");
    lines.push(
      `Synced cloud sandbox workspaces (ONLY these /workspaces/* dirs persist to cloud storage; subfolders under /workspaces/default/ stay inside Default, and mkdir /workspaces/<new> does NOT create a new workspace): ${rendered}`,
    );
  }
  if (input.selfConfigToolCount && input.selfConfigToolCount > 0) {
    lines.push(
      `Deferred self-config tools via tool_search: self_config (${input.selfConfigToolCount})`,
    );
  }
  const namespaces = input.mcpNamespaces ?? [];
  if (namespaces.length > 0) {
    const rendered = namespaces
      .map((ns) =>
        ns.toolCount === null ? ns.name : `${ns.name} (${ns.toolCount})`,
      )
      .join(", ");
    lines.push(`Deferred MCP toolsets via tool_search: ${rendered}`);
  }
  const devices = input.devices ?? [];
  if (devices.length > 0) {
    const nameCounts = new Map<string, number>();
    for (const device of devices) {
      const key = device.name.toLowerCase();
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const rendered = devices
      .map((device) => {
        const collides = (nameCounts.get(device.name.toLowerCase()) ?? 0) > 1;
        const label =
          device.shared && device.ownerName
            ? `${device.ownerName}/${device.name}`
            : device.name;
        const idHint = collides && device.id ? ` [id=${device.id}]` : "";
        return `${label}${idHint} (${device.online ? "online" : "offline"})`;
      })
      .join(", ");
    lines.push(`Accessible devices: ${rendered}`);

    const deviceDeferred = devices
      .filter((device) => device.online && (device.deferredToolGroups?.length ?? 0) > 0)
      .map((device) => {
        const collides = (nameCounts.get(device.name.toLowerCase()) ?? 0) > 1;
        const label =
          device.shared && device.ownerName
            ? `${device.ownerName}/${device.name}`
            : collides && device.id
              ? `${device.name} [id=${device.id}]`
              : device.name;
        const groups = (device.deferredToolGroups ?? [])
          .map((group) => `${group.name} (${group.count})`)
          .join(", ");
        return `${label}: ${groups}`;
      });
    if (deviceDeferred.length > 0) {
      lines.push(`Deferred device tools via tool_search: ${deviceDeferred.join("; ")}`);
    }
  }
  if (lines.length > 0) {
    blocks.push(`<dynamic_context>\n${lines.join("\n")}\n</dynamic_context>`);
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}
