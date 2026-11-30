const fs = require('node:fs');
const { Connection } = require('/app/apps/api/node_modules/@temporalio/client');

async function probe() {
  const [namespace, subject] = process.argv.slice(2);
  const { pollerPresent } = await import('./probe.mjs');
  const connection = await Connection.connect({
    address: 'temporal:7233',
    apiKey: process.env.FIXTURE_TEMPORAL_ADMIN,
    connectTimeout: '3s',
    tls: { serverNameOverride: 'temporal', serverRootCACertificate: fs.readFileSync('/ca.crt') },
  });
  try {
    const queue = { name: 'understanding', kind: 1 };
    const pollers = await Promise.all([1, 2].map(taskQueueType =>
      connection.withDeadline(Date.now() + 2500, () =>
        connection.workflowService.describeTaskQueue({ namespace, taskQueue: queue, taskQueueType })),
    ));
    if (!pollers.every(response => pollerPresent(response.pollers, subject))) process.exitCode = 1;
  } finally {
    await connection.close();
  }
}

probe().catch(() => { process.exitCode = 1; });
