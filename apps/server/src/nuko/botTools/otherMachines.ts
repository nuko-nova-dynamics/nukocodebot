import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { NukoBotChatError } from "@t3tools/contracts/nuko/botChat";
import {
  type NukoBotToolsMachine,
  type NukoBotToolsMachineInput,
  type NukoBotToolsMachineInspection,
  type NukoBotToolsMachines,
  type NukoBotToolsMachinesInput,
  NukoBotToolsPeerReply,
  NukoBotToolsPeerRequest,
} from "@t3tools/contracts/nuko/botTools";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { botToolsPeerRoute } from "./peerHttp.ts";

/** Answers kept per Bot and machine; a home server has few of each. */
const MAX_REMEMBERED = 200;

class NukoPeerCheckError extends Schema.TaggedError<NukoPeerCheckError>()("NukoPeerCheckError", {
  kind: Schema.Literals([
    "linksOff",
    "unreachable",
    "refused",
    "outdated",
    "notStandingBy",
    "awaitingApproval",
  ]),
  /** Why links are off here, from the managed policy that turns them off. */
  disabled: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.kind) {
      case "linksOff":
        return this.disabled ?? "Linked environments are off on this machine.";
      case "unreachable":
        return "It can't be reached now.";
      case "refused":
        return "It refused the check. Check the link on both machines.";
      case "outdated":
        return "Its Nuko is too old to check a Bot's tools. Update it.";
      case "notStandingBy":
        return "It hasn't accepted this Bot's standby copy yet.";
      case "awaitingApproval":
        return "Its owner hasn't approved this Bot there yet.";
    }
  }
}

const encodeRequest = Schema.encodeEffect(NukoBotToolsPeerRequest);
const decodeReply = Schema.decodeUnknownEffect(NukoBotToolsPeerReply);
const decodeConflict = Schema.decodeUnknownEffect(
  Schema.Struct({ awaitingApproval: Schema.optionalKey(Schema.Boolean) }),
);

/** A machine the Bot's tools are checked on, with the enrollment home last sent it. */
interface KnownMachine {
  readonly machine: NukoBotToolsMachine;
  readonly enrollmentId: string;
}

export class NukoOtherMachines extends Context.Service<
  NukoOtherMachines,
  {
    /** The Bot's machines besides its home: its standby, while it has one. */
    readonly machines: (
      input: NukoBotToolsMachinesInput,
    ) => Effect.Effect<NukoBotToolsMachines, NukoBotChatError>;
    /**
     * The Bot's names as one of those machines sees them, asked over the peer link. A machine that
     * does not answer gets the last answer kept since this server started.
     */
    readonly inspect: (
      input: NukoBotToolsMachineInput,
    ) => Effect.Effect<NukoBotToolsMachineInspection, NukoBotChatError>;
  }
