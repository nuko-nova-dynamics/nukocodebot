import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type NukoBotTools,
  NukoBotToolsPeerReply,
  type OrchestrationV2AppThread,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  type ServedPeer,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { NukoLoginPathCache } from "../loginPath.ts";
import { ensureCopyTables } from "../standby/copyStore.ts";
import * as OtherMachines from "./otherMachines.ts";
import { botToolsPeerRoute, botToolsPeerRouteLayer } from "./peerHttp.ts";
import * as NukoBotToolsLayer from "./service.ts";
import { NukoBotToolsService } from "./tag.ts";

const homeMachine = descriptorOf("environment-home", "Home");
const standby = descriptorOf("environment-standby", "Standby");
const NoTools = Toolkit.make();
const claude = ProviderInstanceId.make("claude-standby");
const SECRET = "sk-live-standby-only-0123456789";
const botId = ThreadId.make("bot:nico");

const tools: NukoBotTools = {
  skills: [{ name: "triage", from: { kind: "machine" } }],
  mcpServers: [{ name: "linear", from: { kind: "nuko" } }],
  secrets: ["LINEAR_TOKEN"],
};

/**
 * The standby's own Bot tools: Claude as its default provider, `linear` in its Nuko settings with
 * `${LINEAR_TOKEN}` in its environment, a `triage` skill only Codex's folder holds, and an `op`
 * that answers every secret with `SECRET`.
 */
const standbyBotTools = Effect.fn("test.standbyBotTools")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(home, "bin");
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.writeFileString(path.join(bin, "op"), `#!/bin/sh\nprintf '%s' '${SECRET}'\n`);
  yield* fs.chmod(path.join(bin, "op"), 0o755);
  const skill = path.join(home, ".agents", "skills", "triage");
  yield* fs.makeDirectory(skill, { recursive: true });
  yield* fs.writeFileString(
    path.join(skill, "SKILL.md"),
    "---\nname: triage\ndescription: Sort new issues.\n---\nSort them.\n",
  );
  const built = yield* Layer.build(
    NukoBotToolsLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProjectStore.ProjectStoreV2, {
            get: () => Effect.succeedNone,
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            findThread: () => Effect.succeed(null),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ServerSettings.ServerSettingsService, {
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              defaultModelSelection: { instanceId: claude, model: "claude-test" },
              mcpServers: {
                linear: {
                  enabled: false,
                  transport: {
                    type: "stdio",
                    command: "linear-mcp",
                    args: [],
                    env: [{ name: "LINEAR_TOKEN", value: "${LINEAR_TOKEN}", sensitive: false }],
                  },
                },
              },
            }),
          } as unknown as ServerSettings.ServerSettingsService["Service"]),
          Layer.succeed(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed([
              { instanceId: claude, driver: "claudeAgent", skills: [] },
            ]),
          } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          ServerConfig.layerTest(home, home),
        ),
      ),
    ),
  );
  const service = Context.get(built, NukoBotToolsService);
  // The standby's own machine: its home folder, its `op`, and no login shell to read.
  const machine = Context.make(HostProcess.Environment, {
    HOME: home,
    PATH: bin,
    OP_SERVICE_ACCOUNT_TOKEN: "ops_test",
  }).pipe(
    Context.add(HostProcess.HomeDirectory, home),
    Context.add(NukoLoginPathCache, { value: { at: Number.MAX_SAFE_INTEGER, path: bin } }),
  );
  return NukoBotToolsService.of({
    ...service,
    checkNames: (names) => service.checkNames(names).pipe(Effect.provideContext(machine)),
  });
});

/** The standby, with `sql` as its database for seeding the copies it holds. */
const serveStandby = Effect.fn("test.serveStandby")(function* (home: string) {
  const botTools = yield* standbyBotTools(home);
  const sql = Context.get(yield* Layer.build(Sqlite.layerMemory), SqlClient.SqlClient);
  const peer = yield* servePeer(
    standby,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
    botToolsPeerRouteLayer.pipe(
      Layer.provide(Layer.succeed(NukoBotToolsService, botTools)),
      Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
    ),
  );
  return { ...peer, sql };
});
type Standby = Effect.Success<ReturnType<typeof serveStandby>>;

/**
 * The standby holds the Bot's copy of `enrollment` from home's `sessionId`, naming `held`;
 * `approved` is the person's answer, null while they have not given one.
 */
