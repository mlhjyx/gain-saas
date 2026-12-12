import { BadRequestException } from '@nestjs/common';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const RESERVED_TLDS = new Set(['local', 'internal', 'localhost', 'arpa', 'lan', 'home', 'corp', 'intranet']);

export const ALLOWED_SMTP_PORTS = new Set([25, 465, 587, 2525]);
export const ALLOWED_IMAP_PORTS = new Set([143, 993]);

type MailAddress = { address: string; family: number };
const resolvers = {
  alidns: 'https://dns.alidns.com/resolve',
  cloudflare: 'https://cloudflare-dns.com/dns-query',
} as const;

export interface MailHostGuardOptions {
  readonly dohProvider?: 'off' | keyof typeof resolvers;
  readonly signal?: AbortSignal;
  readonly allowPrivate?: boolean;
  readonly lookup?: (hostname: string) => Promise<MailAddress[]>;
}

export class MailHostError extends BadRequestException {
  constructor(message: string, readonly reason: 'DNS' | 'BLOCKED') {
    super({ error: { code: 'VALIDATION_ERROR', message } });
  }
}

function rejectHost(message: string, reason: 'DNS' | 'BLOCKED' = 'BLOCKED'): never {
  throw new MailHostError(message, reason);
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    ![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved 224.0.0.0/4+
  return false;
}

/** 将任意合法 IPv6 字面量（含非压缩形式、%zone 与末尾点分 IPv4）完整展开为 8 个 16-bit hextet。 */
function parseIpv6Hextets(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]!.trim().toLowerCase();
  if (!withoutZone) return null;

  let working = withoutZone;
  // 处理末尾内嵌点分 IPv4（如 ::ffff:127.0.0.1、0:0:0:0:0:ffff:169.254.169.254、64:ff9b::127.0.0.1）
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    if (octets.length !== 4) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const groups = segment.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(doubleColonParts[0]!);
  const right = parseGroups(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateEmbeddedIpv4(hi: number, lo: number): boolean {
  return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const raw = ip.trim().toLowerCase();
  const withoutZone = raw.split('%')[0]!;
  const version = isIP(withoutZone);
  if (version === 4) {
    const parts = withoutZone.split('.').map(Number);
    if (parts.length !== 4) return true;
    return isPrivateIpv4Octets(parts[0]!, parts[1]!, parts[2]!, parts[3]!);
  }
  if (version === 6) {
    const h = parseIpv6Hextets(raw);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    // ::/128 (unspecified) & ::1/128 (loopback) & ::/96 (deprecated IPv4-compatible e.g. ::127.0.0.1)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6, 含非压缩 0:0:0:0:0:ffff:127.0.0.1 / 169.254.169.254)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isPrivateEmbeddedIpv4(h6, h7);
    }
    // ::ffff:0:0:0/96 (SIIT IPv4-translated, e.g. ::ffff:0:127.0.0.1)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return true;
    }
    // 64:ff9b::/96 (NAT64 well-known prefix) & 64:ff9b:1::/48 (NAT64 local-use)
    if (h0 === 0x0064 && h1 === 0xff9b) {
      if (h2 === 0x0001) return true;
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
        return isPrivateEmbeddedIpv4(h6, h7);
      }
    }
    // 100::/64 (discard-only RFC 6666)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // 2001:db8::/32 (documentation)
    if (h0 === 0x2001 && h1 === 0x0db8) return true;
    // 2002::/16 (6to4, 禁止含私网/或直接拦截已废弃隧道段)
    if (h0 === 0x2002) return true;
    // fc00::/7 (ULA)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
    if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((h0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export function assertSafeMailHost(
  rawHost: string,
  port: number,
  kind: 'smtp' | 'imap',
  options: MailHostGuardOptions = {},
): { host: string; port: number } {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253 || /[\s\r\n/\\:@]/.test(host)) {
    rejectHost(`${kind.toUpperCase()} 主机地址格式不合法`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    rejectHost(`${kind.toUpperCase()} 端口必须是 1..65535 的整数`);
  }
  if (options.allowPrivate && options.dohProvider && options.dohProvider !== 'off') {
    rejectHost('邮箱 DNS 复查不能允许内网连接');
  }
  if (!options.allowPrivate) {
    const allowedPorts = kind === 'smtp' ? ALLOWED_SMTP_PORTS : ALLOWED_IMAP_PORTS;
    if (!allowedPorts.has(port)) {
      rejectHost(
        `${kind.toUpperCase()} 端口仅允许标准邮件端口（${[...allowedPorts].join('/')}）`,
      );
    }
    if (isIP(host) !== 0) {
      if (isPrivateOrReservedIp(host)) {
        rejectHost(`${kind.toUpperCase()} 禁止指向内网或回环 IP`);
      }
      return { host, port };
    }
    // WHATWG 会把缩写、非十进制等数字主机规范化为 IP。不能把这些值送入域名复查。
    if (!HOSTNAME_RE.test(host) || domainToASCII(host) !== host) {
      rejectHost(`${kind.toUpperCase()} 必须是合法公网域名`);
    }
    const tld = host.split('.').pop() ?? '';
    if (RESERVED_TLDS.has(tld)) {
      rejectHost(`${kind.toUpperCase()} 禁止使用保留内网域名后缀 .${tld}`);
    }
  }
  return { host, port };
}

async function publicMailAnswers(
  host: string,
  provider: keyof typeof resolvers,
  parent?: AbortSignal,
): Promise<MailAddress[]> {
  const timeout = AbortSignal.timeout(3500);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const answers = await Promise.all(['A', 'AAAA'].map(async (type) => {
    const url = new URL(resolvers[provider]);
    url.searchParams.set('name', host);
    url.searchParams.set('type', type);
    const response = await fetch(url, {
      headers: { Accept: 'application/dns-json' }, redirect: 'error', signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('DNS response unavailable');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 65536) throw new Error('DNS response too large');
      chunks.push(Buffer.from(chunk));
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data.Status !== 0 || data.TC || (data.Answer !== undefined && !Array.isArray(data.Answer))) {
      throw new Error('DNS response incomplete');
    }
    const records: MailAddress[] = [];
    for (const row of data.Answer ?? []) {
      if (row.type === 5) continue; // 连接只用最终地址，别名不交回系统解析。
      if (row.type !== (type === 'A' ? 1 : 28)) throw new Error('Unexpected DNS record');
      records.push({ address: row.data, family: row.type === 1 ? 4 : 6 });
    }
    return records;
  }));
  return answers.flat();
}

export async function resolveAndAssertSafeMailHost(
  rawHost: string,
  port: number,
  kind: 'smtp' | 'imap',
  options: MailHostGuardOptions = {},
) {
  const safe = assertSafeMailHost(rawHost, port, kind, options);
  if (options.allowPrivate || isIP(safe.host)) {
    return { ...safe, addresses: [safe.host], resolvedAddress: safe.host };
  }

  let records: MailAddress[];
  try {
    records = options.lookup
      ? await options.lookup(safe.host)
      : await dnsLookup(safe.host, { all: true });
    options.signal?.throwIfAborted();
    // 命中代理候选网段只允许查一次独立 DNS，不给任何地址放行。
    const provider = options.dohProvider;
    if (provider && provider !== 'off' && records.length && records.every(({ address, family }) =>
      family === 4 && isIP(address) === 4 && /^198\.(18|19)\./.test(address),
    )) {
      records = await publicMailAnswers(safe.host, provider, options.signal);
    }
  } catch {
    options.signal?.throwIfAborted();
    rejectHost(`${kind.toUpperCase()} 主机 DNS 解析失败`, 'DNS');
  }
  options.signal?.throwIfAborted();
  if (!records.length) rejectHost(`${kind.toUpperCase()} 主机无可用 DNS 记录`, 'DNS');
  for (const { address, family } of records) {
    if ((family !== 4 && family !== 6) || typeof address !== 'string'
      || address.includes('%') || isIP(address) !== family || isPrivateOrReservedIp(address)) {
      rejectHost(`${kind.toUpperCase()} 主机解析到内网或保留地址，已拒绝连接`);
    }
  }
  const addresses = [...new Set(records.map(({ address }) => address))].slice(0, 3);
  return { ...safe, addresses, resolvedAddress: addresses[0]! };
}

// 只在连接建立前使用。认证、收发和证书错误都不能触发重试。
export function retryableMailConnectError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return !!code && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'CONNECT_TIMEOUT'].includes(code);
}

export function mailCheckFailure(error: unknown): string {
  if (error instanceof MailHostError) return error.reason;
  const e = error as { code?: string; authenticationFailed?: boolean; step?: string; message?: string } | null;
  if (e?.authenticationFailed || e?.step?.startsWith('AUTH')) return 'AUTH';
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e?.code ?? '')
    || /TLS|证书/.test(e?.message ?? '')) return 'TLS';
  if (/TIMEOUT|TIMEDOUT/.test(e?.code ?? '') || /超时|timed? ?out/i.test(e?.message ?? '')) return 'TIMEOUT';
  if (retryableMailConnectError(e)) return 'NETWORK';
  return 'FAILED';
}
