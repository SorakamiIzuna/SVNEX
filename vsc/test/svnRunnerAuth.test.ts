import type * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SvnRunner, extractSvnAuthRealm } from '../src/svn/svnRunner';
import { SvnCommandError } from '../src/svn/types';

const spawnMock = vi.fn();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
});

interface MockChildSpec {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

function makeMockChild(spec: MockChildSpec, capturedInputs: string[]) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;

  const chunks: Buffer[] = [];
  const callIndex = capturedInputs.length;
  capturedInputs.push('');
  child.stdin.on('data', (c: Buffer) => chunks.push(c));
  child.stdin.on('finish', () => {
    capturedInputs[callIndex] = Buffer.concat(chunks).toString('utf8');
  });

  child.stdin.once('finish', () => {
    queueMicrotask(() => {
      if (spec.stdout) {
        child.stdout.write(spec.stdout);
      }
      if (spec.stderr) {
        child.stderr.write(spec.stderr);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit('close', spec.exitCode);
    });
  });

  return child;
}

describe('SvnRunner non-interactive authentication handling', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('extracts authentication realm from SVN stderr', () => {
    const stderr = [
      "svn: E170001: Unable to connect to a repository at URL 'https://svn.example.com/repo'",
      'Authentication realm: <https://svn.example.com:443> Corporate SVN',
      'svn: E215004: No more credentials or we tried too many times.',
    ].join('\n');

    expect(extractSvnAuthRealm(stderr)).toBe('<https://svn.example.com:443> Corporate SVN');
    expect(extractSvnAuthRealm('svn: E155007: not a working copy')).toBeUndefined();
  });

  it('prompts via onAuthRequired and retries write commands with --password-from-stdin without deadlocking writeQueue', async () => {
    const capturedInputs: string[] = [];
    const logs: string[] = [];
    const responses: MockChildSpec[] = [
      {
        exitCode: 1,
        stderr:
          'Authentication realm: <https://svn.example.com:443> Corporate SVN\nsvn: E215004: Authentication failed',
      },
      {
        exitCode: 0,
        stdout: 'Committed revision 42.\n',
      },
    ];

    spawnMock.mockImplementation(() => makeMockChild(responses.shift()!, capturedInputs));

    const onAuthRequired = vi.fn().mockResolvedValue({
      username: 'alice',
      password: 'super-secret-password',
      saveCredentials: true,
    });

    const runner = new SvnRunner({
      getSvnPath: () => 'svn.exe',
      logger: { appendLine: (line) => logs.push(line) },
      onAuthRequired,
    });

    const res = await runner.run(['update', 'E:/repo'], {
      cwd: 'E:/repo',
      mode: 'write',
    });

    expect(res.stdout).toContain('Committed revision 42.');
    expect(runner.activeWriteQueues).toBe(0);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: 'E:/repo',
        realm: '<https://svn.example.com:443> Corporate SVN',
        attempt: 0,
      }),
    );

    const retryArgs = spawnMock.mock.calls[1]![1] as string[];
    expect(retryArgs).toContain('--username');
    expect(retryArgs).toContain('alice');
    expect(retryArgs).toContain('--password-from-stdin');
    expect(retryArgs).not.toContain('super-secret-password');
    expect(capturedInputs[1]).toBe('super-secret-password\n');
    expect(logs.join('\n')).not.toContain('super-secret-password');
  });

  it('skips auth prompting when allowAuthPrompt is false and classifies SSL_UNTRUSTED', async () => {
    const capturedInputs: string[] = [];
    const onAuthRequired = vi.fn();

    spawnMock.mockImplementationOnce(() =>
      makeMockChild(
        {
          exitCode: 1,
          stderr: 'svn: E170001: Authentication failed',
        },
        capturedInputs,
      ),
    );

    const runner = new SvnRunner({
      getSvnPath: () => 'svn.exe',
      onAuthRequired,
    });

    await expect(
      runner.run(['status', '-u'], {
        cwd: 'E:/repo',
        mode: 'read',
        allowAuthPrompt: false,
      }),
    ).rejects.toMatchObject({
      name: 'SvnCommandError',
      code: 'AUTH_REQUIRED',
    });
    expect(onAuthRequired).not.toHaveBeenCalled();

    spawnMock.mockImplementationOnce(() =>
      makeMockChild(
        {
          exitCode: 1,
          stderr: 'svn: E230001: Server SSL certificate verification failed: issuer is not trusted',
        },
        capturedInputs,
      ),
    );

    await expect(
      runner.run(['info', 'https://svn.example.com/repo'], {
        cwd: 'E:/repo',
        mode: 'read',
      }),
    ).rejects.toBeInstanceOf(SvnCommandError);
  });
});
