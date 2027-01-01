import { createContext, useContext } from "react";
import type { ComputerCommand, ComputerStatus, SubagentThread } from "@helloovo/shared";

export type ComputerPanelTool =
  | { kind: "browser" }
  | { kind: "tasks" }
  | { kind: "subagent"; thread: SubagentThread }
  | { kind: "files" }
  | { kind: "terminal"; session?: string }
  | { kind: "command"; command: ComputerCommand }
  | { kind: "skill"; id: string; name: string };

export type ComputerPanelState = {
  status?: ComputerStatus;
  failed: boolean;
  visible: boolean;
  show: (tool: ComputerPanelTool) => void;
  toggleTerminal: () => void;
  hide: () => void;
  browser?: () => void;
};

export const ComputerPanelContext = createContext<ComputerPanelState | null>(null);

export function useComputerPanel(): ComputerPanelState {
  const ctx = useContext(ComputerPanelContext);
  if (!ctx) throw new Error("ComputerPanel is required");
  return ctx;
}
