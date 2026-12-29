import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { utilityProcess } from 'electron';
import { RuntimeClient } from '../../../src/main/runtime/runtime-client.js';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([true, false])('only forces an unresponsive child to exit (responsive=%s)', async responsive => {
  vi.useFakeTimers();
  const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
  const child = Object.assign(new EventEmitter(), { pid: 1234, kill: vi.fn(), postMessage: vi.fn() });
  vi.mocked(utilityProcess.fork).mockReturnValue(child as unknown as ReturnType<typeof utilityProcess.fork>);
  const client = new RuntimeClient({ entryPath: 'test', connectionId: 'local' });
  const start = client.start();
  child.emit('spawn');
  await start;
  const request = client.request('ping');
  const rejected = expect(request).rejects.toMatchObject({ category: 'UtilityProcessCrash' });
  await client.kill();
  await rejected;
  expect(child.kill).toHaveBeenCalledOnce();
  if (responsive) child.emit('exit', 0);
  vi.advanceTimersByTime(1100);
  if (responsive) expect(signal).not.toHaveBeenCalled();
  else expect(signal).toHaveBeenCalledWith(child.pid, 'SIGKILL');
});
