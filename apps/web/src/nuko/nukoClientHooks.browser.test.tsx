import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { expect, it, vi } from "vite-plus/test";

import {
  NukoApprovalLapses,
  useNukoApprovalLapseCount,
} from "~/nuko/approvalRules/NukoApprovalRuleActions";
import { useNukoApprovalRules } from "~/nuko/approvalRules/useApprovalRules";
import { routineEnvironment } from "~/nuko/routines/state";
import { useNukoAwayPauseBanner } from "~/nuko/routines/useNukoAwayPauseBanner";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { render } from "../../test/render";

const envId = EnvironmentId.make("env-hooks");
const ordinaryRef: ScopedThreadRef = {
  environmentId: envId,
  threadId: ThreadId.make("ordinary-1"),
};

it("gates Bot-only subscriptions on ordinary threads and keeps empty results stable", async () => {
  using sessionSpy = vi.spyOn(environmentSession, "sessionStateAtom");
  using permissionSpy = vi.spyOn(routineEnvironment.resolveAwayPause, "permissionAtom");
  using routineLiveSpy = vi.spyOn(routineEnvironment, "live");

  const capturedBanners: Array<ReadonlyArray<unknown>> = [];
  const capturedLapses: Array<ReadonlyArray<unknown>> = [];

  function Probe(props: { readonly tick: number }) {
    const banners = useNukoAwayPauseBanner(envId, false);
    const rules = useNukoApprovalRules(ordinaryRef);
    const lapseCount = useNukoApprovalLapseCount(ordinaryRef);
    capturedBanners.push(banners);
    capturedLapses.push(rules.lapses);
    return (
      <div data-tick={props.tick}>
        <span data-testid="summary">{`${banners.length}:${rules.isBot}:${lapseCount}`}</span>
        <NukoApprovalLapses threadRef={ordinaryRef} />
      </div>
    );
  }

  await using screen = await render(
    <AppAtomRegistryProvider>
      <Probe tick={1} />
    </AppAtomRegistryProvider>,
  );
  await screen.rerender(
    <AppAtomRegistryProvider>
      <Probe tick={2} />
    </AppAtomRegistryProvider>,
  );

  expect(screen.getByTestId("summary").element().textContent).toBe("0:false:0");
  expect(sessionSpy).not.toHaveBeenCalled();
  expect(permissionSpy).not.toHaveBeenCalled();
  expect(routineLiveSpy).not.toHaveBeenCalled();
  expect(capturedBanners[0]).toBe(capturedBanners[1]);
  expect(capturedLapses[0]).toBe(capturedLapses[1]);
});
