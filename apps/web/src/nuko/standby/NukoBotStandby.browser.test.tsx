import { standbyStatusLine } from "@t3tools/client-runtime/nuko/standby";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { NukoStandbyStatus } from "./NukoBotStandby";

const waiting = standbyStatusLine({
  status: { status: "not-ready", reason: null, approval: "pending", copyReady: true },
  standbyName: "VPS",
  now: Date.parse("2026-11-30T12:00:00.000Z"),
});
const approvable = standbyStatusLine({
  status: { status: "not-ready", reason: null, approval: "pending", copyReady: true },
  standbyName: "VPS",
  own: { request: { status: "pending" }, linksEnabled: true, canDecide: true },
  now: Date.parse("2026-11-30T12:00:00.000Z"),
});

it("says the standby waits for approval and where to give it", async () => {
  await using screen = await render(
    <NukoStandbyStatus
      line={waiting}
      lastCopiedAt={null}
      reason={null}
      approveLabel={null}
      approving={false}
      onApprove={() => undefined}
    />,
  );

  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent(
      "Waiting for approval on VPS · Approve it in Settings, Environments on VPS.",
    );
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("approves from the Bot page when the client is signed in to the standby", async () => {
  const onApprove = vi.fn();
  await using screen = await render(
    <NukoStandbyStatus
      line={approvable}
      lastCopiedAt={null}
      reason={null}
      approveLabel="Approve on VPS"
      approving={false}
      onApprove={onApprove}
    />,
  );

  await expect.element(screen.getByRole("status")).toHaveTextContent("Waiting for approval on VPS");
  await expect.element(screen.getByText(/Approve it in Settings/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Approve on VPS" }));
  expect(onApprove).toHaveBeenCalledOnce();
});
