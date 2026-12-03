import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { VOICE_REPLIES_MANAGED_HOOKS } from "../voice/check.ts";
import { nukoBriefMail, nukoVoiceReplies } from "./routineTasks.ts";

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

it.effect("reads no draft replies on a machine whose managed settings run hooks", () =>
  Effect.gen(function* () {
    let reads = 0;
    const read = Effect.sync(() => {
      reads++;
      return { pairs: [], skipped: { unsent: 0, unchanged: 0, ambiguous: 0 }, gap: null };
    });
    const drafts = [{ thread: "thr_ana" }];
    const hooked = yield* nukoVoiceReplies(drafts, true, Effect.succeed(true), read);
    assert.deepStrictEqual(hooked, VOICE_REPLIES_MANAGED_HOOKS);
    assert.strictEqual(reads, 0);
    yield* nukoVoiceReplies(drafts, true, Effect.succeed(false), read);
    assert.strictEqual(reads, 1);
  }),
);
