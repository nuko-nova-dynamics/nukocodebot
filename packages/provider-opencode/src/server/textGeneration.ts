import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import { brokenVersionDetail } from "@t3tools/provider-core/server/compatibility";
import type { OpenCodeSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { parseSemver } from "@t3tools/shared/semver";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import {
  OPENCODE_TOOL_FREE_AGENT,
  OPENCODE_TOOL_FREE_SESSION_TITLE,
  openOpenCodeToolFreeServer,
} from "./toolFree.ts";

const GENERATION_TIMEOUT = "3 minutes";
const isTextGenerationError = Schema.is(TextGenerationError);
const isOpenCodeRuntimeError = Schema.is(OpenCodeRuntime.OpenCodeRuntimeError);
/** nuko: the day review's refusal when its OpenCode call cannot run on a tool-free server. */
const OPENCODE_NO_TOOL_FREE_DETAIL = "The selected model cannot run without tools.";

const OpenCodeTextGenerationOperation = Schema.Literals([
  "generateCommitMessage",
  "generatePrContent",
  "generateBranchName",
  "generateThreadTitle",
  "generateReviewGuide",
  "generateTranscriptionPostProcessing",
  "generateStandbySummary", // nuko:
  "generateDayReview", // nuko:
]);

const openCodeTextGenerationErrorContext = {
  operation: OpenCodeTextGenerationOperation,
  cwd: Schema.String,
};

export class OpenCodeTextGenerationSessionRequestError extends Schema.TaggedError<OpenCodeTextGenerationSessionRequestError>()(
  "OpenCodeTextGenerationSessionRequestError",
  {
    ...openCodeTextGenerationErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode session creation request failed for ${this.operation} in ${this.cwd}.`;
  }
}

export class OpenCodeTextGenerationSessionPayloadError extends Schema.TaggedError<OpenCodeTextGenerationSessionPayloadError>()(
  "OpenCodeTextGenerationSessionPayloadError",
  openCodeTextGenerationErrorContext,
) {
  override get message(): string {
    return `OpenCode session.create returned no session payload for ${this.operation} in ${this.cwd}.`;
  }
}

const openCodePromptErrorContext = {
  ...openCodeTextGenerationErrorContext,
  sessionId: Schema.String,
  providerId: Schema.String,
  modelId: Schema.String,
};

export class OpenCodeTextGenerationPromptRequestError extends Schema.TaggedError<OpenCodeTextGenerationPromptRequestError>()(
  "OpenCodeTextGenerationPromptRequestError",
  {
    ...openCodePromptErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode prompt request failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}).`;
  }
}

export class OpenCodeTextGenerationPromptResponseError extends Schema.TaggedError<OpenCodeTextGenerationPromptResponseError>()(
  "OpenCodeTextGenerationPromptResponseError",
  {
    ...openCodePromptErrorContext,
    providerErrorName: Schema.optional(Schema.String),
    statusCode: Schema.optional(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const providerError = this.providerErrorName ? ` ${this.providerErrorName}` : "";
    const status = this.statusCode === undefined ? "" : `, HTTP ${this.statusCode}`;
    return `OpenCode prompt${providerError} failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}${status}).`;
  }
}

function openCodePromptResponseErrorDetail(error: OpenCodeTextGenerationPromptResponseError) {
  if (
    error.providerErrorName === "ProviderAuthError" ||
    error.statusCode === 401 ||
    error.statusCode === 403
  ) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (error.statusCode === 429) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (error.providerErrorName === "ContextOverflowError") {
    return "The prompt is too long for the selected model's context window.";
  }
  if (error.providerErrorName === "MessageAbortedError") {
    return "OpenCode stopped the generation.";
  }
  if (error.statusCode !== undefined) {
    return `The model provider failed the request (HTTP ${error.statusCode}).`;
  }
  return "OpenCode could not generate the text.";
}

export class OpenCodeTextGenerationEmptyOutputError extends Schema.TaggedError<OpenCodeTextGenerationEmptyOutputError>()(
  "OpenCodeTextGenerationEmptyOutputError",
  {
    ...openCodePromptErrorContext,
    responsePartCount: NonNegativeInt,
    textPartCount: NonNegativeInt,
  },
) {
  override get message(): string {
    return `OpenCode returned empty output for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}, ${this.responsePartCount} response parts, ${this.textPartCount} text parts).`;
  }
}

interface OpenCodePromptFailure {
  readonly name?: string;
  readonly statusCode?: number;
}

interface OpenCodeTextPart {
  readonly type: "text";
  readonly text: string;
}

function getOpenCodePromptFailure(error: unknown): OpenCodePromptFailure | null {
  if (!error || typeof error !== "object") {
    return null;
  }

  const name =
    "name" in error && typeof error.name === "string" && error.name.trim().length > 0
      ? error.name.trim()
      : undefined;
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : {};
  const statusCode =
    "statusCode" in data && typeof data.statusCode === "number" && Number.isInteger(data.statusCode)
      ? data.statusCode
      : undefined;
  const hasMessage =
    "message" in data && typeof data.message === "string" && data.message.trim().length > 0;
  if (!name && statusCode === undefined && !hasMessage) {
    return null;
  }

  return {
    ...(name ? { name } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function isOpenCodeTextPart(part: unknown): part is OpenCodeTextPart {
  return (
    part !== null &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string"
  );
}

function getOpenCodeTextResponse(parts: ReadonlyArray<unknown> | undefined): string {
  return (parts ?? [])
    .filter(isOpenCodeTextPart)
    .map((part) => part.text)
    .join("")
    .trim();
}

// nuko: An assistant message's tokens and cost, read defensively from the SDK payload.
function openCodeMessageUsage(info: unknown) {
  const record = info !== null && typeof info === "object" ? (info as Record<string, unknown>) : {};
  const tokens =
    record.tokens !== null && typeof record.tokens === "object"
      ? (record.tokens as Record<string, unknown>)
      : {};
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  return {
    inputTokens: count(tokens.input),
    outputTokens: count(tokens.output),
    reasoningTokens: count(tokens.reasoning),
    costUsd: count(record.cost),
  };
}

export const makeOpenCodeTextGeneration = Effect.fn("makeOpenCodeTextGeneration")(function* (
  openCodeSettings: OpenCodeSettings,
  /** nuko: the instance's environment, for the day review's tool-free server. */
  environment?: NodeJS.ProcessEnv,
) {
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const serverOwner = yield* OpenCodeServerOwner.OpenCodeServerOwner;

  const runOpenCodeJson = Effect.fn("runOpenCodeJson")(function* <S extends Schema.Top>(
    input: TextGenerationOperations.Request<S>,
  ) {
    const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(input.modelSelection.model);
    if (!parsedModel) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: "OpenCode model selection must use the 'provider/model' format.",
      });
    }

    const fileParts = yield* OpenCodeRuntime.toOpenCodeFileParts({
      attachments: input.attachments?.filter((attachment) => attachment.type === "image"),
      resolveAttachmentPath: host.resolveAttachmentPath,
      fileSystem,
    });

    const runAgainstServer = Effect.fn("runOpenCodeJson.runAgainstServer")(
      function* (
        server: Pick<
          OpenCodeRuntime.OpenCodeServerConnection,
          "url" | "serverPassword" | "version"
        >,
        // nuko: set when the call runs on a tool-free server in this empty folder.
        toolFreeDirectory?: string,
      ) {
        const cwd = toolFreeDirectory ?? input.cwd;
        // Text generation does not open a session, so the shared session check never sees it.
        const broken = brokenVersionDetail({
          name: "OpenCode",
          version: server.version,
          advisory: yield* host.compatibility(ProviderDriverKind.make("opencode"), server.version),
        });
        if (broken !== undefined) {
          return yield* new TextGenerationError({ operation: input.operation, detail: broken });
        }
        const client = yield* openCodeRuntime.createOpenCodeSdkClient({
          baseUrl: server.url,
          directory: cwd,
          ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
        });
        const session = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.create(
              {
                title:
                  toolFreeDirectory === undefined
                    ? `T3 Code ${input.operation}`
                    : OPENCODE_TOOL_FREE_SESSION_TITLE,
                // OpenCode Zen refuses free-model requests that carry no tools, so keep read.
                permission: [
                  { permission: "*", pattern: "*", action: "deny" },
                  { permission: "read", pattern: "*", action: "allow" },
                ],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationSessionRequestError({
              operation: input.operation,
              cwd,
              cause,
            }),
        });
        if (!session.data) {
          return yield* new OpenCodeTextGenerationSessionPayloadError({
            operation: input.operation,
            cwd,
          });
        }
        yield* Effect.addFinalizer(() =>
          OpenCodeRuntime.runOpenCodeSdk("session.delete", (signal) =>
            client.session.delete({ sessionID: session.data.id }, { signal }),
          ).pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: "Warn" })),
        );
        const selectedAgent =
          toolFreeDirectory === undefined
            ? getModelSelectionStringOptionValue(input.modelSelection, "agent")
            : OPENCODE_TOOL_FREE_AGENT;
        const selectedVariant = yield* OpenCodeRuntime.resolveOpenCodeVariant(
          client,
          parsedModel,
          OpenCodeRuntime.openCodeVariant(input.modelSelection),
        );
        const promptContext = {
          operation: input.operation,
          cwd,
          sessionId: session.data.id,
          providerId: parsedModel.providerID,
          modelId: parsedModel.modelID,
        };

        const result = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.prompt(
              {
                sessionID: session.data.id,
                model: parsedModel,
                ...(selectedAgent ? { agent: selectedAgent } : {}),
                ...(selectedVariant ? { variant: selectedVariant } : {}),
                parts: [{ type: "text", text: input.prompt }, ...fileParts],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationPromptRequestError({
              ...promptContext,
              cause,
            }),
        }).pipe(
          // Disconnecting the HTTP request does not stop work in a shared or external server.
          Effect.onInterrupt(() =>
            OpenCodeRuntime.runOpenCodeSdk("session.abort", (signal) =>
              client.session.abort({ sessionID: session.data.id }, { signal }),
            ).pipe(
              Effect.interruptible,
              Effect.timeout("10 seconds"),
              Effect.catch(() =>
                Effect.logWarning(
                  "Failed to stop cancelled OpenCode text generation.",
                  promptContext,
                ),
              ),
              Effect.asVoid,
            ),
          ),
        );
        const promptError = result.data?.info?.error;
        const promptFailure = getOpenCodePromptFailure(promptError);
        if (promptFailure) {
          return yield* new OpenCodeTextGenerationPromptResponseError({
            ...promptContext,
            ...(promptFailure.name ? { providerErrorName: promptFailure.name } : {}),
            ...(promptFailure.statusCode !== undefined
              ? { statusCode: promptFailure.statusCode }
              : {}),
            cause: promptError,
          });
        }
        // nuko: Token and cost usage for callers that record it.
        input.onUsage?.(openCodeMessageUsage(result.data?.info));
        const responseParts = result.data?.parts ?? [];
        const rawText = getOpenCodeTextResponse(responseParts);
        if (rawText.length === 0) {
          return yield* new OpenCodeTextGenerationEmptyOutputError({
            ...promptContext,
            responsePartCount: responseParts.length,
            textPartCount: responseParts.filter(isOpenCodeTextPart).length,
          });
        }
        return rawText;
      },
      Effect.scoped,
      Effect.catchTags({
        OpenCodeTextGenerationSessionRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationSessionPayloadError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create returned no session payload.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.prompt request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptResponseError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: openCodePromptResponseErrorDetail(cause),
              cause,
            }),
          ),
        OpenCodeTextGenerationEmptyOutputError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode returned empty output.",
              cause,
            }),
          ),
      }),
    );

    // nuko: the day review reads untrusted text, so it runs only on a tool-free server of its own
    // (no user plugin, custom tool, MCP server or skill), and refuses when one can't be set up.
    // The reason stays in the detail so a refused night's record says what to fix.
    const refuseToolFree = (cause: unknown) =>
      new TextGenerationError({
        operation: input.operation,
        detail:
          cause instanceof Error && cause.message !== ""
            ? `${OPENCODE_NO_TOOL_FREE_DETAIL} ${cause.message}`
            : OPENCODE_NO_TOOL_FREE_DETAIL,
        cause,
      });
    const toolFreeOutput = Effect.gen(function* () {
      const isolated = yield* openOpenCodeToolFreeServer({
        runtime: openCodeRuntime,
        fileSystem,
        settings: openCodeSettings,
        environment,
        fail: (detail) => refuseToolFree(new Error(detail)),
      }).pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause) || isOpenCodeRuntimeError(cause)
            ? cause
            : refuseToolFree(cause),
        ),
      );
      if (parseSemver(isolated.connection.version)?.major !== 1) {
        return yield* refuseToolFree(
          new Error(`OpenCode ${isolated.connection.version} is not a 1.x server.`),
        );
      }
      return yield* runAgainstServer(isolated.connection, isolated.directory);
    }).pipe(Effect.scoped);

    const serverOutput =
      input.operation === "generateDayReview"
        ? toolFreeOutput
        : openCodeSettings.serverUrl.length > 0
          ? openCodeRuntime
              .connectToOpenCodeServer({
                binaryPath: openCodeSettings.binaryPath,
                directory: input.cwd,
                serverUrl: openCodeSettings.serverUrl,
                ...(settingsSecretLiteral(openCodeSettings.serverPassword)
                  ? { serverPassword: settingsSecretLiteral(openCodeSettings.serverPassword) }
                  : {}),
              })
              .pipe(Effect.flatMap(runAgainstServer), Effect.scoped)
          : serverOwner.withServer(runAgainstServer);
    const rawOutput = yield* serverOutput.pipe(
      Effect.timeoutOrElse({
        duration: GENERATION_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "OpenCode did not finish generating in time.",
            }),
          ),
      }),
      Effect.catchTags({
        OpenCodeRuntimeError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
              cause,
            }),
          ),
      }),
    );

    return yield* TextGenerationOperations.decodeJsonReply(input, "OpenCode", rawOutput);
  });

  return TextGenerationOperations.fromRunner(
    "OpenCodeTextGeneration",
    TextGenerationOperations.withoutInvestigation("OpenCode", runOpenCodeJson),
    // nuko: The session denies every permission but read, inside cwd.
    { isolatedJson: true },
  );
});