const holdCopy = Effect.fn("test.holdCopy")(function* (
  peer: Standby,
  sessionId: string,
  approved: boolean | null,
  enrollment = "enrollment",
  held: NukoBotTools = tools,
) {
  const sql = peer.sql;
  yield* ensureCopyTables(sql);
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_chat_approval (
      enrollment_id TEXT PRIMARY KEY,
      approved INTEGER NOT NULL
    )
  `;
  const snapshot = JSON.stringify({ botConfig: { enabled: true, tools: held } });
  yield* sql`
    INSERT OR REPLACE INTO nuko_standby_copy (enrollment_id, home, bot, session_id, revision,
      snapshot_json)
    VALUES (${enrollment}, ${homeMachine.environmentId}, ${botId}, ${sessionId}, 1, ${snapshot})
  `;
  if (approved === null) return;
  yield* sql`
    INSERT OR REPLACE INTO nuko_standby_chat_approval (enrollment_id, approved)
    VALUES (${enrollment}, ${approved ? 1 : 0})
  `;
});

const homeSession = (peer: ServedPeer) =>
  peer.linkedSessions.pipe(Effect.map(([session]) => session!.sessionId));

/** Asks the standby's route directly, as anything holding `bearer` could. */
const ask = (
  peer: ServedPeer,
  bearer: string | undefined,
  headers: Record<string, string> = {},
  body: unknown = { home: homeMachine.environmentId, bot: botId, enrollmentId: "enrollment" },
) =>
  HttpClient.execute(
    HttpClientRequest.post(`${peer.url}${botToolsPeerRoute}`).pipe(
      HttpClientRequest.setHeaders({
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        ...headers,
      }),
      HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
    ),
  ).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
    ),
    Effect.provide(FetchHttpClient.layer),
  );

const decodeReply = Schema.decodeEffect(Schema.fromJsonString(NukoBotToolsPeerReply));

const statuses = (reply: Pick<NukoBotToolsPeerReply, "checks">) =>
  reply.checks.map((check) => [check.kind, check.name, check.state]);

it.effect(
  "a standby answers the names in the copy it accepted with statuses only, refuses others, and links nothing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nuko-peer-tools-" });
        const peer = yield* serveStandby(home);
        const linking = yield* Layer.build(layerLinkingEnvironment(homeMachine));
        const links = Context.get(linking, PeerLinks.PeerLinks);
        yield* linkTo(links, peer, "read-only");
        const token = (yield* links.resolve(standby.environmentId)).token;

        // Linked, but holding no copy of the Bot, or one the person has not accepted.
        assert.strictEqual((yield* ask(peer, token)).status, 409);
        yield* holdCopy(peer, yield* homeSession(peer), false);
        assert.strictEqual((yield* ask(peer, token)).status, 409);
        yield* holdCopy(peer, yield* homeSession(peer), true);

        // Names the request adds, such as a vault item's, are not checked.
        const added = {
          home: homeMachine.environmentId,
          bot: botId,
          enrollmentId: "enrollment",
          tools: { secrets: ["BANK"] },
        };
        const answered = yield* ask(peer, token, {}, added);
        assert.strictEqual(answered.status, 200);
        // The secret resolved there and fills `linear`'s environment, yet never crosses.
        assert.notInclude(answered.text, SECRET);
        const reply = yield* decodeReply(answered.text);
        assert.deepStrictEqual(statuses(reply), [
          ["skill", "triage", "ready"],
          ["mcpServer", "linear", "ready"],
          ["secret", "LINEAR_TOKEN", "ready"],
        ]);
        assert.strictEqual(reply.driver, "claudeAgent");
        // On the Bot's own machine that skill would be linked into a folder for its session.
        assert.isFalse(yield* fs.exists(`${home}/bot-tools`));

        // Another machine's link reaches the route but not this Bot's copy.
        const otherHome = yield* peer.auth.issueMcpClientSession({
          label: "Other machine",
          access: "read-only",
          peerLink: true,
          client: { deviceType: "bot" },
        });
        assert.strictEqual((yield* ask(peer, otherHome.token)).status, 409);

        const outsideAgent = yield* peer.auth.issueMcpClientSession({
          label: "Outside agent",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        });
        assert.strictEqual((yield* ask(peer, outsideAgent.token)).status, 403);
        const owner = yield* peer.auth.issueSession({ scopes: [] });
        assert.strictEqual((yield* ask(peer, owner.token)).status, 401);
        assert.strictEqual((yield* ask(peer, undefined)).status, 401);
        assert.strictEqual(
          (yield* ask(peer, token, { origin: "https://example.com" })).status,
          403,
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("a standby refuses a peer link once Linked environments is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nuko-peer-tools-" });
      const peer = yield* serveStandby(home);
      const links = Context.get(
        yield* Layer.build(layerLinkingEnvironment(homeMachine)),
        PeerLinks.PeerLinks,
      );
      yield* linkTo(links, peer, "read-only");
      const token = (yield* links.resolve(standby.environmentId)).token;
      yield* holdCopy(peer, yield* homeSession(peer), true);
      assert.strictEqual((yield* ask(peer, token)).status, 200);

      yield* peer.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      const off = yield* ask(peer, token);
      assert.strictEqual(off.status, 403);
      assert.include(off.text, "Linked environments");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

const bot = {
  id: botId,
  lineage: { parentThreadId: null },
  modelSelection: { instanceId: claude, model: "claude-test" },
  botConfig: { enabled: true, muteChildren: false, tools },
} as unknown as OrchestrationV2AppThread;

/** Home's view of its standby `peer`, holding `enrollment` as the Bot's current enrollment. */
const homeOf = Effect.fn("test.homeOf")(function* (peer: Standby, enrollment = "enrollment") {
  const linking = yield* Layer.build(layerLinkingEnvironment(homeMachine));
  yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), peer, "read-only");
  const sql = Context.get(linking, SqlClient.SqlClient);
  yield* ensureCopyTables(sql);
  yield* sql`
    INSERT INTO nuko_standby_home (bot, standby, enrollment_id, snapshot_json, revision,
      reverse_session_id)
    VALUES (${bot.id}, ${standby.environmentId}, ${enrollment}, '{}', 1, 'session')
  `;
  const machines = Context.get(
    yield* Layer.build(
      OtherMachines.layer.pipe(
        Layer.provide(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            findThread: () => Effect.succeed(bot),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeedContext(linking)),
      ),
    ),
    OtherMachines.NukoOtherMachines,
  );
  return { machines, sql, settings: Context.get(linking, ServerSettings.ServerSettingsService) };
});

// Live: the link's probe retries on a one-second timer before it calls a machine unreachable.
it.live("shows the standby's last answer and its age once the standby can't be reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nuko-peer-tools-" });
      const standbyScope = yield* Scope.make();
      const peer = yield* serveStandby(home).pipe(Scope.provide(standbyScope));
      const { machines } = yield* homeOf(peer);
      yield* holdCopy(peer, yield* homeSession(peer), true);

      assert.deepStrictEqual(yield* machines.machines({ threadId: bot.id }), {
        machines: [{ environmentId: standby.environmentId, label: "Standby", role: "standby" }],
      });
      const input = { threadId: bot.id, environmentId: standby.environmentId };
      const first = yield* machines.inspect(input);
      assert.isTrue(first.reachable);
      assert.isNotNull(first.checkedAt);
      assert.strictEqual(first.checks.length, 3);

      yield* Scope.close(standbyScope, Exit.void);
      const later = yield* machines.inspect(input);
      assert.isFalse(later.reachable);
      assert.strictEqual(later.reason, "It can't be reached now.");
      assert.strictEqual(later.checkedAt, first.checkedAt);
      assert.deepStrictEqual(later.checks, first.checks);

      const elsewhere = yield* machines
        .inspect({ ...input, environmentId: homeMachine.environmentId })
        .pipe(Effect.flip);
      assert.match(elsewhere.message, /not one where this Bot's tools are checked/);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect(
  "a standby re-enrolled before its old copy retires answers only from the new copy once approved",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nuko-peer-tools-" });
        const peer = yield* serveStandby(home);
        const { machines, sql } = yield* homeOf(peer, "enrollment-old");
        const session = yield* homeSession(peer);
        yield* holdCopy(peer, session, true, "enrollment-old");
        const input = { threadId: bot.id, environmentId: standby.environmentId };
        const first = yield* machines.inspect(input);
        assert.isTrue(first.reachable);
        assert.strictEqual(first.checks.length, 3);

        // Removed and set again: the old approved copy is still there, the new one awaits approval.
        const renamed: NukoBotTools = { secrets: ["LINEAR_TOKEN"] };
        yield* holdCopy(peer, session, null, "enrollment-new", renamed);
        yield* sql`UPDATE nuko_standby_home SET enrollment_id = 'enrollment-new'`;
        const pending = yield* machines.inspect(input);
        assert.isFalse(pending.reachable);
        assert.isTrue(pending.awaitingApproval);
        // The old enrollment's answer is not this enrollment's last answer.
        assert.isNull(pending.checkedAt);
        assert.deepStrictEqual(pending.checks, []);

        yield* holdCopy(peer, session, true, "enrollment-new", renamed);
        const approved = yield* machines.inspect(input);
        assert.isTrue(approved.reachable);
        assert.isFalse(approved.awaitingApproval);
        assert.deepStrictEqual(statuses(approved), [["secret", "LINEAR_TOKEN", "ready"]]);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("home sends no check once Linked environments is off there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nuko-peer-tools-" });
      const peer = yield* serveStandby(home);
      const { machines, settings } = yield* homeOf(peer);
      yield* holdCopy(peer, yield* homeSession(peer), true);
      const input = { threadId: bot.id, environmentId: standby.environmentId };
      assert.isTrue((yield* machines.inspect(input)).reachable);

      yield* settings.updateSettings({ linkedEnvironmentsEnabled: false });
      const off = yield* machines.inspect(input);
      assert.isFalse(off.reachable);
      assert.isTrue(off.linksOff);
      assert.strictEqual(off.reason, PeerLinks.LINKED_ENVIRONMENTS_OFF);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);
