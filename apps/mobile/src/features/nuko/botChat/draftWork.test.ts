import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  changeDraftWork,
  clearDraftWork,
  getDraftWork,
  nextDraftFileKey,
  settleDraftFile,
} from "./draftWork";

const uploading = (key: string) => ({ key, status: "uploading" as const, name: key, sizeBytes: 1 });

afterEach(() => clearDraftWork("draft"));

describe("what the owner did to a draft", () => {
  it("finishes only the upload it belongs to, also after the card left the screen", () => {
    const first = nextDraftFileKey();
    const second = nextDraftFileKey();
    changeDraftWork("draft", () => ({ files: [uploading(first), uploading(second)] }));
    const failed = { key: first, status: "failed" as const, name: first, sizeBytes: 1 };
    expect(settleDraftFile("draft", first, [failed])).toBe(true);
    expect(getDraftWork("draft").files).toEqual([failed, uploading(second)]);
  });

  it("drops a file that was removed, or whose draft was sent, before it finished", () => {
    const key = nextDraftFileKey();
    changeDraftWork("draft", () => ({ files: [] }));
    expect(settleDraftFile("draft", key, [uploading(key)])).toBe(false);
    clearDraftWork("draft");
    expect(settleDraftFile("draft", key, [uploading(key)])).toBe(false);
    expect(getDraftWork("draft").files).toBeNull();
  });

  it("keeps half-typed recipients with their own draft", () => {
    changeDraftWork("draft", () => ({ recipients: { to: "dana@", cc: "", bcc: "" } }));
    expect(getDraftWork("draft").recipients.to).toBe("dana@");
    expect(getDraftWork("another").recipients.to).toBe("");
  });
});
