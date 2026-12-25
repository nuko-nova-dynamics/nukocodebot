import { botDecidesOffTheRecord } from "./switch.ts";

export const wasNotRead = (message: string) =>
  botDecidesOffTheRecord()
    ? `EXISTS (
  SELECT 1 FROM orchestration_v2_projection_turn_items item
  WHERE item.thread_id = ${message}.thread_id
    AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
    AND json_extract(item.payload_json, '$.messageId') = ${message}.message_id
    AND +item.type = 'user_message' AND +item.status IN ('pending', 'cancelled')
    AND json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
)`
    : "0";
