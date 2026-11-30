import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  generateShardPlan,
  VALID_SHARD_WEIGHTS,
  verifyShardPlan,
} from "./verify-playwright-count.mjs";

const ALLOWED_PREFIXES = ["packages/shared/dist", "apps/web/dist"];
const REQUIRED_FILES = [
  "packages/shared/dist/index.js",
  "packages/shared/dist/index.d.ts",
  "apps/web/dist/index.html",
];
const EXPECTED_BUNDLE_FILES = [
  "bundle.sha256",
  "bundle.tar.gz",
  "manifest.json",
  "shard-plan.json",
];

function cleanGitEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("GIT_") && v !== undefined) out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_NO_REPLACE_OBJECTS = "1";
  return out;
}

function tryLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function assertSafeTargetBoundaries(root) {
  const absRoot = resolve(root);
  const rootStat = tryLstat(absRoot);
  assert.ok(rootStat, `missing workspace root: ${absRoot}`);
  assert.ok(!rootStat.isSymbolicLink(), `workspace root must not be a symlink: ${absRoot}`);
  assert.ok(rootStat.isDirectory(), `workspace root must be a directory: ${absRoot}`);
  const realRoot = realpathSync(absRoot);

  for (const prefix of ALLOWED_PREFIXES) {
    const segments = prefix.split("/");
    for (let i = 0; i < segments.length; i++) {
      const rel = segments.slice(0, i + 1).join("/");
      const current = join(absRoot, ...segments.slice(0, i + 1));
      const stat = tryLstat(current);
      const isFinalDist = i === segments.length - 1;
      if (isFinalDist && stat === null) continue;
      assert.ok(stat, `missing required parent directory inside checkout: ${rel}`);
      assert.ok(!stat.isSymbolicLink(), `symlink forbidden on target path boundary: ${rel}`);
      assert.ok(stat.isDirectory(), `expected directory on target path boundary: ${rel}`);
      const realCurrent = realpathSync(current);
      const expectedReal = join(realRoot, ...segments.slice(0, i + 1));
      assert.equal(
        realCurrent,
        expectedReal,
        `target path boundary escapes checkout root: ${rel} -> ${realCurrent}`,
      );
    }
  }
}

function assertRegularNonSymlinkFile(filePath, label) {
  const stat = tryLstat(filePath);
  assert.ok(stat, `missing ${label}: ${filePath}`);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), `invalid ${label}: ${filePath}`);
  return stat;
}

