import type { WorkspaceStorage } from "./index.js";

/** Exhaust the object listing without retaining all of its pages in memory. */
export async function* allObjectPages(
  storage: Pick<WorkspaceStorage, "list" | "listPages">,
  prefix: string,
) {
  const options = { limit: Number.MAX_SAFE_INTEGER };
  if (storage.listPages) yield* storage.listPages(prefix, options);
  else yield await storage.list(prefix, options);
}
