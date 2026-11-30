import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function verifySshSignature({
  namespace,
  authorizationPath,
  signaturePath,
  principal,
  publicKey,
}) {
  const directory = mkdtempSync(join(tmpdir(), "release-authorization-"));
  const allowedSigners = join(directory, "allowed_signers");
  try {
    writeFileSync(allowedSigners, `${principal} ${publicKey}\n`);
    execFileSync(
      "ssh-keygen",
      [
        "-Y",
        "verify",
        "-f",
        allowedSigners,
        "-I",
        principal,
        "-n",
        namespace,
        "-s",
        signaturePath,
      ],
      { input: readFileSync(authorizationPath), stdio: ["pipe", "pipe", "pipe"] },
    );
    return { ok: true };
  } catch (error) {
    const stderr = Buffer.isBuffer(error.stderr)
      ? error.stderr.toString("utf8").trim()
      : String(error.stderr ?? error.message ?? "").trim();
    return { ok: false, detail: stderr || "ssh-keygen verification failed" };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