export function collectBuildInputs(
  root,
  {
    arch = process.arch,
    env = process.env,
    nodeVersion = process.versions.node,
    platform = process.platform,
    requireShardWeights = true,
  } = {},
) {
  const absRoot = resolve(root);
  assertSafeTargetBoundaries(absRoot);

  const gitEnv = cleanGitEnv(env);
  const gitHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: absRoot,
    encoding: "utf8",
    env: gitEnv,
  }).trim();
  assert.match(gitHeadSha, /^[0-9a-f]{40}$/, "expected 40-hex git HEAD SHA");
  const gitShortSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: absRoot,
    encoding: "utf8",
    env: gitEnv,
  }).trim();
  assert.match(gitShortSha, /^[0-9a-f]{7,40}$/, "expected valid git short SHA");
  assert.ok(
    gitHeadSha.startsWith(gitShortSha),
    `gitShortSha (${gitShortSha}) is not a prefix of gitHeadSha (${gitHeadSha})`,
  );

  const rootPkgPath = join(absRoot, "package.json");
  const webPkgPath = join(absRoot, "apps/web/package.json");
  const sharedPkgPath = join(absRoot, "packages/shared/package.json");
  const lockfilePath = join(absRoot, "pnpm-lock.yaml");
  assertRegularNonSymlinkFile(rootPkgPath, "root package.json");
  assertRegularNonSymlinkFile(webPkgPath, "apps/web/package.json");
  assertRegularNonSymlinkFile(sharedPkgPath, "packages/shared/package.json");
  assertRegularNonSymlinkFile(lockfilePath, "pnpm-lock.yaml");

  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
  const webPkg = JSON.parse(readFileSync(webPkgPath, "utf8"));
  const sharedPkg = JSON.parse(readFileSync(sharedPkgPath, "utf8"));

  const webBuildScript = String(webPkg.scripts?.build ?? "");
  assert.ok(webBuildScript.length > 0, "missing apps/web scripts.build");
  const sharedBuildScript = String(sharedPkg.scripts?.build ?? "");
  assert.ok(sharedBuildScript.length > 0, "missing packages/shared scripts.build");

  const modeMatch = /--mode\s+([\d_a-z]+)/.exec(webBuildScript);
  const buildMode = modeMatch ? modeMatch[1] : "production";

  const webEnvCandidates = Array.from(
    new Set([".env", ".env.local", `.env.${buildMode}`, `.env.${buildMode}.local`]),
  );
  const webEnvFiles = [];
  for (const name of webEnvCandidates) {
    const candidate = join(absRoot, "apps/web", name);
    const stat = tryLstat(candidate);
    if (stat !== null) {
      assert.ok(stat.isFile() && !stat.isSymbolicLink(), `invalid env file: apps/web/${name}`);
      webEnvFiles.push({ name, sha256: sha256File(candidate) });
    }
  }

  const viteEnvVars = {};
  for (const key of Object.keys(env).sort()) {
    if (key.startsWith("VITE_") && env[key] !== undefined) {
      viteEnvVars[key] = String(env[key]);
    }
  }

  const normalizedNodeVersion = String(nodeVersion ?? "");
  assert.match(
    normalizedNodeVersion,
    /^\d+\.\d+\.\d+$/,
    `invalid Node.js version string: ${normalizedNodeVersion}`,
  );

  const shardWeights = env.PWTEST_SHARD_WEIGHTS === undefined ? "" : String(env.PWTEST_SHARD_WEIGHTS);
  if (requireShardWeights) {
    assert.match(
      shardWeights,
      VALID_SHARD_WEIGHTS,
      `missing or invalid PWTEST_SHARD_WEIGHTS: ${shardWeights}`,
    );
  }

  return {
    appVersion: String(rootPkg.version ?? "0.0.0"),
    arch: String(arch),
    buildMode,
    gitHeadSha,
    gitShortSha,
    lockfileSha256: sha256File(lockfilePath),
    nodeEnv: env.NODE_ENV === undefined ? null : String(env.NODE_ENV),
    nodeMajor: normalizedNodeVersion.split(".")[0],
    nodeVersion: normalizedNodeVersion,
    platform: String(platform),
    shardWeights,
    sharedBuildScript,
    sharedPackageVersion: String(sharedPkg.version ?? ""),
    viteEnvVars,
    webBuildScript,
    webEnvFiles,
    webPackageVersion: String(webPkg.version ?? ""),
  };
}

function walkPrefix(root, prefix) {
  const baseDir = join(root, prefix);
  assert.ok(existsSync(baseDir), `missing required build directory: ${prefix}`);
  const baseStat = lstatSync(baseDir);
  assert.ok(baseStat.isDirectory() && !baseStat.isSymbolicLink(), `invalid directory: ${prefix}`);

  const records = [];
  function visit(absDir, relDir) {
    const entries = readdirSync(absDir).sort();
    for (const entry of entries) {
      assert.ok(entry !== "." && entry !== ".." && !entry.includes("/") && !entry.includes("\\"));
      const absPath = join(absDir, entry);
      const relPath = posix.join(relDir, entry);
      const stat = lstatSync(absPath);
      assert.ok(!stat.isSymbolicLink(), `symlink forbidden in build output: ${relPath}`);
      if (stat.isDirectory()) {
        visit(absPath, relPath);
      } else if (stat.isFile()) {
        records.push({
          path: relPath,
          sha256: sha256File(absPath),
          size: stat.size,
        });
      } else {
        assert.fail(`unsupported filesystem entry in build output: ${relPath}`);
      }
    }
  }
  visit(baseDir, prefix);
  return records;
}

export function collectDistFiles(root) {
  assertSafeTargetBoundaries(root);
  const files = ALLOWED_PREFIXES.flatMap((prefix) => walkPrefix(root, prefix)).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const byPath = new Map(files.map((item) => [item.path, item]));
  for (const required of REQUIRED_FILES) {
    const found = byPath.get(required);
    assert.ok(found && found.size > 0, `missing or empty required build artifact: ${required}`);
  }
  return files;
}

function computeExpectedTarDirectories(expectedFiles) {
  const dirs = new Set(ALLOWED_PREFIXES);
  for (const item of expectedFiles) {
    const matchingPrefix = ALLOWED_PREFIXES.find((prefix) => item.path.startsWith(`${prefix}/`));
    assert.ok(matchingPrefix, `manifest file outside allowed prefixes: ${item.path}`);
    const rest = item.path.slice(matchingPrefix.length + 1).split("/");
    rest.pop();
    let cur = matchingPrefix;
    for (const seg of rest) {
      cur = `${cur}/${seg}`;
      dirs.add(cur);
    }
  }
  return dirs;
}

