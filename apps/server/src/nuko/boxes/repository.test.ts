import { assert, it } from "@effect/vitest";

import { httpsRemote, originBranch } from "./repository.ts";

it("clones over HTTPS without the caller's credentials", () => {
  assert.equal(httpsRemote("git@github.com:acme/app.git"), "https://github.com/acme/app.git");
  assert.equal(
    httpsRemote("https://x-access-token:ghs_secret@github.com/acme/app.git?token=abc"),
    "https://github.com/acme/app.git",
  );
  assert.isNull(httpsRemote("file:///home/user/app"));
  assert.isNull(httpsRemote("https://github.com/acme/app;rm -rf ~"));
});

it("takes only a branch tracked on origin", () => {
  assert.equal(originBranch("origin/release/1.2+build"), "release/1.2+build");
  assert.isNull(originBranch("upstream/main"));
  assert.isNull(originBranch(null));
});
