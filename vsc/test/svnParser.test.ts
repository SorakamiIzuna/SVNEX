import { describe, expect, it } from 'vitest';
import {
  parseSingleSvnInfoXml,
  parseSvnBlameXml,
  parseSvnConflictInfoXml,
  parseSvnInfoXml,
  parseSvnListXml,
  parseSvnLogXml,
  parseSvnPropertiesXml,
  parseSvnStatusXml,
} from '../src/svn/svnParser';

describe('SvnXmlParser - status', () => {
  it('returns empty array for empty stdout', () => {
    expect(parseSvnStatusXml('')).toEqual([]);
    expect(parseSvnStatusXml('   \n  ')).toEqual([]);
  });

  it('throws on invalid root XML', () => {
    expect(() => parseSvnStatusXml('<other></other>')).toThrow(/missing <status>/i);
  });

  it('handles a single status entry cleanly as an array and preserves numeric-looking names', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
  <target path="E:\\project">
    <entry path="007.txt">
      <wc-status item="modified" props="none" revision="42" wc-locked="true" copied="true" tree-conflicted="false">
        <commit revision="41">
          <author>007</author>
          <date>2026-12-09T03:00:00.000000Z</date>
        </commit>
      </wc-status>
      <repos-status item="modified" props="none"/>
    </entry>
    <against revision="45"/>
  </target>
</status>`;

    const result = parseSvnStatusXml(xml);
    expect(result).toHaveLength(1);
    expect(result[0]?.targetPath).toBe('E:\\project');
    expect(result[0]?.againstRevision).toBe(45);
    expect(result[0]?.entries).toEqual([
      {
        path: '007.txt',
        itemStatus: 'modified',
        propsStatus: 'none',
        revision: 42,
        wcLocked: true,
        copied: true,
        treeConflicted: false,
        commit: {
          revision: 41,
          author: '007',
          date: '2026-12-09T03:00:00.000000Z',
        },
        reposStatus: {
          itemStatus: 'modified',
          propsStatus: 'none',
        },
      },
    ]);
  });

  it('parses unversioned entries and changelist entries together', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
  <target path=".">
    <entry path="new-file.ts">
      <wc-status item="unversioned" props="none"/>
    </entry>
    <entry path="missing.ts">
      <wc-status item="missing" props="none" revision="10"/>
    </entry>
  </target>
  <changelist name="feature-a">
    <entry path="src/app.ts">
      <wc-status item="modified" props="none" revision="12"/>
    </entry>
  </changelist>
</status>`;

    const result = parseSvnStatusXml(xml);
    expect(result).toHaveLength(1);
    expect(result[0]?.entries).toHaveLength(3);
    expect(result[0]?.entries[0]?.itemStatus).toBe('unversioned');
    expect(result[0]?.entries[1]?.itemStatus).toBe('missing');
    expect(result[0]?.entries[2]).toMatchObject({
      path: 'src/app.ts',
      itemStatus: 'modified',
      revision: 12,
      changelist: 'feature-a',
    });
  });
});

