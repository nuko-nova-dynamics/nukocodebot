import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Story, Thread } from "../../../../testkit/story/Story.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { answers, ownerStarts } from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");
const ANSWER = "The hall is free.";

const created = Story.when(
  Thread.create(guide, { title: "Guide", bot: true, nukoSetup: "Help plan it." }),
);

// Regression for #483
it.effect("#483 decides the texts of a Bot that is saved together with its first message", () =>
  Story.make({ name: "a new Bot's texts", openEnded: true })(
    created,
    Story.turnStarts(guide),
    ...answers(guide, "Hi, I'm ready."),
    ...ownerStarts(guide, "Is the hall free?"),
    ...answers(guide, ANSWER),
    Story.perform(
      "the answer carries what the server decided",
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { turnItems } = yield* store.getThreadRecords(guide, ["turnItems"]);
        const decided = turnItems.flatMap((item) =>
          item.type === "assistant_message" && item.text === ANSWER ? [item.nukoShows] : [],
        );
        assert.deepStrictEqual(decided, ["answer"]);
      }),
    ),
  ),
);

// Regression for #547
it.effect("#547 marks who sees the first turn of a Bot in the write that creates it", () =>
  Story.make({ name: "a new Bot's first turn", openEnded: true })(
    created,
    Story.perform(
      "the first turn carries its mark",
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { runs } = yield* store.getThreadRecords(guide, ["runs"]);
        assert.deepStrictEqual(
          runs.map((run) => run.nukoVisibility),
          ["owner"],
        );
      }),
    ),
  ),
);
