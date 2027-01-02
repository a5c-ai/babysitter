import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedHookEvent } from '../../types/event';
import { runHandler } from '../runner';

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  exec: execMock,
}));

describe('runHandler stdin errors', () => {
  const event = {
    adapter: 'claude',
    phase: 'tool.after',
    execution: { sessionId: 's1', contextVars: {} },
  } as unknown as UnifiedHookEvent;
  const handler = { source: 'handler', handler: 'shell', priority: 1 };

  function failStdinWith(code: string): void {
    execMock.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
      const stdin = new PassThrough();
      setImmediate(() => {
        stdin.destroy(Object.assign(new Error(`write ${code}`), { code }));
        setImmediate(() => callback(null, '{"decision":"allow"}', ''));
      });
      return Object.assign(new EventEmitter(), { stdin });
    });
  }

  beforeEach(() => {
    execMock.mockReset();
  });

  it.each(['EPIPE', 'ECONNRESET', 'EOF'])('uses the handler result when stdin fails with %s', async (code) => {
    failStdinWith(code);

    await expect(runHandler(event, handler)).resolves.toMatchObject({ decision: 'allow' });
  });

  it('reports other stdin errors as handler errors', async () => {
    failStdinWith('EIO');

    await expect(runHandler(event, handler)).rejects.toMatchObject({
      name: 'HandlerError',
      code: 'STDIN_ERROR',
    });
  });
});
