/**
 * Protected regression tests: a dream note whose target was retired wakes no Bot.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as BotService from "../../../bots/BotService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as RoutineService from "../../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../../routines/RoutineTestkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import {
  dreamTestLayer,
  insertProjectionMessage,
  startDreamRoutine,
} from "../../memory/dream.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

// Regression for #408: https://github.com/nuko-nova-dynamics/nuko/pull/408
it.effect.each(["removed", "mixed", "unreadable", "expired-shadow"] as const)(
  "#408 rechecks captured dream note targets at settlement: %s",
  (scenario) => {
    const world = makeRoutineWorld();
    const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dream-note-retired-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const routines = yield* RoutineService.RoutineService;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
      const path = yield* Path.Path;
      const botDirectory = path.join(baseDir, "bots", BotService.memoryFolderName(botId));
      const folder = path.join(botDirectory, "notes");
      yield* fs.makeDirectory(folder, { recursive: true });
      const slug = scenario === "expired-shadow" ? "notes" : "obsolete";
      const targetPath = path.join(folder, `${slug}.md`);
      if (scenario === "expired-shadow") {
        yield* fs.writeFileString(path.join(botDirectory, "notes.md"), "Original legacy note.");
      }
      yield* fs.writeFileString(
        targetPath,
        scenario === "expired-shadow"
          ? "---\nuntil: 2026-12-04\n---\nCanonical note shadows legacy."
          : "Current title: old decision.",
      );
      yield* fs.writeFileString(path.join(folder, "still-current.md"), "Keep a separate note.");

      const taskId = yield* startDreamRoutine;
      const evidence = [
        "Use the new review checklist.",
        "Keep short summaries.",
        "Review before sending.",
      ];
      for (const [index, text] of evidence.entries()) {
        yield* insertProjectionMessage(sql, {
          id: `dream-note-owner-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const launch = world.launched[0]!;

      if (scenario !== "expired-shadow") yield* fs.remove(targetPath);
      if (scenario === "expired-shadow")
        yield* TestClock.setTime(Date.parse("2026-12-05T12:00:00.000Z"));
      if (scenario === "unreadable") {
        const other = path.join(baseDir, "uncopied-fixture.txt");
        yield* fs.writeFileString(other, "Never expose this fixture content.");
        yield* fs.symlink(other, targetPath);
      }

      const proposal = (target: string, index: number) => ({
        target,
        now: evidence[index],
        from: [index + 1],
        evidence: [evidence[index]],
      });
      const run = world.finishRun(
        launch.threadId!,
        "completed",
        JSON.stringify({
          outdated: [
            proposal(slug, 0),
            ...(scenario === "mixed"
              ? [proposal("still-current", 1), proposal("preferences.md", 2)]
              : []),
          ],
        }),
      );
      yield* routines.handleRunSettled({
        threadId: launch.threadId!,
        runId: run.id,
        outcome: "completed",
      });
      const staleOnly = scenario === "removed" || scenario === "expired-shadow";
      assert.strictEqual(world.sent.length, staleOnly ? 0 : 1);
      if (scenario === "mixed") {
        assert.notInclude(world.sent[0]!.text, "Target: obsolete");
        assert.include(world.sent[0]!.text, "Target: still-current");
        assert.include(world.sent[0]!.text, "Target: preferences.md");
      } else if (scenario === "unreadable") {
        assert.notInclude(world.sent[0]!.text, "Never expose this fixture content.");
      }
    }).pipe(Effect.provide(dreamTestLayer(world).pipe(Layer.provideMerge(config))));
  },
);
