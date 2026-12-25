import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProviderInstanceId, ProviderSessionId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import type * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import {
  answers,
  createsBots,
  messagesBot,
  ownerJoins,
  ownerStarts,
  postsToGroup,
  QUEUE,
  SEND_NOW,
} from "./ownerChat.testkit.ts";

const lead = Thread.ref("lead");
const review = Thread.ref("review");
const guide = Thread.ref("bot-guide");
const other = Thread.ref("bot-other");
const story = (name: string) =>
  Story.make({ name, openEnded: true, continueThreadsAfterServerUpdate: true });

const says = (text: string) => Story.emit(Provider.assistantMessage(lead, text));
const callsATool = Story.emit(
  Provider.toolCompleted(lead, { toolName: "Bash", input: { command: "git push" }, output: {} }),
);
const resultJoins = (result: string): ReadonlyArray<Steps> => [
  ...Story.runningTurn(lead, "Fix the queue"),
  Story.when(Thread.delegate(lead, "Review the fix", { as: review, completionWake: "always" })),
  ...Story.turnStarts(review, /Review the fix/),
  says("The review runs."),
  Story.emit(Provider.assistantMessage(review, result)),
  Story.emit(Provider.turnCompleted(review)),
  Story.call(Provider.steerTurn, { threadId: lead, text: /APPROVED/ }),
  Story.succeed(Provider.steerTurn),
];
const resultJoinsTheTurn = resultJoins("APPROVED");
const serverRestarts: ReadonlyArray<Steps> = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

const asLead: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-restart"),
  requestNamespace: "session-lead",
  thread: {
    threadId: lead,
    providerSessionId: "session-lead",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const layerTools = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        ThreadLaunchService.ThreadLaunchService,
        {} as ThreadLaunchService.ThreadLaunchService["Service"],
      ),
      Layer.succeed(GitVcsDriver.GitVcsDriver, {} as GitVcsDriver.GitVcsDriver["Service"]),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        list: () => Effect.succeed([]),
      } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
      Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
        list: () => Effect.succeed({ tasks: [] }),
      } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
      Layer.succeed(ProjectService.ProjectService, {} as ProjectService.ProjectService["Service"]),
      Layer.succeed(SecretRequests.SecretRequests, {} as SecretRequests.SecretRequests["Service"]),
      Layer.succeed(
        RemoteDelegation.RemoteDelegation,
        {} as RemoteDelegation.RemoteDelegation["Service"],
      ),
      ServerSettings.layerTest(),
      NodeCrypto.layer,
    ),
  ),
);

