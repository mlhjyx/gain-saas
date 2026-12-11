import '../shared/load-env.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { loadChannelConfig } from '../channels/channel-config.js';
import { ChatwootClient } from '../channels/chat/chatwoot-client.js';
import { ChatProvisioningRepository } from '../channels/chat/chat-provisioning.repository.js';
import { ChatProvisioningService } from '../channels/chat/chat-provisioning.service.js';
import { ChannelDatabase, ChannelDatabaseError, channelDatabaseErrorCode } from '../channels/persistence/channel-database.js';
import { channelWorkspaceId } from '../channels/persistence/channel.repository.js';

async function main() {
  const [rawWorkspaceId = '', mode = 'provision'] = process.argv.slice(2);
  const workspaceId = channelWorkspaceId(rawWorkspaceId);
  if (!workspaceId) throw new ChannelDatabaseError('CHANNEL_WORKSPACE_ARGUMENT_INVALID');
  const config = loadChannelConfig(process.env);
  if (!config.CHANNEL_DATABASE_URL) throw new ChannelDatabaseError('CHANNEL_DATABASE_NOT_CONFIGURED');
  const database = new ChannelDatabase(config);
  const crypto = new PiiCryptoService({
    PII_KEYRING_JSON: process.env.PII_KEYRING_JSON,
    PII_ENCRYPTION_KEY: process.env.PII_ENCRYPTION_KEY,
  } as never);
  const client = config.chatwoot.baseUrl && config.chatwoot.platformToken
    ? new ChatwootClient({
      baseUrl: config.chatwoot.baseUrl,
      platformToken: config.chatwoot.platformToken,
      requestTimeoutMs: config.chatwoot.requestTimeoutMs,
    })
    : null;
  const repository = new ChatProvisioningRepository(database);
  const service = new ChatProvisioningService(repository, crypto, client, config);
  try {
    const result = mode === 'status'
      ? await service.status(workspaceId)
      : await service.provision(workspaceId, 'channel_workspace_cli');
    console.log(JSON.stringify(result));
  } finally {
    await database.onModuleDestroy();
  }
}

void main().catch((error: unknown) => {
  console.error(channelDatabaseErrorCode(error));
  process.exitCode = 1;
});
