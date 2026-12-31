import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { ResourceRole } from "@helloovo/shared";
import { db } from "../db/index.js";
import { devices } from "../db/schema.js";
import {
  createAmbiguousDeviceError, getOnlineDeviceSnapshot, resolveConnectedDevice,
} from "../mcp/device-gateway.js";
import { AccessDeniedError, listSharedResourceIds, roleAtLeast } from "../security/access.js";

export interface DeviceGrant {
  id: string;
  name: string;
  ownerUserId: string;
  role: ResourceRole;
}

// Both IDs are signed as part of the tool target. The name is only a lookup hint.
export function deviceBinding(device: Pick<DeviceGrant, "id" | "ownerUserId">): string {
  return `${device.ownerUserId}/${device.id}`;
}

export async function deviceGrants(userId: string): Promise<DeviceGrant[]> {
  const shared = await listSharedResourceIds(userId, "device");
  const rows = await db.select({ id: devices.id, name: devices.name, ownerUserId: devices.ownerUserId })
    .from(devices).where(and(isNull(devices.revokedAt), or(
      eq(devices.ownerUserId, userId), shared.size ? inArray(devices.id, [...shared.keys()]) : undefined,
    )));
  return rows.map((row) => ({ ...row, role: row.ownerUserId === userId ? "admin" : shared.get(row.id)! }));
}

function unavailable(): never {
  throw Object.assign(new Error("The selected device is offline, inaccessible or has changed owner."), {
    code: "device_offline",
  });
}

export function selectDevice(
  grants: DeviceGrant[], userId: string, selector: string, operation: string, boundOnly = false,
) {
  const key = selector.trim();
  let grant = grants.find((g) => deviceBinding(g) === key);
  if (!grant && !boundOnly) {
    grant = grants.find((g) => g.id === key);
    // Account for offline devices too. Losing the user's own laptop must never
    // silently redirect a bare name to another owner's online laptop.
    const candidates = key.includes("/") ? [] : grants.filter((g) => g.name.toLowerCase() === key.toLowerCase());
    if (!grant && candidates.length) {
      grant = candidates.find((g) => g.ownerUserId === userId);
      if (!grant && candidates.length > 1) {
        throw createAmbiguousDeviceError(key, candidates.map((g) => ({
          deviceId: g.id, ownerUserId: g.ownerUserId, name: g.name,
          ownerName: getOnlineDeviceSnapshot(g.id)?.ownerName ?? g.ownerUserId,
        })));
      }
      grant ??= candidates[0];
    }
    if (!grant && key.includes("/")) {
      const resolved = resolveConnectedDevice(key, new Set(grants.map((g) => g.id)), userId);
      if (resolved.status === "ambiguous") throw createAmbiguousDeviceError(key, resolved.candidates);
      if (resolved.status === "ok") grant = grants.find((g) => g.id === resolved.device.deviceId);
    }
  }
  if (!grant || getOnlineDeviceSnapshot(grant.id)?.userId !== grant.ownerUserId) unavailable();
  const required = ["read_file", "glob", "grep"].includes(operation) ? "viewer"
    : ["write_file", "edit_file"].includes(operation) ? "editor" : "operator";
  if (!roleAtLeast(grant.role, required)) throw new AccessDeniedError(`Device requires ${required} access`);
  return { ...grant, deviceId: grant.id, binding: deviceBinding(grant) };
}

export async function checkDevice(userId: string, binding: string, operation: string) {
  return selectDevice(await deviceGrants(userId), userId, binding, operation, true);
}
