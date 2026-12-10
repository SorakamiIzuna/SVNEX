import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findWorkingCopyRoot } from '../src/svn/svnFinder';
import { parseSingleSvnInfoXml, parseSvnStatusXml } from '../src/svn/svnParser';
import {
  KeyedMutexQueue,
  SvnRunner,
  decodeSvnTextBuffer,
  escapeSvnPegPath,
} from '../src/svn/svnRunner';
import { SvnCommandError } from '../src/svn/types';
import { createTempSvnSandbox, type TempSvnSandbox } from './helpers/svnTestHarness';

const sandboxes: TempSvnSandbox[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();
    if (sb) {
      await sb.cleanup();
    }
  }
  while (extraDirs.length > 0) {
    const dir = extraDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('KeyedMutexQueue', () => {
  it('serializes tasks sharing the same key without overlapping execution', async () => {
    const queue = new KeyedMutexQueue();
    const events: string[] = [];

    await Promise.all([
      queue.run('repoA', async () => {
        events.push('start-1');
        await new Promise((r) => setTimeout(r, 30));
        events.push('end-1');
      }),
      queue.run('repoA', async () => {
        events.push('start-2');
        await new Promise((r) => setTimeout(r, 10));
        events.push('end-2');
      }),
    ]);

    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(queue.activeQueueCount).toBe(0);
  });

  it('escapes @ peg revision characters in local paths', () => {
    expect(escapeSvnPegPath('E:\\repo\\logo@2x.png')).toBe('E:\\repo\\logo@2x.png@');
    expect(escapeSvnPegPath('E:\\repo\\normal.cs')).toBe('E:\\repo\\normal.cs');
  });
});

describe('decodeSvnTextBuffer', () => {
  it('decodes UTF-8 BOM, UTF-16 LE BOM, UTF-16 BE BOM, BOM-less UTF-16, and Windows-1252 accurately', () => {
    const sample = 'using System;\r\n// Tiếng Việt\r\n';

    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample, 'utf8')]);
    expect(decodeSvnTextBuffer(utf8Bom)).toBe(sample);

    const utf16LeBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, 'utf16le')]);
    expect(decodeSvnTextBuffer(utf16LeBom)).toBe(sample);
    expect(decodeSvnTextBuffer(utf16LeBom)).not.toContain('\0');

    const beBody = Buffer.from(sample, 'utf16le');
    beBody.swap16();
    const utf16BeBom = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
    expect(decodeSvnTextBuffer(utf16BeBom)).toBe(sample);

    const bomLessUtf16Le = Buffer.from('using System;\r\nclass Form1 {}\r\n', 'utf16le');
    expect(decodeSvnTextBuffer(bomLessUtf16Le)).toBe('using System;\r\nclass Form1 {}\r\n');

    // Legacy Windows-1252 (0xE9 = 'é') without UTF-8 validity falls back cleanly
    expect(decodeSvnTextBuffer(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe('café');
  });
});

