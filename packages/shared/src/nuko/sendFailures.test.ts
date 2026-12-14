import { expect, it } from "vite-plus/test";

import { nukoReportSendFailed, onNukoSendFailed } from "./sendFailures.ts";

it("tells each listener which thread's send failed until it unsubscribes", () => {
  const heard: string[] = [];
  const off = onNukoSendFailed((threadId) => heard.push(threadId));
  nukoReportSendFailed("bot-a");
  off();
  nukoReportSendFailed("bot-b");
  expect(heard).toEqual(["bot-a"]);
});
