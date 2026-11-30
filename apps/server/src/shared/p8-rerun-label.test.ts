import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('observes a one-shot synthetic test failure on the first push attempt', () => {
  const eventFile = process.env.GITHUB_EVENT_PATH;
  const action = eventFile ? JSON.parse(readFileSync(eventFile, 'utf8')).action : '';
  const firstPush = action === 'synchronize' && process.env.GITHUB_RUN_ATTEMPT === '1';
  const fixture = firstPush ? 'P8 injected first failure' : 'P8 healthy result';
  expect(fixture).toBe('P8 healthy result');
});
