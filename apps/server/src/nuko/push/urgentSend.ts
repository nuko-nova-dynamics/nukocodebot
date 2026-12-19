// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 makes one stable key per send.
import * as NodeCrypto from "node:crypto";

import {
  nukoBotMessageKind,
  nukoIsBot,
  nukoNotifyDecision,
  nukoUrgentAlerts,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { nukoSecretsVault, readOnePasswordField } from "../linkedCommandOp.ts";
import { nukoLoginPath } from "../loginPath.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "../memory/secrets.ts";
import { NukoPush, type NukoUrgentPushResult } from "./service.ts";
import { pageSidetone, type SidetonePageResult } from "./sidetone.ts";

type PageOutcome = SidetonePageResult | { readonly status: "off" };

export const NukoBotSecretReader = Context.Reference<
  (name: string) => Effect.Effect<string, "unreadable">
>("nuko/push/NukoBotSecretReader", {
  defaultValue: () => (name) =>
    Effect.gen(function* () {
      const environment = { ...(yield* HostProcess.Environment), PATH: yield* nukoLoginPath() };
      return yield* Effect.tryPromise({
        try: (signal) =>
          readOnePasswordField(
            name,
            `op://${nukoSecretsVault(environment)}/${name}/credential`,
            environment,
            signal,
          ),
        catch: () => "unreadable" as const,
      });
    }),
});

const nukoUrgentSendKey = (input: {
  readonly threadId: string;
  readonly runId: string | undefined;
  readonly message: string;
}) =>
  NodeCrypto.createHash("sha256")
    .update(`${input.threadId}\n${input.runId ?? ""}\n${input.message}`)
    .digest("hex")
    .slice(0, 40);

const pushLine = (push: NukoUrgentPushResult): string => {
  switch (push.state) {
    case "delivered":
      return `Phone alert: Apple's push service (APNs) accepted it as Time Sensitive for ${push.devices} iPhone${push.devices === 1 ? "" : "s"}. Whether the phone shows it is not confirmed.`;
    case "failed":
      return `Phone alert: APNs did not take it for ${push.failed} of ${push.devices} iPhone${push.devices === 1 ? "" : "s"} (${push.reason}).${push.retryable && push.failed === push.devices ? " Nuko keeps retrying." : ""}`;
    case "error":
      return "Phone alert: could not be sent now (push storage unreadable). Nuko keeps retrying.";
    case "skipped":
      return {
        push_not_configured: "Phone alert: not sent. This server has no APNs settings.",
        not_a_bot: "Phone alert: not sent. Only a Bot's urgent messages alert the phone.",
        urgent_alerts_off:
          "Phone alert: not sent. Urgent alerts are off in this Bot's notification settings.",
        notifications_off:
          "Phone alert: not sent. This Bot's message notifications are off or list only.",
        no_registered_iphone: "Phone alert: not sent. No iPhone is registered for push here.",
      }[push.reason];
  }
};

const pageLine = (page: PageOutcome): string | null => {
  switch (page.status) {
    case "off":
      return null;
    case "paged":
      return page.deduplicated
        ? `Sidetone: merged into the open page${page.pageId ? ` ${page.pageId}` : ""}.`
        : `Sidetone: paged the on-call group${page.pageId ? ` (page ${page.pageId})` : ""}.`;
    case "failed":
      return `Sidetone: the page failed (${page.reason}).`;
  }
};

export const nukoDeliverUrgentSend = Effect.fn("NukoUrgentSend.deliver")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: string | undefined;
  readonly message: string;
  readonly failedNight: boolean;
}) {
  const key = nukoUrgentSendKey(input);
  const push = yield* (yield* NukoPush).sendUrgent({
    botThreadId: input.threadId,
    text: input.message,
    collapseId: `nuko-u:${key}`,
    failedNight: input.failedNight,
  });

  const off: PageOutcome = { status: "off" };
  const page: PageOutcome = yield* Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const thread = yield* threads.getThreadShell(input.threadId);
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    const secretName = settings.nukoUrgentSidetoneSecret;
    if (
      thread === null ||
      !nukoIsBot(thread) ||
      !nukoUrgentAlerts(thread.botConfig.notifications) ||
      nukoNotifyDecision({
        settings: thread.botConfig.notifications,
        kind: nukoBotMessageKind({
          chief: thread.botConfig.chief,
          messagedKind: input.failedNight ? "failedNight" : undefined,
        }),
        now: yield* Clock.currentTimeMillis,
        urgent: true,
      }) !== "notify" ||
      secretName === ""
    ) {
      return off;
    }
    const webhookUrl = yield* (yield* NukoBotSecretReader)(secretName);
    return yield* pageSidetone({
      webhookUrl,
      title: thread.title,
      body:
        holdsSecretValue(input.message) || quotesHoldSecretValue(input.message)
          ? "Sent you an urgent message. Open Nuko to read it."
          : input.message,
      dedupKey: `nuko-urgent:${key}`,
    });
  }).pipe(
    Effect.orElseSucceed((): PageOutcome => ({
      status: "failed",
      reason: "settings or webhook secret unreadable",
    })),
  );
  if (page.status === "failed") yield* Effect.logWarning("Nuko urgent Sidetone page failed", page);

  return {
    pushed: push.state === "delivered" || (push.state === "failed" && push.failed < push.devices),
    message: ["Accepted for this thread.", pushLine(push), pageLine(page)]
      .filter((line) => line !== null)
      .join(" "),
  };
});
