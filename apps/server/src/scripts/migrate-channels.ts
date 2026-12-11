import '../shared/load-env.js';
import { ChannelDatabaseError, channelDatabaseErrorCode } from '../channels/persistence/channel-database.js';
import { migrateChannelDatabase } from '../channels/persistence/channel-migrations.js';

async function main() {
  const migrationUrl = process.env.CHANNEL_MIGRATION_DATABASE_URL?.trim();
  const runtimeUrl = process.env.CHANNEL_DATABASE_URL?.trim();
  if (!migrationUrl || !runtimeUrl) {
    throw new ChannelDatabaseError('CHANNEL_DATABASE_CONNECTIONS_REQUIRED');
  }
  const applied = await migrateChannelDatabase(migrationUrl, runtimeUrl);
  console.log(JSON.stringify({ applied }));
}

void main().catch((error: unknown) => {
  console.error(channelDatabaseErrorCode(error));
  process.exitCode = 1;
});