describe('SvnRunner integration (real local SVN repository)', () => {
  it('detects working copy, parses info/status XML, and commits UTF-8 Vietnamese messages', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    expect(await findWorkingCopyRoot(sb.wcDir)).toBe(sb.wcDir);

    const infoRes = await sb.runner.run(['info', '--xml'], { cwd: sb.wcDir, mode: 'read' });
    const info = parseSingleSvnInfoXml(infoRes.stdout);
    expect(info?.relativeUrl).toBe('^/trunk');
    expect(info?.revision).toBe(1);

    const helloFile = path.join(sb.wcDir, 'xin-chao.txt');
    const untrackedFile = path.join(sb.wcDir, 'notes.md');
    await fs.writeFile(helloFile, 'Nội dung tiếng Việt ban đầu\n', 'utf8');
    await fs.writeFile(untrackedFile, '# Unversioned note\n', 'utf8');

    await sb.runner.run(['add', helloFile], { cwd: sb.wcDir, mode: 'write' });

    const statusBeforeCommit = await sb.runner.run(['status', '--xml'], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const parsedBefore = parseSvnStatusXml(statusBeforeCommit.stdout);
    const entriesBefore = parsedBefore[0]?.entries ?? [];
    expect(entriesBefore.find((e) => e.path === 'xin-chao.txt')?.itemStatus).toBe('added');
    expect(entriesBefore.find((e) => e.path === 'notes.md')?.itemStatus).toBe('unversioned');

    const commitMsg = 'feat(core): thêm file tiếng Việt "xin-chao"\n\n- Kiểm tra dấu & xuống dòng';
    await sb.runner.commit({
      cwd: sb.wcDir,
      message: commitMsg,
      targets: [helloFile],
    });

    const logRes = await sb.runner.run(['log', '--xml', '-r', 'HEAD:1', '-l', '1'], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    expect(logRes.stdout).toContain('revision="2"');
    expect(logRes.stdout).toContain('thêm file tiếng Việt');
    expect(logRes.stdout).toContain('Kiểm tra dấu &amp; xuống dòng');

    await fs.writeFile(helloFile, 'Nội dung đã chỉnh sửa\n', 'utf8');
    const statusAfterEdit = await sb.runner.run(['status', '--xml'], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    const entriesAfter = parseSvnStatusXml(statusAfterEdit.stdout)[0]?.entries ?? [];
    expect(entriesAfter.find((e) => e.path === 'xin-chao.txt')?.itemStatus).toBe('modified');
  });

  it('serializes concurrent SVN write commands safely without wc.db lock errors', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const files = await Promise.all(
      [1, 2, 3, 4, 5].map(async (idx) => {
        const filePath = path.join(sb.wcDir, `file-${idx}.txt`);
        await fs.writeFile(filePath, `content ${idx}\n`, 'utf8');
        return filePath;
      }),
    );

    await Promise.all(
      files.map((filePath) => sb.runner.run(['add', filePath], { cwd: sb.wcDir, mode: 'write' })),
    );

    const statusRes = await sb.runner.run(['status', '--xml'], { cwd: sb.wcDir, mode: 'read' });
    const entries = parseSvnStatusXml(statusRes.stdout)[0]?.entries ?? [];
    expect(entries.filter((e) => e.itemStatus === 'added')).toHaveLength(5);
    expect(sb.runner.activeWriteQueues).toBe(0);
  });

  it('classifies NOT_WORKING_COPY and supports pre-cancelled tokens', async () => {
    const nonWcDir = await fs.mkdtemp(path.join(os.tmpdir(), 'svnex-nonwc-'));
    extraDirs.push(nonWcDir);

    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    await expect(
      sb.runner.run(['info', '--xml'], { cwd: nonWcDir, mode: 'read' }),
    ).rejects.toMatchObject({
      name: 'SvnCommandError',
      code: 'NOT_WORKING_COPY',
    });

    const cancelledRunner = new SvnRunner({ getSvnPath: () => sb.svnPath });
    await expect(
      cancelledRunner.run(['status'], {
        cwd: sb.wcDir,
        token: {
          isCancellationRequested: true,
          onCancellationRequested: () => ({ dispose: () => {} }),
        },
      }),
    ).rejects.toBeInstanceOf(SvnCommandError);
  });

  it('reads UTF-16 LE BOM WinForms C# files cleanly via runBuffer without NUL byte corruption', async () => {
    const sb = await createTempSvnSandbox();
    sandboxes.push(sb);

    const csPath = path.join(sb.wcDir, 'FormMain.cs');
    const originalContent = '\r\nusing System;\r\nnamespace App {\r\n  class FormMain {}\r\n}\r\n';
    const utf16Bytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(originalContent, 'utf16le'),
    ]);
    await fs.writeFile(csPath, utf16Bytes);
    await sb.runner.run(['add', csPath], { cwd: sb.wcDir, mode: 'write' });
    await sb.runner.commit({ cwd: sb.wcDir, message: 'add utf16 cs', targets: [csPath] });

    const catRes = await sb.runner.runBuffer(['cat', '-r', 'BASE', csPath], {
      cwd: sb.wcDir,
      mode: 'read',
    });
    expect(decodeSvnTextBuffer(catRes.stdoutBuffer)).toBe(originalContent);
    expect(decodeSvnTextBuffer(catRes.stdoutBuffer)).not.toContain('\0');
  });
});
