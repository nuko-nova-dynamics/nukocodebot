import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";

import { makeNukoStepTracker } from "./safetyStop.ts";

const frame = (value: object) => ({ parent_tool_use_id: null, ...value }) as unknown as SDKMessage;
const assistant = (uuid: string, id: string, content: object, stop_reason: string | null = null) =>
  frame({
    type: "assistant",
    uuid,
    message: { id, model: "claude-opus-5-6", content: [content], stop_reason },
  });
const stream = (event: object) => frame({ type: "stream_event", event });
const tool = { type: "tool_use", id: "t", name: "Bash", input: {} };

it.each([
  ["with its stop reason", (id: string) => assistant("late", id, tool, "refusal")],
  ["after it was rolled back", (id: string) => assistant("late", id, tool)],
])("ignores a refused reply that arrives late, %s", (_name, late) => {
  const steps = makeNukoStepTracker();
  steps.saw(frame({ type: "system", subtype: "status", user_message_uuid: "prompt" }));
  steps.saw(assistant("call", "accepted", tool));
  steps.saw(
    frame({
      type: "user",
      uuid: "output",
      message: { content: [{ type: "tool_result", tool_use_id: "t" }] },
    }),
  );
  steps.saw(stream({ type: "message_start", message: { id: "refused" } }));
  steps.saw(stream({ type: "message_delta", delta: { stop_reason: "refusal" } }));
  steps.saw(late("refused"));
  assert.include(steps.cut(), { after: "tool", at: "prompt", first: "call" });
});
