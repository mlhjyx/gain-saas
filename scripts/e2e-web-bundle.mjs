import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_PREFIXES = ["packages/shared/dist", "apps/web/dist"];
const REQUIRED_FILES = [
  "packages/shared/dist/index.js",
  "packages/shared/dist/index.d.ts",
  "apps/web/dist/index.html",
];
const WEB_ENV_CANDIDATES = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.production.local",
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

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function collectBuildInputs(root, env = process.env) {
  const gitEnv = cleanGitEnv(env);
  const gitHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  assert.match(gitHeadSha, /^[0-9a-f]{40}$/, "expected 40-hex git HEAD SHA");
  const gitShortSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: root,
    env: gitEnv,
    encoding: "utf8",
  }).trim();

  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const webPkg = JSON.parse(readFileSync(join(root, "apps/web/package.json"), "utf8"));
  const lockfilePath = join(root, "pnpm-lock.yaml");
  assert.ok(existsSync(lockfilePath), "missing pnpm-lock.yaml");

  const webEnvFiles = [];
  for (const name of WEB_ENV_CANDIDATES) {
    const candidate = join(root, "apps/web", name);
    if (existsSync(candidate)) {
      const stat = lstatSync(candidate);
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

  return {
    appVersion: String(rootPkg.version ?? "0.0.0"),
    arch: process.arch,
    buildMode: "production",
    gitHeadSha,
    gitShortSha,
    lockfileSha256: sha256File(lockfilePath),
    nodeMajor: process.versions.node.split(".")[0],
    nodeVersion: process.versions.node,
    platform: process.platform,
    viteEnvVars,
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

function validateTarArchive(archivePath) {
  const pathsRaw = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
  const paths = pathsRaw.split("\n").filter(Boolean);
  assert.ok(paths.length > 0, "bundle archive is empty");
  for (const rawEntry of paths) {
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
      ALLOWED_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
      ),
      `archive entry outside allowed dist directories: ${rawEntry}`,
    );
  }

  const verboseRaw = execFileSync("tar", ["-tvzf", archivePath], { encoding: "utf8" });
  const verboseLines = verboseRaw.split("\n").filter(Boolean);
  assert.equal(verboseLines.length, paths.length, "tar listing count mismatch");
  for (const line of verboseLines) {
    assert.ok(
      line[0] === "-" || line[0] === "d",
      `non-regular entry forbidden in bundle archive: ${line}`,
    );
  }
}

export function packBundle(bundleDir, { root = process.cwd(), env = process.env } = {}) {
  const absRoot = resolve(root);
  const absBundle = resolve(bundleDir);
  const buildInputs = collectBuildInputs(absRoot, env);
  const files = collectDistFiles(absRoot);

  rmSync(absBundle, { recursive: true, force: true });
  mkdirSync(absBundle, { recursive: true });

  const archivePath = join(absBundle, "bundle.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", absRoot, ...ALLOWED_PREFIXES]);
  validateTarArchive(archivePath);

  const bundleSha256 = sha256File(archivePath);
  const bundleSize = lstatSync(archivePath).size;
  assert.ok(bundleSize > 0, "empty bundle.tar.gz");

  const manifest = {
    buildInputs,
    bundleSha256,
    bundleSize,
    fileCount: files.length,
    files,
    schemaVersion: 1,
    totalUnpackedBytes: files.reduce((sum, item) => sum + item.size, 0),
  };

  writeFileSync(join(absBundle, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(absBundle, "bundle.sha256"), `${bundleSha256}  bundle.tar.gz\n`);
  return manifest;
}

function compareBuildInputs(expected, actual) {
  assert.ok(expected && typeof expected === "object", "missing manifest buildInputs");
  for (const field of [
    "gitHeadSha",
    "appVersion",
    "webPackageVersion",
    "lockfileSha256",
    "nodeMajor",
    "platform",
    "arch",
    "buildMode",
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

export function unpackBundle(bundleDir, { root = process.cwd(), env = process.env } = {}) {
  const absRoot = resolve(root);
  const absBundle = resolve(bundleDir);
  const manifestPath = join(absBundle, "manifest.json");
  const archivePath = join(absBundle, "bundle.tar.gz");
  const checksumPath = join(absBundle, "bundle.sha256");

  for (const requiredPath of [manifestPath, archivePath, checksumPath]) {
    assert.ok(existsSync(requiredPath), `missing bundle artifact file: ${requiredPath}`);
    const stat = lstatSync(requiredPath);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `invalid bundle file: ${requiredPath}`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest?.schemaVersion, 1, "unsupported bundle manifest schemaVersion");
  assert.match(String(manifest.bundleSha256 ?? ""), /^[0-9a-f]{64}$/, "invalid bundleSha256");
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, "empty manifest files");

  const checksumLine = readFileSync(checksumPath, "utf8").trim();
  assert.equal(
    checksumLine,
    `${manifest.bundleSha256}  bundle.tar.gz`,
    "bundle.sha256 does not match manifest.bundleSha256",
  );

  const actualArchiveSize = lstatSync(archivePath).size;
  assert.equal(actualArchiveSize, manifest.bundleSize, "bundle.tar.gz byte size mismatch");
  const actualArchiveSha = sha256File(archivePath);
  assert.equal(actualArchiveSha, manifest.bundleSha256, "bundle.tar.gz SHA-256 digest mismatch");

  const currentInputs = collectBuildInputs(absRoot, env);
  compareBuildInputs(manifest.buildInputs, currentInputs);

  validateTarArchive(archivePath);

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
  assert.ok(targetDir, "usage: node scripts/e2e-web-bundle.mjs <pack|unpack> <bundleDir>");
  if (mode === "pack") {
    const manifest = packBundle(targetDir);
    console.log(
      `Packed web e2e bundle: ${manifest.fileCount} files (${manifest.totalUnpackedBytes} B unpacked, ${manifest.bundleSize} B archive), sha256=${manifest.bundleSha256}, head=${manifest.buildInputs.gitHeadSha}`,
    );
  } else if (mode === "unpack") {
    const manifest = unpackBundle(targetDir);
    console.log(
      `Verified web e2e bundle: ${manifest.fileCount} files (${manifest.totalUnpackedBytes} B unpacked), sha256=${manifest.bundleSha256}, head=${manifest.buildInputs.gitHeadSha}`,
    );
  } else {
    assert.fail(`unknown mode: ${mode}`);
  }
}
