import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

function key(): Buffer {
  const value = Buffer.from(process.env.SESSION_ENCRYPTION_KEY_BASE64 ?? '', 'base64');
  if (value.length !== 32) throw new Error('SESSION_ENCRYPTION_KEY_BASE64 must be exactly 32 bytes encoded as base64.');
  return value;
}

/**
 * The bridge keeps both linked-device credentials and the short-lived delivery
 * outbox encrypted with the same bridge-local key. Neither value is exposed to
 * the SaaS browser or the integration database.
 */
export function encryptBridgeValue(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const content = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64url');
}

export function decryptBridgeValue(value: string) {
  const packed = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key(), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
}

export async function useEncryptedAuthState(directory: string): Promise<any> {
  const file = (name: string) => join(directory, `${name}.enc`);
  const read = async (name: string) => {
    try { return JSON.parse(decryptBridgeValue(await readFile(file(name), 'utf8')), BufferJSON.reviver); } catch { return null; }
  };
  const write = async (name: string, value: unknown) => {
    await mkdir(dirname(file(name)), { recursive: true, mode: 0o700 });
    await writeFile(file(name), encryptBridgeValue(JSON.stringify(value, BufferJSON.replacer)), { mode: 0o600 });
  };
  const creds = (await read('creds')) ?? initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          const data: Record<string, unknown> = {};
          for (const id of ids) {
            let value = await read(`${type}-${id}`);
            if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            data[id] = value;
          }
          return data;
        },
        set: async (data: Record<string, Record<string, unknown>>) => {
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries)) await write(`${type}-${id}`, value);
          }
        },
      },
    },
    saveCreds: () => write('creds', creds),
  };
}