// Regression for 541c7b1caf3
describe("a delegated result the agent had taken when the server restarted", () => {
  it.effect("541c7b1caf3 is named when the turn resumes, and nothing it began is done twice", () =>
    story("owes-result")(
      ...resultJoinsTheTurn,
      ...serverRestarts,
      ...Story.turnStarts(
        lead,
        /Continue where you left off.*APPROVED.*even if this chat says that no response was.*check what took effect/su,
      ),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      Story.projection(lead, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
          1,
        ),
      ),
    ),
  );

  it.effect("541c7b1caf3 is named when only a working line and a tool call followed it", () =>
    story("owes-started-result")(
      ...resultJoinsTheTurn,
      says("I look at the result now."),
      callsATool,
      ...serverRestarts,
      ...Story.turnStarts(lead, /APPROVED.*check what took effect/su),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      Story.projection(lead, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
          1,
        ),
      ),
    ),
  );

  it.effect("541c7b1caf3 is not named again once a final answer followed it", () =>
    story("owes-nothing")(
      ...resultJoinsTheTurn,
      Story.emit(Provider.assistantMessage(lead, "Approved.", { phase: "final_answer" })),
      ...serverRestarts,
      ...Story.turnStarts(lead, /^(?!.*APPROVED).*Continue where you left off/su),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("2 minutes"),
      Story.projection(lead, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
          1,
        ),
      ),
    ),
  );

  it.effect("541c7b1caf3 stays named beside what the owner sent instead of the resumed turn", () =>
    story("owes-after-replaced-resume")(
      ...resultJoinsTheTurn,
      ...serverRestarts,
      ...Story.turnStarts(lead, /APPROVED/),
      Story.when(Thread.restart(lead, "Fix the blue one first")),
      ...Story.turnInterrupts(lead),
      ...Story.turnStarts(lead, /the blue one/),
      ...serverRestarts,
      ...Story.turnStarts(
        lead,
        /^(?!.*"Continue where).*no final answer from you yet to:.*the blue one.*you followed:.*APPROVED/su,
      ),
      Story.projection(lead, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ delegatedCompletion }) => delegatedCompletion !== undefined),
          1,
        ),
      ),
    ),
  );

  it.effect("541c7b1caf3 names a group post with its group and how to answer there", () =>
    story("owes-group-answer")(
      ...[createsBots(guide, other), ownerStarts(other, "Ask in the group")].flat(),
      ...[postsToGroup(other, guide, "Who opens on Friday?")].flat(),
      ...Story.turnStarts(guide, /Who opens on Friday/),
      ...serverRestarts,
      ...Story.turnStarts(
        guide,
        /you followed:.*posted in Bot group chat "Opening".*reply with t3_bot_group_message.*"Who opens on Friday\?"/su,
      ),
      Story.projection(guide, ({ runs }) => assert.lengthOf(runs, 2)),
    ),
  );

  it.effect.each([
    { when: "nobody else wrote", joins: [], sendsItself: [] },
    {
      when: "it also sent an update that needs no answer",
      joins: [
        ...[messagesBot(other, guide, "The sign is up.", SEND_NOW, false)].flat(),
        Story.call(Provider.steerTurn, { threadId: guide, text: /The sign is up/ }),
        Story.succeed(Provider.steerTurn),
      ],
      sendsItself: [],
    },
    {
      when: "the owner joined later",
      joins: [ownerJoins(guide, "Fix the sign too")].flat(),
      sendsItself: [
        ...Story.turnStarts(guide, /Your answer was not sent to a thread that asked you/),
        ...[messagesBot(guide, other, "Friday works.", QUEUE, false)].flat(),
        Story.emit(Provider.turnCompleted(guide)),
      ],
    },
  ])(
    "541c7b1caf3 a Bot that asked gets the answer once after a restart when $when",
    ({ when, joins, sendsItself }) =>
      story(`owes-bot-answer-${when.replaceAll(" ", "-")}`)(
        ...[createsBots(guide, other), ownerStarts(other, "Ask the guide")].flat(),
        ...[messagesBot(other, guide, "Which day works?", QUEUE)].flat(),
        ...Story.turnStarts(guide, /Which day works/),
        ...joins,
        ...serverRestarts,
        ...Story.turnStarts(
          guide,
          /^(?!.*closing text).*you followed:.*bot-other.*"Which day works\?"/su,
        ),
        ...[answers(guide, "Friday works.")].flat(),
        Story.advance("1 minute"),
        ...sendsItself,
        Story.advance("2 minutes"),
        Story.projection(other, ({ messages }) =>
          assert.lengthOf(
            messages.filter(({ role, text }) => role === "user" && text.includes("Friday works.")),
            1,
          ),
        ),
      ),
  );

  it.effect("541c7b1caf3 says how to read long news in full when the old session is gone", () => {
    const long = (start: string, times: number, end: string) =>
      `${start} ${"and more ".repeat(times)}${end}`;
    return Story.make({
      name: "owes-long-result",
      openEnded: true,
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { scriptResumeThread: true } },
    })(
      ...resultJoins(long("APPROVED", 300, "LAST_REMARK")),
      Story.when(
        Thread.steer(lead, long("QUESTION", 2_800, "LAST_WORD"), {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: review,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: lead, text: /QUESTION/ }),
      Story.succeed(Provider.steerTurn),
      Story.when(
        Thread.setModel(lead, { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
      ),
      Story.call(Provider.applyModelSelection, { threadId: lead }),
      Story.succeed(Provider.applyModelSelection),
      ...serverRestarts,
      Story.call(Provider.resumeThread, { threadId: lead }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerThreadId,
            providerSessionId: ProviderSessionId.make("missing"),
          }),
      ),
      ...Story.turnStarts(
        lead,
        /no final answer from you followed:.*APPROVED.*QUESTION.*check what took effect/su,
      ),
      Story.projection(lead, ({ contextHandoffs }) =>
        assert.strictEqual(contextHandoffs.at(-1)?.strategy, "full_thread_summary"),
      ),
      Story.perform(
        "the agent makes both calls the way the note writes them",
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const tools = yield* OrchestratorMcpService.OrchestratorMcpService;
          const { messages } = yield* threads.getThreadRecords(lead, ["messages"], {});
          const note = messages.find(({ id }) =>
            id.startsWith("message:restart-continuation:"),
          )!.text;
          assert.notMatch(note, /LAST_REMARK|LAST_WORD/u);
          assert.include(
            note,
            `[T3 Code: the agent in T3 thread "${review}" sent this message, not the user.] "QUESTION`,
          );
          const callIn = (tool: string) =>
            JSON.parse(
              new RegExp(`This one is shortened\\. .*${tool} (\\{.*?\\})`, "u").exec(note)![1]!,
            );

          const { summary } = yield* tools.taskStatus(asLead, callIn("task_status").taskId);
          assert.match(summary ?? "", /LAST_REMARK$/u);

          const read = callIn("t3_thread_read");
          const [first] = (yield* tools.readThread(asLead, read)).items;
          assert.isTrue(first?.textTruncated);
          assert.match(note, /textTruncated.*textOffset=nextTextOffset/u);
          const [rest] = (yield* tools.readThread(asLead, {
            ...read,
            textOffset: first!.nextTextOffset,
          })).items;
          assert.match(rest?.text ?? "", /LAST_WORD$/u);
        }).pipe(Effect.provide(layerTools)),
      ),
    );
  });
});
