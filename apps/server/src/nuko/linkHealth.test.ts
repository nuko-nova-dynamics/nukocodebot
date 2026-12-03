import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { linkNeedsRenewal, linkWarning, renewIdleLinks } from "./linkHealth.ts";

const DAY = 86_400_000;
const now = Date.UTC(2026, 10, 29, 12);
const at = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
const link = {
  environmentId: "env-builder",
  name: "builder",
  reachable: true,
  expiresAt: at(now + 20 * DAY),
};

describe("linkWarning", () => {
  it("stays quiet for a healthy link", () => {
    expect(linkWarning(link, now)).toBeNull();
  });

  it("warns once per expiry for a link that ends within three days", () => {
    const soon = { ...link, expiresAt: at(now + 2 * DAY) };
    const warning = linkWarning(soon, now);
    expect(warning?.key).toBe(`nuko-link-expiry:env-builder:${soon.expiresAt}`);
    expect(warning?.text).toContain("builder");
    // A renewal moves the expiry, so a later warning is a new one.
    const renewed = { ...soon, expiresAt: at(now + 2.5 * DAY) };
    expect(linkWarning(renewed, now)?.key).not.toBe(warning?.key);
  });

  it("warns once per outage for a machine unreachable for a day", () => {
    const since = at(now - DAY);
    const down = { ...link, reachable: false, unreachableSince: since };
    expect(linkWarning(down, now)?.key).toBe(`nuko-link-down:env-builder:${since}`);
    expect(linkWarning({ ...down, unreachableSince: at(now - DAY / 2) }, now)).toBeNull();
  });
});

describe("linkNeedsRenewal", () => {
  const ending = (days: number) => DateTime.makeUnsafe(now + days * DAY);

  it("renews a link once a call would move its end, and never an expired one", () => {
    expect(linkNeedsRenewal(ending(29), now)).toBe(true);
    expect(linkNeedsRenewal(ending(29.5), now)).toBe(false);
    expect(linkNeedsRenewal(ending(-1), now)).toBe(false);
  });
});

it.effect("sends nothing over a link while Linked environments is off here", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const stored = {
      environmentId: EnvironmentId.make("env-builder"),
      label: "builder",
      urls: ["https://builder.example"],
      access: "read-only" as const,
      linkedAt: DateTime.makeUnsafe(0),
      expiresAt: DateTime.makeUnsafe(20 * DAY),
      lastReachedAt: null,
      lastError: null,
    };
    const links = (enabled: boolean) => ({
      enabled: Effect.succeed(enabled),
      names: Effect.succeed([{ environmentId: stored.environmentId, label: stored.label }]),
      get: () => Effect.succeedSome(stored),
    });
    const peers = {
      call: (input: { readonly environmentId: string }) =>
        Effect.sync(() => calls.push(input.environmentId)),
    } as Pick<PeerMcpClient.PeerMcpClient["Service"], "call">;
    yield* renewIdleLinks(links(false), peers);
    expect(calls).toEqual([]);
    yield* renewIdleLinks(links(true), peers);
    expect(calls).toEqual(["env-builder"]);
  }),
);

const toolkit = Toolkit.make(
  Tool.make("t3_environment_read", {
    description: "Reads the environment.",
    success: Schema.Struct({}),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

it.effect("renews a link nobody used, on both machines, so it outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        t3_environment_read: McpToolAccess.reads(() => Effect.succeed({})),
      });
      const box = descriptorOf("environment-box", "Box");
      const peer = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const peers = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linkedAt = (yield* linkTo(links, peer)).linkedAt.epochMilliseconds;
      const expiryThere = peer.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const storedExpiry = links.list.pipe(
        Effect.map((listed) => listed[0]?.expiresAt.epochMilliseconds),
      );
      const bearersSeen = Ref.get(peer.bearers).pipe(Effect.map((seen) => seen.length));

      // Fresh, a call would renew nothing, so none is made.
      const before = yield* bearersSeen;
      yield* renewIdleLinks(links, peers);
      expect(yield* bearersSeen).toBe(before);

      yield* TestClock.adjust("20 days");
      yield* renewIdleLinks(links, peers);
      expect(yield* expiryThere).toBe(linkedAt + 50 * DAY);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * DAY);

      yield* TestClock.adjust("25 days");
      yield* renewIdleLinks(links, peers);
      expect(yield* expiryThere).toBe(linkedAt + 75 * DAY);
      expect((yield* links.list)[0]).toMatchObject({ status: "reachable" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