function validateTarArchive(archivePath, expectedFiles) {
  const pathsRaw = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
  const paths = pathsRaw.split("\n").filter(Boolean);
  assert.ok(paths.length > 0, "bundle archive is empty");

  const verboseRaw = execFileSync("tar", ["-tvzf", archivePath], { encoding: "utf8" });
  const verboseLines = verboseRaw.split("\n").filter(Boolean);
  assert.equal(verboseLines.length, paths.length, "tar listing count mismatch");

  const expectedDirs = computeExpectedTarDirectories(expectedFiles);
  const seenNormalized = new Set();
  const regularFiles = [];

  for (let i = 0; i < paths.length; i++) {
    const rawEntry = paths[i];
    const verboseLine = verboseLines[i];
    assert.ok(
      !rawEntry.startsWith("/") && !rawEntry.includes("\\") && !rawEntry.startsWith("-"),
      `unsafe archive entry: ${rawEntry}`,
    );
    const trimmed = rawEntry.replace(/\/+$/, "");
    const segments = trimmed.split("/");
    assert.ok(
      segments.every((seg) => seg.length > 0 && seg !== "." && seg !== ".."),
      `unsafe archive path segments: ${rawEntry}`,
    );
    const normalized = segments.join("/");
    assert.ok(
      !seenNormalized.has(normalized),
      `duplicate member in bundle archive: ${rawEntry}`,
    );
    seenNormalized.add(normalized);

    assert.ok(
      ALLOWED_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
      ),
      `archive entry outside allowed dist directories: ${rawEntry}`,
    );

    const typeChar = verboseLine[0];
    if (typeChar === "d") {
      assert.ok(
        expectedDirs.has(normalized),
        `undeclared or empty directory in bundle archive: ${rawEntry}`,
      );
    } else if (typeChar === "-") {
      assert.ok(!rawEntry.endsWith("/"), `invalid regular file entry in archive: ${rawEntry}`);
      regularFiles.push(normalized);
    } else {
      assert.fail(`non-regular entry forbidden in bundle archive: ${verboseLine}`);
    }
  }

  assert.deepEqual(
    [...regularFiles].sort(),
    expectedFiles.map((f) => f.path).sort(),
    "archive regular file entries do not match manifest.files",
  );
}

function assertExactBundleDirectory(absBundle) {
  const dirStat = tryLstat(absBundle);
  assert.ok(dirStat, `missing bundle directory: ${absBundle}`);
  assert.ok(
    dirStat.isDirectory() && !dirStat.isSymbolicLink(),
    `invalid bundle directory: ${absBundle}`,
  );
  const outerEntries = readdirSync(absBundle).sort();
  assert.deepEqual(
    outerEntries,
    EXPECTED_BUNDLE_FILES,
    `unexpected or missing files in bundle artifact directory: got [${outerEntries.join(", ")}], expected [${EXPECTED_BUNDLE_FILES.join(", ")}]`,
  );
  for (const name of EXPECTED_BUNDLE_FILES) {
    assertRegularNonSymlinkFile(join(absBundle, name), `bundle artifact ${name}`);
  }
}

export function packBundle(
  bundleDir,
  {
    arch = process.arch,
    env = process.env,
    nodeVersion = process.versions.node,
    platform = process.platform,
    root = process.cwd(),
    shardPlan = null,
  } = {},
) {
  const absRoot = resolve(root);
  const absBundle = resolve(bundleDir);
  assertSafeTargetBoundaries(absRoot);

  const buildInputs = collectBuildInputs(absRoot, {
    arch,
    env,
    nodeVersion,
    platform,
    requireShardWeights: true,
  });
  const files = collectDistFiles(absRoot);

  const resolvedPlan = shardPlan ?? generateShardPlan({ env, root: absRoot });
  verifyShardPlan(resolvedPlan, {
    expectedGitHeadSha: buildInputs.gitHeadSha,
    expectedWeights: buildInputs.shardWeights,
  });

  rmSync(absBundle, { recursive: true, force: true });
  mkdirSync(absBundle, { recursive: true });

  const archivePath = join(absBundle, "bundle.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", absRoot, ...ALLOWED_PREFIXES]);
  validateTarArchive(archivePath, files);

  const bundleSha256 = sha256File(archivePath);
  const bundleSize = lstatSync(archivePath).size;
  assert.ok(bundleSize > 0, "empty bundle.tar.gz");

  const shardPlanPath = join(absBundle, "shard-plan.json");
  writeFileSync(shardPlanPath, JSON.stringify(resolvedPlan, null, 2) + "\n");
  const shardPlanSha256 = sha256File(shardPlanPath);
  const shardPlanSize = lstatSync(shardPlanPath).size;
  assert.ok(shardPlanSize > 0, "empty shard-plan.json");

  const manifest = {
    buildInputs,
    bundleSha256,
    bundleSize,
    fileCount: files.length,
    files,
    schemaVersion: 1,
    shardPlanSha256,
    shardPlanSize,
    totalUnpackedBytes: files.reduce((sum, item) => sum + item.size, 0),
  };

  writeFileSync(join(absBundle, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(absBundle, "bundle.sha256"), `${bundleSha256}  bundle.tar.gz\n`);
  assertExactBundleDirectory(absBundle);
  return manifest;
}