>()("t3/nuko/botTools/otherMachines/NukoOtherMachines") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const home = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const last = new Map<string, NukoBotToolsPeerReply>();

  const botOf = Effect.fn("Nuko.otherMachinesBot")(function* (threadId: string) {
    const thread = yield* projections
      .findThread(threadId as NukoBotToolsMachinesInput["threadId"])
      .pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this message
        Effect.mapError(() => new NukoBotChatError({ message: "Could not read the Bot." })),
      );
    if (!nukoIsBot(thread, true))
      return yield* new NukoBotChatError({ message: `Thread ${threadId} is not a Bot.` });
    return thread;
  });

  const machinesOf = Effect.fn("Nuko.otherMachinesList")(function* (threadId: string) {
    // The standby's table exists once the standby service has started on this server.
    const rows = yield* sql<{ standby: string; enrollment_id: string }>`
      SELECT standby, enrollment_id FROM nuko_standby_home WHERE bot = ${threadId}
    `.pipe(Effect.orElseSucceed(() => []));
    return yield* Effect.forEach(rows, ({ standby, enrollment_id }) =>
      links.get(EnvironmentId.make(standby)).pipe(
        Effect.map(Option.map((link) => link.label)),
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map((label): KnownMachine => ({
          machine: {
            environmentId: EnvironmentId.make(standby),
            label: Option.getOrElse(label, () => standby),
            role: "standby",
          },
          enrollmentId: enrollment_id,
        })),
      ),
    );
  });

  const ask = Effect.fn("Nuko.askOtherMachine")(
    function* (target: EnvironmentId, bot: ThreadId, enrollmentId: string) {
      // A saved link's token outlives a managed policy that turns links off, so it is checked first.
      if (links.disabled !== undefined)
        return yield* new NukoPeerCheckError({ kind: "linksOff", disabled: links.disabled });
      const link = yield* links.resolve(target).pipe(
        Effect.mapError(
          (error) =>
            new NukoPeerCheckError({
              kind: error.reason === "unreachable" ? "unreachable" : "refused",
              cause: error,
            }),
        ),
      );
      const body = yield* encodeRequest({ home, bot, enrollmentId }).pipe(
        Effect.mapError((cause) => new NukoPeerCheckError({ kind: "refused", cause })),
      );
      const response = yield* HttpClient.withScope(http).execute(
        HttpClientRequest.post(new URL(botToolsPeerRoute, link.url)).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      if (response.status === 404) return yield* new NukoPeerCheckError({ kind: "outdated" });
      if (response.status === 409) {
        const conflict = yield* response.json.pipe(
          Effect.flatMap(decodeConflict),
          Effect.orElseSucceed(() => ({ awaitingApproval: false })),
        );
        return yield* new NukoPeerCheckError({
          kind: conflict.awaitingApproval === true ? "awaitingApproval" : "notStandingBy",
        });
      }
      if (response.status !== 200)
        return yield* new NukoPeerCheckError({
          kind: response.status >= 500 ? "unreachable" : "refused",
        });
      return yield* response.json.pipe(Effect.flatMap(decodeReply));
    },
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeout("15 seconds"),
    Effect.mapError((error) =>
      error._tag === "NukoPeerCheckError"
        ? error
        : new NukoPeerCheckError({ kind: "unreachable", cause: error }),
    ),
  );

  const machines: NukoOtherMachines["Service"]["machines"] = Effect.fn("Nuko.otherMachines")(
    function* (input) {
      yield* botOf(input.threadId);
      const known = yield* machinesOf(input.threadId);
      return { machines: known.map((entry) => entry.machine) };
    },
  );

  const inspect: NukoOtherMachines["Service"]["inspect"] = Effect.fn("Nuko.inspectOtherMachine")(
    function* (input) {
      const bot = yield* botOf(input.threadId);
      const target = (yield* machinesOf(input.threadId)).find(
        (entry) => entry.machine.environmentId === input.environmentId,
      );
      if (target === undefined)
        return yield* new NukoBotChatError({
          message: "That machine is not one where this Bot's tools are checked.",
        });
      // A re-enrolled standby starts over: an answer about its earlier copy is not about this one.
      const key = `${input.threadId}\n${input.environmentId}\n${target.enrollmentId}`;
      const answer = yield* ask(input.environmentId, bot.id, target.enrollmentId).pipe(
        Effect.result,
      );
      if (answer._tag === "Success") {
        last.delete(key);
        last.set(key, answer.success);
        if (last.size > MAX_REMEMBERED) last.delete(last.keys().next().value!);
        return {
          environmentId: input.environmentId,
          reachable: true,
          awaitingApproval: false,
          linksOff: false,
          reason: null,
          ...answer.success,
        };
      }
      const kept = last.get(key);
      return {
        environmentId: input.environmentId,
        reachable: false,
        awaitingApproval: answer.failure.kind === "awaitingApproval",
        linksOff: answer.failure.kind === "linksOff",
        reason: answer.failure.message,
        checkedAt: kept?.checkedAt ?? null,
        driver: kept?.driver ?? null,
        checks: kept?.checks ?? [],
      };
    },
  );

  return NukoOtherMachines.of({ machines, inspect });
});

export const layer = Layer.effect(NukoOtherMachines, make);
