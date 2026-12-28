import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export class SmtpProtocolError extends Error {
  constructor(
    readonly step: string,
    readonly response: string[],
  ) {
    super(`SMTP ${step} 被拒绝：${response.join(' | ')}`);
    this.name = 'SmtpProtocolError';
  }
}

/** 构造 RFC 7628 / Google / M365 标准 XOAUTH2 SASL 令牌。 */
export function buildXoauth2Token(user: string, accessToken: string): string {
  return Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64');
}

/**
 * 极简 SMTP 客户端：EHLO → STARTTLS（默认强制）→ AUTH（PLAIN / LOGIN / XOAUTH2）→ MAIL/RCPT/DATA。
 */
export class SmtpSession {
  private buffer = '';
  private readonly waiters: Array<{
    resolve: (lines: string[]) => void;
    reject: (error: Error) => void;
  }> = [];
  private failure: Error | null = null;

  private readonly onData = (chunk: Buffer | string) => {
    this.buffer += chunk.toString();
    this.drain();
  };
  private readonly onError = (error: Error) => this.fail(error);
  private readonly onClose = () => this.fail(new Error('SMTP 连接已关闭'));

  constructor(
    private socket: Socket,
    timeoutMs: number,
  ) {
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => this.fail(new Error('SMTP 响应超时')));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  static connect(
    connectHost: string,
    tlsServername: string,
    port: number,
    secure: boolean,
    rejectUnauthorized: boolean,
    timeoutMs: number,
    connectTimeoutMs = timeoutMs,
  ): Promise<SmtpSession> {
    return new Promise((resolve, reject) => {
      const socket = secure
        ? tlsConnect({ host: connectHost, port, servername: tlsServername, rejectUnauthorized })
        : netConnect({ host: connectHost, port });
      socket.setTimeout(connectTimeoutMs);
      const readyEvent = secure ? 'secureConnect' : 'connect';
      socket.once(readyEvent, () => {
        socket.off('timeout', onTimeout);
        socket.off('error', reject);
        socket.setTimeout(0);
        resolve(new SmtpSession(socket, timeoutMs));
      });
      socket.once('error', reject);
      function onTimeout() {
        socket.destroy();
        reject(Object.assign(new Error('SMTP 连接超时'), { code: 'ETIMEDOUT' }));
      }
      socket.once('timeout', onTimeout);
    });
  }

  async upgrade(
    tlsServername: string,
    rejectUnauthorized: boolean,
    timeoutMs: number,
  ): Promise<SmtpSession> {
    const raw = this.socket;
    this.detach();
    raw.removeAllListeners('timeout');
    return new Promise((resolve, reject) => {
      const secureSocket = tlsConnect(
        { socket: raw, servername: tlsServername, rejectUnauthorized },
        () => {
          secureSocket.setTimeout(0);
          resolve(new SmtpSession(secureSocket, timeoutMs));
        },
      );
      secureSocket.setTimeout(timeoutMs);
      secureSocket.once('error', reject);
      secureSocket.once('timeout', () => {
        secureSocket.destroy();
        reject(new Error('SMTP TLS 握手超时'));
      });
    });
  }

  send(command: string): void {
    this.socket.write(`${command}\r\n`);
  }

  sendRaw(payload: string): void {
    this.socket.write(payload);
  }

  async expect(codes: readonly number[], step: string): Promise<string[]> {
    const lines = await this.nextResponse();
    const finalLine = lines[lines.length - 1] ?? '';
    const code = Number(finalLine.slice(0, 3));
    if (!codes.includes(code)) {
      throw new SmtpProtocolError(step, lines);
    }
    return lines;
  }

  close(): void {
    this.detach();
    this.socket.destroy();
  }

