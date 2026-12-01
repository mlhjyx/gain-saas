import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import {
  packBundle,
  sha256File,
  unpackBundle,
  verifyBundleShardPlan,
} from "./e2e-web-bundle.mjs";

function makeSampleShardPlan(gitHeadSha, weights = "27:26:25:22") {
  return {
    fullActiveKeys: [
      "[desktop] a.spec.ts › c1",
      "[desktop] b.spec.ts › c2",
      "[desktop] c.spec.ts › c3",
      "[desktop] d.spec.ts › c4",
    ],
    fullKeys: [
      "[desktop] a.spec.ts › c1",
      "[desktop] b.spec.ts › c2",
      "[desktop] c.spec.ts › c3",
      "[desktop] d.spec.ts › c4",
      "[real-stack] smoke.spec.ts › s1",
    ],
    gitHeadSha,
    schemaVersion: 1,
    shardCount: 4,
    shards: {
      "1/4": {
        activeKeys: ["[desktop] a.spec.ts › c1"],
        allKeys: ["[desktop] a.spec.ts › c1"],
      },
      "2/4": {
        activeKeys: ["[desktop] b.spec.ts › c2"],
        allKeys: ["[desktop] b.spec.ts › c2"],
      },
      "3/4": {
        activeKeys: ["[desktop] c.spec.ts › c3"],
        allKeys: ["[desktop] c.spec.ts › c3"],
      },
      "4/4": {
        activeKeys: ["[desktop] d.spec.ts › c4"],
        allKeys: ["[desktop] d.spec.ts › c4", "[real-stack] smoke.spec.ts › s1"],
      },
    },
    weights,
  };
}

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
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    );

  git("init", "-q");
  mkdirSync(join(root, "apps/web/dist/js"), { recursive: true });
  mkdirSync(join(root, "packages/shared/dist"), { recursive: true });

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "gain-saas", version: "0.1.0" }),
  );
  writeFileSync(
    join(root, "apps/web/package.json"),
    JSON.stringify({
      name: "@vben/web-antd",
      scripts: { build: "pnpm vite build --mode production" },
      version: "5.8.0",
    }),
  );
  writeFileSync(
    join(root, "packages/shared/package.json"),
    JSON.stringify({
      name: "@gain-saas/shared",
      scripts: { build: "tsc -p tsconfig.json" },
      version: "0.1.0",
    }),
  );
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

  writeFileSync(join(root, "packages/shared/dist/index.js"), "exports.ok = true;\n");
  writeFileSync(join(root, "packages/shared/dist/index.d.ts"), "export declare const ok: boolean;\n");
  writeFileSync(
    join(root, "apps/web/dist/index.html"),
    '<!doctype html><script src="/js/app.js"></script>\n',
  );
  writeFileSync(join(root, "apps/web/dist/js/app.js"), "console.log('gainos');\n");

  git("add", "package.json", "apps/web/package.json", "packages/shared/package.json", "pnpm-lock.yaml");
  git("commit", "-qm", "init");
  const headSha = git("rev-parse", "HEAD").trim();
  return { git, headSha, root };
}

function resignArchive(bundleDir, origManifestText) {
  const archivePath = join(bundleDir, "bundle.tar.gz");
  const manifestPath = join(bundleDir, "manifest.json");
  const sha = sha256File(archivePath);
  const updated = JSON.parse(origManifestText);
  updated.bundleSha256 = sha;
  updated.bundleSize = readFileSync(archivePath).length;
  writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + "\n");
  writeFileSync(join(bundleDir, "bundle.sha256"), `${sha}  bundle.tar.gz\n`);
}

