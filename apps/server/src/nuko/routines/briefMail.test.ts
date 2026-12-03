import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { nukoBriefMail } from "./routineTasks.ts";

it.effect("tells the brief when Settings can't be read, instead of leaving mail out silently", () =>
  Effect.gen(function* () {
    const settings = {
      getSettings: Effect.fail({ _tag: "ServerSettingsError", message: "secret file unreadable" }),
    } as unknown as Parameters<typeof nukoBriefMail>[0] extends Option.Option<infer S> ? S : never;
    const mail = yield* nukoBriefMail(Option.some(settings), true, Effect.succeed(false));
    assert.strictEqual(
      mail.sentMail?.gap,
      "Settings could not be read, so neither mail nor calendars were read",
    );
  }),
);