  private detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }

  private nextResponse(): Promise<string[]> {
    if (this.failure) return Promise.reject(this.failure);
    const ready = this.extractResponse();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const ready = this.extractResponse();
      if (!ready) return;
      this.waiters.shift()!.resolve(ready);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(error);
    }
  }

  /** 取出一条完整 SMTP 响应：最后一行形如 `250 ...`，续行是 `250-...`。 */
  private extractResponse(): string[] | null {
    const lines: string[] = [];
    let offset = 0;
    while (true) {
      const newline = this.buffer.indexOf('\r\n', offset);
      if (newline === -1) return null;
      const line = this.buffer.slice(offset, newline);
      offset = newline + 2;
      if (!/^\d{3}[ -]/.test(line)) {
        continue;
      }
      lines.push(line);
      if (line[3] === ' ') {
        this.buffer = this.buffer.slice(offset);
        return lines;
      }
    }
  }
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function assertSafeEnvelopeAddress(address: string, label: string): string {
  const clean = address.trim();
  if (!clean || /[<>\r\n\s]/.test(clean) || !clean.includes('@')) {
    throw new Error(`SMTP ${label} 地址不合法（禁止包含 <> 或空白）`);
  }
  return clean;
}

function resolveEhloFqdn(fromAddress: string): string {
  const domain = (fromAddress.split('@')[1] ?? '').trim().toLowerCase();
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
    return domain;
  }
  return 'mail.localdomain';
}

function formatMimeHeader(name: 'From' | 'Subject', value: string, suffix = ''): string {
  const clean = sanitizeHeader(value);
  let linePrefix = `${name}: `;
  if (/^[\x20-\x7e]*$/.test(clean)) return `${linePrefix}${clean}${suffix}`;

  const wordPrefix = '=?UTF-8?B?';
  const wordSuffix = '?=';
  const maxLineLength = 76;
  const maxWordLength = 75;
  const wrapperLength = wordPrefix.length + wordSuffix.length;
  const encodeWord = (chunk: string) => `${wordPrefix}${Buffer.from(chunk, 'utf8').toString('base64')}${wordSuffix}`;
  const lines: string[] = [];
  // Base64 每 3 字节占 4 字符。首行须计入字段名，每个编码词须包含完整 UTF-8 字符。
  let byteLimit = 3 * Math.floor((maxLineLength - linePrefix.length - wrapperLength) / 4);
  let chunk = '';
  let chunkBytes = 0;
  for (const character of clean) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (chunkBytes + characterBytes > byteLimit) {
      lines.push(linePrefix + encodeWord(chunk));
      linePrefix = ' ';
      byteLimit = 3 * Math.floor((maxWordLength - wrapperLength) / 4);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += characterBytes;
  }
  const lastLine = linePrefix + encodeWord(chunk);
  lines.push(lastLine);
  const suffixBreak = suffix && lastLine.length + suffix.length > maxLineLength ? '\r\n' : '';
  return lines.join('\r\n') + suffixBreak + suffix;
}