function compareBuildInputs(expected, actual) {
  assert.ok(expected && typeof expected === "object", "missing manifest buildInputs");
  assert.match(
    String(expected.gitHeadSha ?? ""),
    /^[0-9a-f]{40}$/,
    `invalid manifest gitHeadSha (expected 40-hex): ${expected.gitHeadSha}`,
  );
  assert.match(
    String(expected.gitShortSha ?? ""),
    /^[0-9a-f]{7,40}$/,
    `invalid manifest gitShortSha: ${expected.gitShortSha}`,
  );
  assert.ok(
    expected.gitHeadSha.startsWith(expected.gitShortSha),
    `manifest gitShortSha (${expected.gitShortSha}) is not a prefix of gitHeadSha (${expected.gitHeadSha})`,
  );
  assert.match(
    String(expected.lockfileSha256 ?? ""),
    /^[0-9a-f]{64}$/,
    "invalid manifest lockfileSha256",
  );
  assert.match(
    String(expected.nodeVersion ?? ""),
    /^\d+\.\d+\.\d+$/,
    `invalid manifest nodeVersion: ${expected.nodeVersion}`,
  );
  assert.match(
    String(expected.shardWeights ?? ""),
    VALID_SHARD_WEIGHTS,
    `invalid manifest shardWeights: ${expected.shardWeights}`,
  );

  for (const field of [
    "gitHeadSha",
    "gitShortSha",
    "appVersion",
    "webPackageVersion",
    "sharedPackageVersion",
    "webBuildScript",
    "sharedBuildScript",
    "buildMode",
    "lockfileSha256",
    "nodeMajor",
    "nodeVersion",
    "nodeEnv",
    "platform",
    "arch",
    "shardWeights",
  ]) {
    assert.equal(
      actual[field],
      expected[field],
      `build input mismatch on ${field}: expected ${expected[field]}, got ${actual[field]}`,
    );
  }
  assert.deepEqual(
    actual.webEnvFiles,
    expected.webEnvFiles,
    "apps/web .env* files differ between build producer and e2e shard",
  );
  assert.deepEqual(
    actual.viteEnvVars,
    expected.viteEnvVars,
    "VITE_* environment variables differ between build producer and e2e shard",
  );
}