test("e2e-web-bundle packs, verifies full build inputs, boundaries, archive structure, and shard plan", () => {
  const { git, headSha, root } = makeFixtureRepo();
  const bundleDir = mkdtempSync(join(tmpdir(), "e2e-bundle-out-"));
  const externalDir = mkdtempSync(join(tmpdir(), "e2e-external-target-"));
  try {
    const baseEnv = {
      NODE_ENV: "production",
      PATH: process.env.PATH,
      PWTEST_SHARD_WEIGHTS: "27:26:25:22",
    };
    const shardPlan = makeSampleShardPlan(headSha, "27:26:25:22");
    const manifest = packBundle(bundleDir, {
      env: baseEnv,
      nodeVersion: "22.23.5",
      root,
      shardPlan,
    });
    assert.equal(manifest.fileCount, 4);

    // Clean dist and unpack into a clean workspace state.
    rmSync(join(root, "apps/web/dist"), { recursive: true, force: true });
    rmSync(join(root, "packages/shared/dist"), { recursive: true, force: true });
    const unpacked = unpackBundle(bundleDir, {
      env: baseEnv,
      nodeVersion: "22.23.5",
      root,
    });
    assert.equal(unpacked.bundleSha256, manifest.bundleSha256);
    assert.equal(
      readFileSync(join(root, "apps/web/dist/js/app.js"), "utf8"),
      "console.log('gainos');\n",
    );

    const verifiedPlan = verifyBundleShardPlan(bundleDir, {
      expectedGitHeadSha: headSha,
      expectedWeights: "27:26:25:22",
    });
    assert.equal(verifiedPlan.summary.total, 5);
    assert.equal(verifiedPlan.summary.totalActive, 4);

    // 1. Mismatched VITE_* variable fails closed.
    assert.throws(
      () =>
        unpackBundle(bundleDir, {
          env: { ...baseEnv, VITE_GLOB_API_URL: "/custom" },
          nodeVersion: "22.23.5",
          root,
        }),
      /VITE_\* environment variables differ/,
    );

    // 2. Unexpected apps/web/.env.production file fails closed.
    writeFileSync(join(root, "apps/web/.env.production"), "VITE_BASE=/sub/\n");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /apps\/web \.env\* files differ/,
    );
    unlinkSync(join(root, "apps/web/.env.production"));

    // 3. M2 negative cases: Node patch version drift, NODE_ENV drift, and short SHA tampering.
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.0.0", root }),
      /build input mismatch on nodeVersion/,
    );
    assert.throws(
      () =>
        unpackBundle(bundleDir, {
          env: { ...baseEnv, NODE_ENV: "development" },
          nodeVersion: "22.23.5",
          root,
        }),
      /build input mismatch on nodeEnv/,
    );
    assert.throws(
      () =>
        unpackBundle(bundleDir, {
          env: { PATH: process.env.PATH, PWTEST_SHARD_WEIGHTS: "27:26:25:22" },
          nodeVersion: "22.23.5",
          root,
        }),
      /build input mismatch on nodeEnv/,
    );

    const manifestPath = join(bundleDir, "manifest.json");
    const origManifestText = readFileSync(manifestPath, "utf8");

    // Short SHA placed in gitHeadSha fails closed.
    const shortInHeadManifest = JSON.parse(origManifestText);
    shortInHeadManifest.buildInputs.gitHeadSha = headSha.slice(0, 7);
    writeFileSync(manifestPath, JSON.stringify(shortInHeadManifest));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /gitHeadSha/,
    );

    // Tampered gitShortSha ("aaaaaaa") fails closed.
    const badShortManifest = JSON.parse(origManifestText);
    badShortManifest.buildInputs.gitShortSha = "aaaaaaa";
    writeFileSync(manifestPath, JSON.stringify(badShortManifest));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /gitShortSha/,
    );
    writeFileSync(manifestPath, origManifestText);

    // Mismatched PWTEST_SHARD_WEIGHTS on consumer fails closed.
    assert.throws(
      () =>
        unpackBundle(bundleDir, {
          env: { ...baseEnv, PWTEST_SHARD_WEIGHTS: "25:25:25:25" },
          nodeVersion: "22.23.5",
          root,
        }),
      /shard weights mismatch|build input mismatch on shardWeights/,
    );

    // 4. Lockfile drift fails closed.
    const origLock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    writeFileSync(join(root, "pnpm-lock.yaml"), origLock + "# changed\n");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /build input mismatch on lockfileSha256/,
    );
    writeFileSync(join(root, "pnpm-lock.yaml"), origLock);

    // 5. Git HEAD drift fails closed.
    git("commit", "--allow-empty", "-qm", "second");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /build input mismatch on gitHeadSha/,
    );
    git("reset", "--hard", "HEAD~1");
    unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root });

    // 6. Corrupted archive byte fails SHA-256 verification.
    const archivePath = join(bundleDir, "bundle.tar.gz");
    const origArchive = readFileSync(archivePath);
    const flipped = Buffer.from(origArchive);
    flipped[flipped.length - 1] ^= 0xff;
    writeFileSync(archivePath, flipped);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /SHA-256 digest mismatch/,
    );
    writeFileSync(archivePath, origArchive);

    // 7. Tampered per-file hash in manifest fails after extraction.
    const badManifest = JSON.parse(origManifestText);
    badManifest.files[0].sha256 = "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(badManifest));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /extracted dist files do not match manifest/,
    );
    writeFileSync(manifestPath, origManifestText);

    // 8. Missing required file fails closed.
    unlinkSync(join(bundleDir, "bundle.sha256"));
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /unexpected or missing files in bundle artifact directory/,
    );
    writeFileSync(join(bundleDir, "bundle.sha256"), `${manifest.bundleSha256}  bundle.tar.gz\n`);

    // 9. N1 negative cases: extra outer file in artifact directory & duplicate / undeclared tar members.
    writeFileSync(join(bundleDir, "extra.txt"), "stray outer file\n");
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /unexpected or missing files in bundle artifact directory/,
    );
    unlinkSync(join(bundleDir, "extra.txt"));

    // Duplicate tar member (--hard-dereference with repeated file argument) is rejected.
    execFileSync("tar", [
      "-czf",
      archivePath,
      "--hard-dereference",
      "-C",
      root,
      "packages/shared/dist",
      "apps/web/dist",
      "apps/web/dist/index.html",
    ]);
    resignArchive(bundleDir, origManifestText);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /duplicate member in bundle archive/,
    );

    // Undeclared empty directory inside allowed dist is also rejected.
    mkdirSync(join(root, "apps/web/dist/empty-extra"));
    execFileSync("tar", ["-czf", archivePath, "-C", root, "packages/shared/dist", "apps/web/dist"]);
    rmSync(join(root, "apps/web/dist/empty-extra"), { recursive: true, force: true });
    resignArchive(bundleDir, origManifestText);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /undeclared or empty directory in bundle archive/,
    );

    // Restore valid archive & manifest.
    writeFileSync(archivePath, origArchive);
    writeFileSync(manifestPath, origManifestText);
    writeFileSync(join(bundleDir, "bundle.sha256"), `${manifest.bundleSha256}  bundle.tar.gz\n`);
    unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root });

    // 10. M4 negative case: apps/web replaced with symlink pointing outside checkout.
    // External marker file MUST remain intact and unpackBundle MUST fail before any deletion!
    mkdirSync(join(externalDir, "dist"), { recursive: true });
    writeFileSync(
      join(externalDir, "package.json"),
      JSON.stringify({
        name: "@vben/web-antd",
        scripts: { build: "pnpm vite build --mode production" },
        version: "5.8.0",
      }),
    );
    const markerPath = join(externalDir, "dist/external-marker.txt");
    writeFileSync(markerPath, "DO_NOT_DELETE\n");

    const savedWebDir = join(tmpdir(), `saved-web-${Date.now()}`);
    rmSync(savedWebDir, { recursive: true, force: true });
    execFileSync("mv", [join(root, "apps/web"), savedWebDir]);
    symlinkSync(externalDir, join(root, "apps/web"));
    try {
      assert.throws(
        () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
        /symlink forbidden on target path boundary: apps\/web/,
      );
      assert.ok(existsSync(markerPath), "external marker file must remain intact");
      assert.equal(readFileSync(markerPath, "utf8"), "DO_NOT_DELETE\n");
    } finally {
      unlinkSync(join(root, "apps/web"));
      execFileSync("mv", [savedWebDir, join(root, "apps/web")]);
    }

    // 11. Symlink inside dist is rejected on pack and unpack.
    symlinkSync("/etc/hosts", join(root, "apps/web/dist/evil-link"));
    assert.throws(
      () =>
        packBundle(bundleDir, {
          env: baseEnv,
          nodeVersion: "22.23.5",
          root,
          shardPlan,
        }),
      /symlink forbidden/,
    );
    unlinkSync(join(root, "apps/web/dist/evil-link"));

    // 12. Path outside allowed prefixes inside archive is rejected before extraction.
    writeFileSync(join(root, "outside.txt"), "bad");
    execFileSync("tar", ["-czf", archivePath, "-C", root, "outside.txt"]);
    resignArchive(bundleDir, origManifestText);
    assert.throws(
      () => unpackBundle(bundleDir, { env: baseEnv, nodeVersion: "22.23.5", root }),
      /outside allowed dist directories/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bundleDir, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});
