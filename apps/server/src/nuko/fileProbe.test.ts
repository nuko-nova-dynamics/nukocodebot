// @effect-diagnostics nodeBuiltinImport:off - Creates isolated temporary symlink fixtures in tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { checkSafeFilePath, ensureFileProbeRuntime, probeSafeFile } from "./fileProbe.ts";

it.effect(
  "refuses secrets accessed through a symlinked protected root and hashes regular files",
  () =>
    Effect.gen(function* () {
      const base = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-fileprobe-")),
      );
      try {
        const realHome = NodePath.join(base, "real-home");
        const linkHome = NodePath.join(base, "link-home");
        const realSecrets = NodePath.join(base, "real-secrets");
        const linkSecrets = NodePath.join(base, "link-secrets");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(realHome, ".aws"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(realHome, ".aws", "credentials"), "secret");
          await NodeFSP.symlink(realHome, linkHome);
          await NodeFSP.mkdir(realSecrets, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(realSecrets, "api.key"), "secret");
          await NodeFSP.symlink(realSecrets, linkSecrets);
          await NodeFSP.writeFile(NodePath.join(base, "status.txt"), "ok-v1");
        });

        // Accessing via canonical path when home was passed as a symlink must still be refused.
        const awsErr = yield* Effect.flip(
          checkSafeFilePath(NodePath.join(realHome, ".aws", "credentials"), {
            home: linkHome,
            extraRefusedFolders: [linkSecrets],
          }),
        );
        assert.isTrue(awsErr.refused);

        // Accessing canonical secrets folder when secretsDir was passed as a symlink must be refused.
        const secErr = yield* Effect.flip(
          checkSafeFilePath(NodePath.join(realSecrets, "api.key"), {
            home: linkHome,
            extraRefusedFolders: [linkSecrets],
          }),
        );
        assert.isTrue(secErr.refused);

        // Ordinary file hashes cleanly and reports existence + sha256.
        const ok = yield* probeSafeFile(NodePath.join(base, "status.txt"), {
          home: linkHome,
          extraRefusedFolders: [linkSecrets],
        });
        assert.isTrue(ok.exists);
        assert.strictEqual(ok.size, 5);
        assert.isString(ok.sha256);

        // Missing file reports exists: false cleanly.
        const missing = yield* probeSafeFile(NodePath.join(base, "does-not-exist.txt"), {
          home: linkHome,
          extraRefusedFolders: [linkSecrets],
        });
        assert.isFalse(missing.exists);
        assert.isNull(missing.sha256);

        // Symlink to a protected secret file is refused by probeSafeFile.
        const evilLink = NodePath.join(base, "innocent.txt");
        yield* Effect.promise(() =>
          NodeFSP.symlink(NodePath.join(realHome, ".aws", "credentials"), evilLink),
        );
        const evilErr = yield* Effect.flip(
          probeSafeFile(evilLink, {
            home: linkHome,
            extraRefusedFolders: [linkSecrets],
          }),
        );
        assert.include(evilErr.message, "Refused path");

        // Deleting a symlink's regular target reports exists: false instead of ELOOP.
        const tempTarget = NodePath.join(base, "ephemeral.txt");
        const tempLink = NodePath.join(base, "ephemeral-link.txt");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(tempTarget, "hello");
          await NodeFSP.symlink(tempTarget, tempLink);
        });
        const beforeDelete = yield* probeSafeFile(tempLink, {
          home: linkHome,
          extraRefusedFolders: [linkSecrets],
        });
        assert.isTrue(beforeDelete.exists);
        yield* Effect.promise(() => NodeFSP.unlink(tempTarget));
        const afterDelete = yield* probeSafeFile(tempLink, {
          home: linkHome,
          extraRefusedFolders: [linkSecrets],
        });
        assert.isFalse(afterDelete.exists);

        // A dangling symlink pointing inside a refused folder is still refused.
        const danglingEvil = NodePath.join(base, "future-secret.txt");
        yield* Effect.promise(() =>
          NodeFSP.symlink(NodePath.join(realHome, ".aws", "future-creds"), danglingEvil),
        );
        const danglingErr = yield* Effect.flip(
          probeSafeFile(danglingEvil, {
            home: linkHome,
            extraRefusedFolders: [linkSecrets],
          }),
        );
        assert.include(danglingErr.message, "Refused path");

        // Runtime prerequisite succeeds on darwin/linux and fails with an explicit error on unsupported platforms.
        yield* ensureFileProbeRuntime();
        const unsupported = yield* Effect.flip(
          ensureFileProbeRuntime().pipe(Effect.provideService(HostProcess.Platform, "win32")),
        );
        assert.include(unsupported.message, "unsupported");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(base, { recursive: true, force: true }));
      }
    }),
);
