import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { acknowledgeStandbyContext, hasPendingHandBack, readHandBackPrompt } from "./handBack.ts";

type Session = ProviderAdapterSessionRuntime;

export interface StandbyRunReceipt {
  readonly readThrough: () => number | undefined;
  readonly committed: (through: number) => void;
}

export const withStandbyRunReceipt =
  <
    Input extends {
      readonly run: OrchestrationV2Run;
      readonly terminal: { readonly status: string };
    },
    E,
    R,
  >(
    write: (event: Input) => Effect.Effect<boolean, E, R>,
    receipt: StandbyRunReceipt | undefined,
    providerTerminal: { readonly status: string; readonly promptDropped?: boolean | undefined },
  ) =>
  (event: Input): Effect.Effect<boolean, E, R> => {
    if (
      receipt === undefined ||
      providerTerminal.status !== "completed" ||
      providerTerminal.promptDropped === true ||
      event.terminal.status !== "completed"
    ) {
      return write(event);
    }
    const through = receipt.readThrough();
    return through === undefined
      ? write(event)
      : write({ ...event, run: { ...event.run, nukoStandbyThrough: through } }).pipe(
          Effect.tap((committed) =>
            Effect.sync(() => {
              if (committed) receipt.committed(through);
            }),
          ),
        );
  };

export function prepareStandbyDelivery(input: {
  readonly sql: SqlClient.SqlClient;
  readonly threadId: ThreadId;
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly slashCommand: boolean;
  readonly plainCommand: boolean;
  readonly nativeResume: boolean;
}) {
  const eligible =
    nukoIsBot(input.thread) && !input.slashCommand && !input.plainCommand && !input.nativeResume;
  const pending = () => eligible && hasPendingHandBack(input.sql, input.threadId);
  let receivedThrough: number | undefined;
  return {
    session: (session: Session, hasUpstreamHandoff: boolean, wrap: () => Session): Session => {
      if (hasUpstreamHandoff) return wrap();
      if (!eligible) return session;
      // A hand-back can arrive while the turn is starting. Check the index when the prompt is sent.
      return {
        ...session,
        startTurn: (turn) =>
          Effect.suspend(() => (pending() ? wrap().startTurn(turn) : session.startTurn(turn))),
      };
    },
    context: Effect.fn("Standby.deliveryContext")(function* <E>(
      parts: readonly string[],
      options: {
        readonly compact: boolean;
        readonly resume?: boolean | undefined;
        readonly userText: string;
        readonly budget: Effect.Effect<number, E>;
      },
    ) {
      const handBack =
        !options.compact && !options.resume && pending()
          ? yield* readHandBackPrompt(
              input.sql,
              input.threadId,
              options.userText,
              parts,
              options.budget,
            )
          : undefined;
      receivedThrough = handBack?.through;
      return [...parts, handBack?.context ?? ""].filter((part) => part !== "").join("\n\n");
    }),
    receipt: {
      readThrough: () => receivedThrough,
      committed: (through: number) => acknowledgeStandbyContext(input.sql, input.threadId, through),
    } satisfies StandbyRunReceipt,
  };
}
