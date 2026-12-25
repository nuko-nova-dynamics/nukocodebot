import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

export function nukoSubagentInherited(inherited: Omit<OrchestrationV2AppThread, "delegatedFrom">) {
  const { botConfig: _botConfig, ...fields } = inherited;
  return fields;
}
