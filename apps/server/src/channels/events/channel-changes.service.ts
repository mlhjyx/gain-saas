import { Injectable } from '@nestjs/common';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { ChannelEventPublisher } from './channel-event-publisher.service.js';

@Injectable()
export class ChannelChanges {
  constructor(private readonly publisher: ChannelEventPublisher, private readonly database: ChannelDatabase) {}

  batch(workspaceId: string, batch: { batchId: string; status: string; resourceVersion: number }): void {
    this.publisher.publish(workspaceId, {
      resourceType: 'publish_batch', resourceId: batch.batchId, version: batch.resourceVersion, status: batch.status,
    });
  }

  chatConversation(workspaceId: string, conversation: { id: string; status: string; resourceVersion: number }): void {
    this.publisher.publish(workspaceId, {
      resourceType: 'chat_conversation', resourceId: conversation.id,
      version: conversation.resourceVersion, status: conversation.status,
    });
  }

  chatMessage(workspaceId: string, message: { id: string; status: string; resourceVersion: number }): void {
    this.publisher.publish(workspaceId, {
      resourceType: 'chat_message', resourceId: message.id,
      version: message.resourceVersion, status: message.status,
    });
  }

  account(workspaceId: string, account: { id: string; connectionStatus: string; resourceVersion: number }): void {
    this.publisher.publish(workspaceId, {
      resourceType: 'channel_account', resourceId: account.id, version: account.resourceVersion, status: account.connectionStatus,
    });
  }

  task(workspaceId: string, taskId: string): void {
    if (!this.publisher.ready) return;
    void this.database.query<{
      status: string; task_version: string; batch_id: string; batch_status: string; batch_version: string;
    }>(`
      SELECT task.status, task.resource_version AS task_version, batch.id AS batch_id,
             batch.status AS batch_status, batch.resource_version AS batch_version
        FROM channels.publish_tasks AS task
        JOIN channels.publish_batches AS batch ON batch.workspace_id = task.workspace_id AND batch.id = task.batch_id
       WHERE task.workspace_id = $1 AND task.id = $2
    `, [workspaceId, taskId]).then(({ rows: [row] }) => {
      if (!row) return;
      this.publisher.publish(workspaceId, {
        resourceType: 'publish_task', resourceId: taskId, version: Number(row.task_version), status: row.status,
      });
      this.batch(workspaceId, {
        batchId: row.batch_id, resourceVersion: Number(row.batch_version), status: row.batch_status,
      });
    }).catch(() => undefined);
  }
}