export function buildMimeMessage(input: {
  fromAddress: string;
  fromName: string;
  to: string;
  subject: string;
  body: string;
  /** 完整 Message-ID（含 @domain，不带尖括号）：必须与台账 outreach_send.messageId 一致，回信归因依赖它。 */
  messageId: string;
  date: Date;
  headers?: Record<string, string>;
}): string {
  const fromAddress = `<${sanitizeHeader(input.fromAddress)}>`;
  const from = input.fromName
    ? formatMimeHeader('From', input.fromName, ` ${fromAddress}`)
    : `From: ${fromAddress}`;
  const encodedBody = Buffer.from(input.body, 'utf8')
    .toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
  const extraHeaders = Object.entries(input.headers ?? {}).map(
    ([name, value]) => `${sanitizeHeader(name)}: ${sanitizeHeader(value)}`,
  );
  return [
    from,
    `To: <${sanitizeHeader(input.to)}>`,
    formatMimeHeader('Subject', input.subject),
    `Date: ${input.date.toUTCString()}`,
    `Message-ID: <${input.messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    ...extraHeaders,
    '',
    encodedBody,
  ].join('\r\n');
}

export interface SmtpSessionOptions {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly starttls?: boolean;
  readonly authMode: 'password' | 'oauth_google' | 'oauth_m365';
  readonly user?: string;
  readonly password?: string;
  readonly accessToken?: string;
}

/** The caller validates and resolves hosts according to its own delivery policy. */
export async function openSmtpSession(
  creds: SmtpSessionOptions,
  hosts: readonly string[],
  fromAddress: string,
  timeoutMs: number,
  rejectUnauthorized: boolean,
  retryableConnectError: (error: unknown) => boolean,
): Promise<SmtpSession> {
  const starttls = creds.starttls ?? true;
  const ehloHostname = resolveEhloFqdn(fromAddress);
  const deadline = Date.now() + timeoutMs;
  let session: SmtpSession;
  for (let i = 0; ; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('SMTP 连接超时');
    try {
      session = await SmtpSession.connect(
        hosts[i]!, creds.host, creds.port, creds.secure, rejectUnauthorized, timeoutMs,
        Math.ceil(remaining / (hosts.length - i)),
      );
      break;
    } catch (error) {
      if (i + 1 >= hosts.length || !retryableConnectError(error)) throw error;
    }
  }
  try {
    await session.expect([220], 'greeting');
    session.send(`EHLO ${ehloHostname}`);
    let extensions = (await session.expect([250], 'EHLO')).join('\n');

    if (!creds.secure && starttls) {
      if (!/STARTTLS/i.test(extensions)) {
        throw new Error('SMTP 服务器未提供 STARTTLS，拒绝明文发送');
      }
      session.send('STARTTLS');
      await session.expect([220], 'STARTTLS');
      session = await session.upgrade(creds.host, rejectUnauthorized, timeoutMs);
      session.send(`EHLO ${ehloHostname}`);
      extensions = (await session.expect([250], 'EHLO')).join('\n');
    }

    if (creds.authMode === 'oauth_google' || creds.authMode === 'oauth_m365') {
      if (!creds.user || !creds.accessToken) {
        throw new Error('OAuth2 发信缺少用户名或访问令牌');
      }
      if (!/AUTH[^\n]*XOAUTH2/i.test(extensions)) {
        throw new Error('SMTP 服务器未声明支持 AUTH XOAUTH2');
      }
      const xoauth2 = buildXoauth2Token(creds.user, creds.accessToken);
      session.send(`AUTH XOAUTH2 ${xoauth2}`);
      await session.expect([235], 'AUTH XOAUTH2');
    } else if (creds.user && creds.password) {
      if (/AUTH[^\n]*PLAIN/i.test(extensions)) {
        const token = Buffer.from(`\0${creds.user}\0${creds.password}`, 'utf8').toString('base64');
        session.send(`AUTH PLAIN ${token}`);
        await session.expect([235], 'AUTH');
      } else if (/AUTH/i.test(extensions)) {
        session.send('AUTH LOGIN');
        await session.expect([334], 'AUTH LOGIN');
        session.send(Buffer.from(creds.user, 'utf8').toString('base64'));
        await session.expect([334], 'AUTH user');
        session.send(Buffer.from(creds.password, 'utf8').toString('base64'));
        await session.expect([235], 'AUTH password');
      } else {
        throw new Error('SMTP 服务器不支持 AUTH，拒绝发送未认证邮件');
      }
    }

    return session;
  } catch (err) {
    session.close();
    throw err;
  }
}

export async function beginSmtpMessage(session: SmtpSession, from: string, to: string): Promise<void> {
  session.send(`MAIL FROM:<${from}>`);
  await session.expect([250], 'MAIL FROM');
  session.send(`RCPT TO:<${to}>`);
  await session.expect([250, 251], 'RCPT TO');
  session.send('DATA');
  await session.expect([354], 'DATA');
}

export async function submitSmtpMessage(session: SmtpSession, mime: string): Promise<void> {
  session.sendRaw(`${mime}\r\n.\r\n`);
  await session.expect([250], 'DATA body');
}

export async function quitSmtpSession(session: SmtpSession): Promise<void> {
  try {
    session.send('QUIT');
    await session.expect([221], 'QUIT');
  } catch {
    // Receiving a QUIT reply is independent of the result of the prior command.
  }
}
