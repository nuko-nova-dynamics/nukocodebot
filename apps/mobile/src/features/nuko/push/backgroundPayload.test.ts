import { describe, expect, it } from "vite-plus/test";

import { directPushBackgroundEnvironmentId } from "./backgroundPayload";

const silentPush = {
  aps: { "content-available": 1 },
  notification: null,
  data: {
    body: { nukoPush: 1, environmentId: "paired-server" },
    dataString: '{"nukoPush":1,"environmentId":"paired-server"}',
  },
};

describe("direct push background payload", () => {
  it("accepts a silent direct push in Expo's iOS task format only", () => {
    expect(directPushBackgroundEnvironmentId(silentPush)).toBe("paired-server");
    expect(
      directPushBackgroundEnvironmentId({ ...silentPush, notification: "Approval needed" }),
    ).toBeNull();
    expect(
      directPushBackgroundEnvironmentId({
        ...silentPush,
        data: { body: { environmentId: "paired-server" } },
      }),
    ).toBeNull();
    expect(
      directPushBackgroundEnvironmentId({
        ...silentPush,
        data: { body: { nukoPush: 1, environmentId: "" } },
      }),
    ).toBeNull();
    expect(directPushBackgroundEnvironmentId({ ...silentPush, aps: {} })).toBeNull();
  });
});
