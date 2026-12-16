import '../shared/load-env.js';
/**
 * P4-12：发信域 DNS 只读检查 + 记录模板（零成本、无写操作）。
 *
 * 用法（cwd=apps/server）：
 *   pnpm exec tsx src/scripts/outreach-domain-dns-check.ts --dkim-selector s1 try-gainos.com gainos-outreach.com
 *   pnpm exec tsx src/scripts/outreach-domain-dns-check.ts --template --dkim-selector s1 try-gainos.com
 *   OUTREACH_DNS_CHECK_DOMAINS=a.com,b.com OUTREACH_DKIM_SELECTOR=s1 pnpm exec tsx src/scripts/outreach-domain-dns-check.ts
 *
 * DKIM selector 取 `--dkim-selector <s>` / `--dkim-selector=<s>`，缺省回退 `OUTREACH_DKIM_SELECTOR`；
 * 未提供 selector 时无法检查 DKIM，ready 恒为 false。
 *
 * 输出：检查模式打印 JSON 报告（每域 SPF/DKIM/DMARC/MX 与 ready），任一域未就绪退出码 2；
 *       参数不合法退出码 1；--template 模式打印可直接粘贴到 DNS 服务商的记录模板（退出码 0）。
 */
import { resolveMx, resolveTxt } from 'node:dns/promises';
import {
  dnsRecordTemplate,
  inspectSenderDomain,
} from '../outreach/outreach-domain-dns.js';

/** 与 outreach-t1 / outreach-mailbox 服务端校验同一格式。 */
const DKIM_SELECTOR_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const USAGE =
  '用法: tsx src/scripts/outreach-domain-dns-check.ts [--template] [--dkim-selector <selector>] <domain...>';

interface ParsedArgs {
  templateMode: boolean;
  domains: string[];
  dkimSelector: string | undefined;
  error?: string;
}

function parseArgs(args: readonly string[], env: NodeJS.ProcessEnv): ParsedArgs {
  let templateMode = false;
  let selectorArg: string | undefined;
  let error: string | undefined;
  const cliDomains: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value === '--template') {
      templateMode = true;
    } else if (value === '--dkim-selector') {
      const next = args[index + 1];
      if (next === undefined || next.startsWith('--')) {
        error = '--dkim-selector 缺少取值';
      } else {
        selectorArg = next;
        index += 1;
      }
    } else if (value.startsWith('--dkim-selector=')) {
      selectorArg = value.slice('--dkim-selector='.length);
    } else if (value.startsWith('--')) {
      error = `未知参数 ${value}`;
    } else {
      cliDomains.push(value);
    }
  }
  const rawSelector = (selectorArg ?? env.OUTREACH_DKIM_SELECTOR ?? '').trim();
  if (!error && rawSelector && !DKIM_SELECTOR_RE.test(rawSelector)) {
    error = 'DKIM selector 格式不合法';
  }
  const envDomains = (env.OUTREACH_DNS_CHECK_DOMAINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    templateMode,
    domains: [...new Set([...cliDomains, ...envDomains])],
    dkimSelector: rawSelector || undefined,
    error,
  };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2), process.env);
  if (parsed.error || parsed.domains.length === 0) {
    if (parsed.error) console.error(parsed.error);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const options = { dkimSelector: parsed.dkimSelector };
  if (parsed.templateMode) {
    console.log(parsed.domains.map((domain) => dnsRecordTemplate(domain, options)).join('\n\n'));
    return;
  }
  if (!parsed.dkimSelector) {
    console.error('未提供 DKIM selector（--dkim-selector 或 OUTREACH_DKIM_SELECTOR），DKIM 项将判为未就绪');
  }
  const resolver = { resolveTxt, resolveMx };
  const reports = [];
  for (const domain of parsed.domains) {
    reports.push(await inspectSenderDomain(domain, resolver, options));
  }
  console.log(JSON.stringify({ reports }, null, 2));
  process.exitCode = reports.every((report) => report.ready) ? 0 : 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