describe('SvnXmlParser - info', () => {
  it('returns null/empty for blank info XML', () => {
    expect(parseSvnInfoXml('')).toEqual([]);
    expect(parseSingleSvnInfoXml('   ')).toBeNull();
  });

  it('parses svn info --xml accurately', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<info>
  <entry kind="dir" path="." revision="128">
    <url>https://svn.example.com/repo/trunk</url>
    <relative-url>^/trunk</relative-url>
    <repository>
      <root>https://svn.example.com/repo</root>
      <uuid>12345678-1234-1234-1234-1234567890ab</uuid>
    </repository>
    <wc-info>
      <wcroot-abspath>E:/SVNEX</wcroot-abspath>
      <schedule>normal</schedule>
      <depth>infinity</depth>
    </wc-info>
    <commit revision="125">
      <author>hoang</author>
      <date>2026-12-09T04:10:00.000000Z</date>
    </commit>
  </entry>
</info>`;

    const info = parseSingleSvnInfoXml(xml);
    expect(info).toEqual({
      path: '.',
      kind: 'dir',
      revision: 128,
      url: 'https://svn.example.com/repo/trunk',
      relativeUrl: '^/trunk',
      repositoryRoot: 'https://svn.example.com/repo',
      repositoryUuid: '12345678-1234-1234-1234-1234567890ab',
      workingCopyRoot: 'E:/SVNEX',
      lastChangedRevision: 125,
      lastChangedAuthor: 'hoang',
      lastChangedDate: '2026-12-09T04:10:00.000000Z',
    });
  });
});

describe('SvnXmlParser - log', () => {
  it('returns empty array for empty log XML and self-closing or whitespace-only <log> root', () => {
    expect(parseSvnLogXml('')).toEqual([]);
    expect(parseSvnLogXml('<?xml version="1.0" encoding="UTF-8"?>\n<log>\n</log>')).toEqual([]);
    expect(parseSvnLogXml('<?xml version="1.0" encoding="UTF-8"?>\n<log/>')).toEqual([]);
  });

  it('parses single and multi-path svn log --xml -v entries', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<log>
  <logentry revision="694">
    <author>007</author>
    <date>2026-12-09T03:00:00.000000Z</date>
    <paths>
      <path kind="file" action="M">/trunk/src/app.ts</path>
      <path kind="file" action="A" copyfrom-path="/trunk/src/old.ts" copyfrom-rev="690">/trunk/src/new.ts</path>
    </paths>
    <msg>12345</msg>
  </logentry>
  <logentry revision="693">
    <author>alice</author>
    <date>2026-12-08T10:00:00.000000Z</date>
    <paths>
      <path kind="file" action="D">/trunk/obsolete.txt</path>
    </paths>
    <msg></msg>
  </logentry>
</log>`;

    const log = parseSvnLogXml(xml);
    expect(log).toHaveLength(2);
    expect(log[0]).toEqual({
      revision: 694,
      author: '007',
      date: '2026-12-09T03:00:00.000000Z',
      message: '12345',
      paths: [
        { action: 'M', kind: 'file', path: '/trunk/src/app.ts' },
        {
          action: 'A',
          kind: 'file',
          path: '/trunk/src/new.ts',
          copyFromPath: '/trunk/src/old.ts',
          copyFromRev: 690,
        },
      ],
    });
    expect(log[1]).toEqual({
      revision: 693,
      author: 'alice',
      date: '2026-12-08T10:00:00.000000Z',
      message: '',
      paths: [{ action: 'D', kind: 'file', path: '/trunk/obsolete.txt' }],
    });
  });
});

describe('SvnXmlParser - Phase 3 (blame, list, properties, conflict info)', () => {
  it('parses svn blame --xml including uncommitted lines', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<blame>
  <target path="app.ts">
    <entry line-number="1">
      <commit revision="42">
        <author>hoang</author>
        <date>2026-12-09T04:10:00.000000Z</date>
      </commit>
    </entry>
    <entry line-number="2"/>
  </target>
</blame>`;

    expect(parseSvnBlameXml(xml)).toEqual([
      {
        lineNumber: 1,
        revision: 42,
        author: 'hoang',
        date: '2026-12-09T04:10:00.000000Z',
      },
      { lineNumber: 2 },
    ]);
    expect(parseSvnBlameXml('')).toEqual([]);
  });

  it('parses svn list --xml for branches and tags', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<lists>
  <list path="https://svn.example.com/repo/branches">
    <entry kind="dir">
      <name>feature-x</name>
      <commit revision="99">
        <author>alice</author>
        <date>2026-12-08T12:00:00.000000Z</date>
      </commit>
    </entry>
    <entry kind="file">
      <name>README.txt</name>
      <size>128</size>
    </entry>
  </list>
</lists>`;

    expect(parseSvnListXml(xml)).toEqual([
      {
        kind: 'dir',
        name: 'feature-x',
        commit: {
          revision: 99,
          author: 'alice',
          date: '2026-12-08T12:00:00.000000Z',
        },
      },
      {
        kind: 'file',
        name: 'README.txt',
        size: 128,
      },
    ]);
  });

  it('parses svn proplist --xml -v preserving multiline svn:ignore values and CR entities', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<properties>
  <target path=".">
    <property name="svn:ignore">*.log&#13;
bin&#13;
</property>
  </target>
</properties>`;

    expect(parseSvnPropertiesXml(xml)).toEqual({
      'svn:ignore': '*.log\r\nbin\r\n',
    });
    expect(parseSvnPropertiesXml('')).toEqual({});
  });

  it('parses conflict artifact paths from svn info --xml', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<info>
  <entry kind="file" path="shared.txt" revision="5">
    <conflict type="text">
      <prev-base-file>shared.txt.r4</prev-base-file>
      <prev-wc-file>shared.txt.mine</prev-wc-file>
      <cur-base-file>shared.txt.r5</cur-base-file>
    </conflict>
  </entry>
</info>`;

    expect(parseSvnConflictInfoXml(xml)).toEqual({
      baseFile: 'shared.txt.r4',
      mineFile: 'shared.txt.mine',
      theirsFile: 'shared.txt.r5',
      kind: 'text',
    });
  });
});
