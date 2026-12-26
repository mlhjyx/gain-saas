import '../shared/load-env.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  ChannelDatabase, ChannelDatabaseError, channelDatabaseErrorCode,
} from '../channels/persistence/channel-database.js';
import {
  ChannelRepository, channelWorkspaceId,
  type ChannelPlatformProvider, type WorkspacePlatformFlags,
} from '../channels/persistence/channel.repository.js';

const flagPattern = /^--(facebook-multi-page|personal-whatsapp|facebook|x|tiktok|instagram|linkedin)=(on|off)$/u;

async function main() {
  const [rawWorkspaceId = '', ...modes] = process.argv.slice(2);
  const workspaceId = channelWorkspaceId(rawWorkspaceId);
  const flags: WorkspacePlatformFlags = {};
  for (const mode of modes) {
    const matched = flagPattern.exec(mode);
    if (!matched) throw new ChannelDatabaseError('CHANNEL_WORKSPACE_ARGUMENT_INVALID');
    const key = matched[1];
    if (key === 'facebook-multi-page') flags.facebookMultiPage = matched[2] === 'on';
    else if (key === 'personal-whatsapp') flags.personalWhatsApp = matched[2] === 'on';
    else flags[key as ChannelPlatformProvider] = matched[2] === 'on';
  }
  if (!workspaceId) throw new ChannelDatabaseError('CHANNEL_WORKSPACE_ARGUMENT_INVALID');
  const appUrl = process.env.APP_DATABASE_URL?.trim();
  const channelUrl = process.env.CHANNEL_DATABASE_URL?.trim();
  if (!appUrl || !channelUrl) {
    throw new ChannelDatabaseError('CHANNEL_WORKSPACE_CONNECTIONS_REQUIRED');
  }

  const prisma = new PrismaService({ datasourceUrl: appUrl, enforcePrincipal: true });
  const database = new ChannelDatabase({ CHANNEL_DATABASE_URL: channelUrl });
  try {
    const active = await prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
      return workspace?.status === 'ACTIVE';
    });
    if (!active) throw new ChannelDatabaseError('CHANNEL_WORKSPACE_NOT_ACTIVE');

    const repository = new ChannelRepository(database);
    await repository.configureWorkspace(workspaceId, flags);
    console.log(JSON.stringify({ workspace: workspaceId.slice(0, 8), initialized: true, platforms: flags }));
  } finally {
    await Promise.all([database.onModuleDestroy(), prisma.onModuleDestroy()]);
  }
}

void main().catch((error: unknown) => {
  console.error(channelDatabaseErrorCode(error));
  process.exitCode = 1;
});
