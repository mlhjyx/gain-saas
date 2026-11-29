import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function classify(event, base, head, cwd = process.cwd()) {
  if (
    !["pull_request", "push"].includes(event) ||
    ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))
  )
    throw Error("invalid CI range");
  const entries = execFileSync("git", ["diff", "--raw", "--no-renames", "-z", base, head, "--"], {
    cwd,
  })
    .toString()
    .split("\0");
  entries.pop();
  if (!entries.length) return [false, true];
  let docsOnly = true;
  for (let i = 0; i < entries.length; i += 2) {
    const [before, after] = entries[i].slice(1).split(" ");
    const path = entries[i + 1];
    if (![before, after].every((mode) => ["000000", "100644"].includes(mode))) return [false, true];
    if (
      /^(README\.md|docs\/(?:README\.md|documentation-rules\.md|(?:changelog\.d|engineering|archive|superpowers\/plans)\/.+\.md))$/s.test(
        path,
      )
    )
      continue;
    docsOnly = false;
    // Server tests and offline scripts cannot alter the web application. Other
    // server source can change a browser-facing API, so it takes the full route.
    if (!/^apps\/server\/src\/(?:.+\.(?:spec|test)\.ts|scripts\/[^/]+\.ts)$/.test(path))
      return [false, true];
  }
  return [docsOnly, false];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { EVENT_NAME, BASE_SHA, HEAD_SHA, GITHUB_OUTPUT } = process.env;
  const [docs, web] = classify(EVENT_NAME, BASE_SHA, HEAD_SHA);
  appendFileSync(GITHUB_OUTPUT, "docs_only=" + docs + "\nweb_e2e_needed=" + web + "\n");
}
