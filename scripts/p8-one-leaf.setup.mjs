import { setTimeout } from 'node:timers/promises';

export default async function waitForLeafRehearsal(config) {
  if (
    process.env.GITHUB_HEAD_REF === 'p8/saas-one-leaf' &&
    process.env.GITHUB_RUN_ATTEMPT === '1' &&
    config.shard?.current === 3
  ) {
    console.log('P8 synthetic delay started before shard 3 tests');
    await setTimeout(800_000);
    console.log('P8 synthetic delay finished');
  }
}
