import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { HomeCopyRow } from "./copyStore.ts";
import { homeStandbyStatus } from "./homeStatus.ts";
import { CopyAnswer } from "./peerCopy.ts";

const home = EnvironmentId.make("home");
const copied: HomeCopyRow = {
  bot: "bot-1",
  standby: "standby",
  enrollment_id: "enrollment-1",
  snapshot_json: "{}",
  revision: 2,
  acknowledged_revision: 2,
  last_copied_at: "2026-11-29T10:00:00.000Z",
  reason: null,
  reverse_session_id: "session",
};

describe("homeStandbyStatus", () => {
  it("is ready only once the standby's owner approved the Bot", () => {
    assert.deepEqual(
      [
        homeStandbyStatus(home, { ...copied, approval: "pending" }),
        homeStandbyStatus(home, { ...copied, approval: "declined" }),
        homeStandbyStatus(home, { ...copied, approval: "approved" }),
      ].map(({ status, approval, reason }) => [status, approval, reason]),
      [
        ["not-ready", "pending", null],
        ["not-ready", "declined", null],
        ["ready", "approved", null],
      ],
    );
  });

  it("names the enrollment the approval belongs to and when home heard it", () => {
    const status = homeStandbyStatus(home, {
      ...copied,
      approval: "approved",
      approval_checked_at: "2026-11-29T10:01:00.000Z",
    });
    assert.equal(status.enrollmentId, "enrollment-1");
    assert.equal(status.approvalCheckedAt, "2026-11-29T10:01:00.000Z");
    assert.isTrue(status.copyReady);
  });

  it("reports the copy as not ready while a new revision is still uploading", () => {
    const status = homeStandbyStatus(home, {
      ...copied,
      revision: 3,
      approval: "pending",
      approval_checked_at: "2026-11-29T10:01:00.000Z",
    });
    assert.equal(status.status, "not-ready");
    assert.equal(status.reason, null);
    assert.isFalse(status.copyReady);
  });

  it("keeps a current copy ready when an older standby does not report approval", () => {
    const status = homeStandbyStatus(home, { ...copied, approval: null });
    assert.equal(status.status, "ready");
    assert.isFalse("approval" in status);
  });

  it("is not ready while the copy itself fails, whatever the approval", () => {
    const status = homeStandbyStatus(home, {
      ...copied,
      approval: "approved",
      reason: "The other machine did not answer the standby request.",
    });
    assert.equal(status.status, "not-ready");
    assert.equal(status.approval, "approved");
  });

  it("reports no standby without a row", () => {
    assert.equal(homeStandbyStatus(home, undefined).status, "none");
  });
});

describe("CopyAnswer", () => {
  const decode = Schema.decodeUnknownSync(CopyAnswer);

  it("reads an older standby's empty answer as no approval", () => {
    assert.deepEqual(decode({}), {});
    assert.deepEqual(decode({ approval: "pending", later: true }), { approval: "pending" });
  });
});
