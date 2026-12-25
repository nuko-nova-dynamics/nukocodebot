import { ProviderInstanceId, ProviderSessionId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";

const lead = Thread.ref("lead");
const review = Thread.ref("review");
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

  it.effect("541c7b1caf3 says how to read long news in full when the old session is gone", () => {
    const long = (start: string, end: string) => `${start} ${"and more ".repeat(300)}${end}`;
    return Story.make({
      name: "owes-long-result",
      openEnded: true,
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { scriptResumeThread: true } },
    })(
      ...resultJoins(long("APPROVED", "LAST_REMARK")),
      Story.when(
        Thread.steer(lead, long("QUESTION", "LAST_WORD"), {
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
      Story.projection(lead, ({ contextHandoffs, messages, subagents, turnItems }) => {
        assert.strictEqual(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
        const note = messages.find(({ id }) =>
          id.startsWith("message:restart-continuation:"),
        )!.text;
        assert.notMatch(note, /LAST_REMARK|LAST_WORD/u);
        const { taskId } = JSON.parse(
          /This one is shortened\. .*task_status (\{.*?\})/u.exec(note)![1]!,
        );
        const { threadId, itemId } = JSON.parse(
          /This one is shortened\. .*t3_thread_read (\{.*?\})/u.exec(note)![1]!,
        );
        assert.include(subagents.find(({ id }) => id === taskId)?.result, "LAST_REMARK");
        const item = turnItems.find(({ id }) => id === itemId);
        assert.strictEqual(threadId, lead);
        assert.include(item?.type === "user_message" ? item.text : "", "LAST_WORD");
      }),
    );
  });
});
