import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packBundle, sha256File, unpackBundle } from "./e2e-web-bundle.mjs";

function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "e2e-web-bundle-test-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );

  git("init", "-q");
  mkdirSync(join(root, "apps/web/dist/js"), { recursive: true });
  mkdirSync(join(root, "packages/shared/dist"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "gain-saas", version: "0.1.0" }));
  writeFileSync(
    join(root, "apps/web/package.json"),
    JSON.stringify({ name: "@vben/web-antd", version: "5.8.0" }),
  );
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

  writeFileSync(join(root, "packages/shared/dist/index.js"), "exports.ok = true;\n");
  writeFileSync(join(root, "packages/shared/dist/index.d.ts"), "export declare const ok: boolean;\n");
  writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html><script src=\"/js/app.js\"></script>\n");
  writeFileSync(join(root, "apps/web/dist/js/app.js"), "console.log('gainos');\n");

  git("add", "package.json", "apps/web/package.json", "pnpm-lock.yaml");
  git("commit", "-qm", "init");
  return { git, root };
}

test("e2e-web-bundle packs, verifies digests and build variables, and fails closed on tampering", () => {
  const { git, root } = makeFixtureRepo();
  const bundleDir = mkdtempSync(join(tmpdir(), "e2e-bundle-out-"));
  try {
    const baseEnv = { PATH: process.env.PATH };
    const manifest = packBundle(bundleDir, { env: baseEnv, root });
    assert.equal(manifest.fileCount, 4);

    // Clean dist and unpack into a clean workspace state.
    rmSync(join(root, "apps/web/dist"), { recursive: true, force: true });
    rmSync(join(root, "packages/shared/dist"), { recursive: true, force: true });
    const unpacked = unpackBundle(bundleDir, { env: baseEnv, root });
    assert.equal(unpacked.bundleSha256, manifest.bundleSha256);
    assert.equal(
      readFileSync(join(root, "apps/web/dist/js/app.js"), "utf8"),
      "console.log('gainos');\n",
    );

    // 1. Mismatched VITE_* variable fails closed.
    assert.throws(
      () => unpackBundle(bundleDir, { env: { ...baseEnv, VITE_GLOB_API_URL: "/custom" }, root }),
      /VITE_\* environment variables differ/,
    );

    // 2. Unexpected apps/web/.env.production file fails closed.
    writeFileSync(join(root, "apps/web/.env.production"), "VITE_BASE=/sub/\n");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /apps\/web \.env\* files differ/,
    );
    unlinkSync(join(root, "apps/web/.env.production"));

    // 3. Lockfile drift fails closed.
    const origLock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    writeFileSync(join(root, "pnpm-lock.yaml"), origLock + "# changed\n");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /build input mismatch on lockfileSha256/,
    );
    writeFileSync(join(root, "pnpm-lock.yaml"), origLock);

    // 4. Git HEAD drift fails closed.
    git("commit", "--allow-empty", "-qm", "second");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /build input mismatch on gitHeadSha/,
    );
    git("reset", "--hard", "HEAD~1");
    unpackBundle(bundleDir, { env: baseEnv, root });

    // 5. Corrupted archive byte fails SHA-256 verification (even if size stays identical).
    const archivePath = join(bundleDir, "bundle.tar.gz");
    const origArchive = readFileSync(archivePath);
    const flipped = Buffer.from(origArchive);
    flipped[flipped.length - 1] ^= 0xff;
    writeFileSync(archivePath, flipped);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /SHA-256 digest mismatch/,
    );
    writeFileSync(archivePath, origArchive);

    // 6. Tampered per-file hash in manifest (even when archive checksum is updated) fails after extraction.
    const manifestPath = join(bundleDir, "manifest.json");
    const origManifestText = readFileSync(manifestPath, "utf8");
    const badManifest = JSON.parse(origManifestText);
    badManifest.files[0].sha256 = "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(badManifest));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /extracted dist files do not match manifest/,
    );
    writeFileSync(manifestPath, origManifestText);

    // 7. Missing required file fails closed.
    unlinkSync(join(bundleDir, "bundle.sha256"));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /missing bundle artifact file/,
    );
    writeFileSync(join(bundleDir, "bundle.sha256"), `${manifest.bundleSha256}  bundle.tar.gz\n`);

    // 8. Symlink in dist is rejected on pack.
    unpackBundle(bundleDir, { env: baseEnv, root });
    symlinkSync("/etc/hosts", join(root, "apps/web/dist/evil-link"));
    assert.throws(() => packBundle(bundleDir, { env: baseEnv, root }), /symlink forbidden/);
    unlinkSync(join(root, "apps/web/dist/evil-link"));

    // 9. Path outside allowed prefixes inside archive is rejected before extraction.
    writeFileSync(join(root, "outside.txt"), "bad");
    execFileSync("tar", ["-czf", archivePath, "-C", root, "outside.txt"]);
    const evilSha = sha256File(archivePath);
    const evilManifest = JSON.parse(origManifestText);
    evilManifest.bundleSha256 = evilSha;
    evilManifest.bundleSize = readFileSync(archivePath).length;
    writeFileSync(manifestPath, JSON.stringify(evilManifest));
    writeFileSync(join(bundleDir, "bundle.sha256"), `${evilSha}  bundle.tar.gz\n`);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, root }),
      /outside allowed dist directories/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bundleDir, { recursive: true, force: true });
  }
});