export function verifyBundleShardPlan(
  bundleDir,
  { expectedGitHeadSha = null, expectedWeights = null } = {},
) {
  const absBundle = resolve(bundleDir);
  assertExactBundleDirectory(absBundle);

  const manifestPath = join(absBundle, "manifest.json");
  const archivePath = join(absBundle, "bundle.tar.gz");
  const checksumPath = join(absBundle, "bundle.sha256");
  const shardPlanPath = join(absBundle, "shard-plan.json");

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest?.schemaVersion, 1, "unsupported bundle manifest schemaVersion");
  assert.match(String(manifest.bundleSha256 ?? ""), /^[0-9a-f]{64}$/, "invalid bundleSha256");
  assert.match(String(manifest.shardPlanSha256 ?? ""), /^[0-9a-f]{64}$/, "invalid shardPlanSha256");
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, "empty manifest files");
  assert.equal(manifest.files.length, manifest.fileCount, "manifest fileCount mismatch");

  const checksumLine = readFileSync(checksumPath, "utf8").trim();
  assert.equal(
    checksumLine,
    `${manifest.bundleSha256}  bundle.tar.gz`,
    "bundle.sha256 does not match manifest.bundleSha256",
  );

  assert.equal(lstatSync(archivePath).size, manifest.bundleSize, "bundle.tar.gz byte size mismatch");
  assert.equal(
    sha256File(archivePath),
    manifest.bundleSha256,
    "bundle.tar.gz SHA-256 digest mismatch",
  );

  assert.equal(
    lstatSync(shardPlanPath).size,
    manifest.shardPlanSize,
    "shard-plan.json byte size mismatch",
  );
  assert.equal(
    sha256File(shardPlanPath),
    manifest.shardPlanSha256,
    "shard-plan.json SHA-256 digest mismatch",
  );

  if (expectedGitHeadSha !== null) {
    assert.match(
      String(expectedGitHeadSha),
      /^[0-9a-f]{40}$/,
      `invalid expectedGitHeadSha: ${expectedGitHeadSha}`,
    );
    assert.equal(
      manifest.buildInputs?.gitHeadSha,
      expectedGitHeadSha,
      `manifest gitHeadSha mismatch: expected ${expectedGitHeadSha}, got ${manifest.buildInputs?.gitHeadSha}`,
    );
  }

  const shardPlan = JSON.parse(readFileSync(shardPlanPath, "utf8"));
  const summary = verifyShardPlan(shardPlan, {
    expectedGitHeadSha: expectedGitHeadSha ?? manifest.buildInputs?.gitHeadSha,
    expectedWeights: expectedWeights ?? manifest.buildInputs?.shardWeights,
  });

  return { manifest, shardPlan, summary };
}

export function unpackBundle(
  bundleDir,
  {
    arch = process.arch,
    env = process.env,
    nodeVersion = process.versions.node,
    platform = process.platform,
    root = process.cwd(),
  } = {},
) {
  const absRoot = resolve(root);
  const absBundle = resolve(bundleDir);

  assertSafeTargetBoundaries(absRoot);
  const { manifest } = verifyBundleShardPlan(absBundle);

  const currentInputs = collectBuildInputs(absRoot, {
    arch,
    env,
    nodeVersion,
    platform,
    requireShardWeights: true,
  });
  compareBuildInputs(manifest.buildInputs, currentInputs);

  const archivePath = join(absBundle, "bundle.tar.gz");
  validateTarArchive(archivePath, manifest.files);

  assertSafeTargetBoundaries(absRoot);
  for (const prefix of ALLOWED_PREFIXES) {
    rmSync(join(absRoot, prefix), { recursive: true, force: true });
  }
  execFileSync("tar", ["-xzf", archivePath, "--no-same-owner", "-C", absRoot]);

  const extractedFiles = collectDistFiles(absRoot);
  assert.deepEqual(
    extractedFiles,
    manifest.files,
    "extracted dist files do not match manifest per-file SHA-256 or byte sizes",
  );
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, targetDir] = process.argv.slice(2);
  assert.ok(
    targetDir,
    "usage: node scripts/e2e-web-bundle.mjs <pack|unpack|verify-plan> <bundleDir>",
  );
  if (mode === "pack") {
    const manifest = packBundle(targetDir);
    console.log(
      `Packed web e2e bundle: ${manifest.fileCount} files (${manifest.totalUnpackedBytes} B unpacked, ${manifest.bundleSize} B archive), sha256=${manifest.bundleSha256}, planSha256=${manifest.shardPlanSha256}, head=${manifest.buildInputs.gitHeadSha}`,
    );
  } else if (mode === "unpack") {
    const manifest = unpackBundle(targetDir);
    console.log(
      `Verified web e2e bundle: ${manifest.fileCount} files (${manifest.totalUnpackedBytes} B unpacked), sha256=${manifest.bundleSha256}, planSha256=${manifest.shardPlanSha256}, head=${manifest.buildInputs.gitHeadSha}`,
    );
  } else if (mode === "verify-plan") {
    const expectedGitHeadSha = process.env.EXPECTED_GIT_HEAD_SHA || null;
    const expectedWeights = process.env.EXPECTED_SHARD_WEIGHTS || null;
    const { manifest, shardPlan, summary } = verifyBundleShardPlan(targetDir, {
      expectedGitHeadSha,
      expectedWeights,
    });
    console.log(
      `Verified common e2e shard plan: total=${summary.total} (${summary.totalActive} active), shards=${summary.shardCounts.join("/")}, activeShards=${summary.shardActiveCounts.join("/")}, weights=${shardPlan.weights}, planSha256=${manifest.shardPlanSha256}, head=${shardPlan.gitHeadSha}`,
    );
  } else {
    assert.fail(`unknown mode: ${mode}`);
  }
}
