import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  ColorThemeKind: {
    Light: 1,
    Dark: 2,
    HighContrast: 3,
    HighContrastLight: 4,
  },
}));

import * as vscode from 'vscode';
import { buildLoadedIconTheme, decodeFontCharacter } from '../src/views/fileIconResolver';

describe('decodeFontCharacter', () => {
  it('decodes CSS/JSON hex escapes into unicode characters', () => {
    expect(decodeFontCharacter('\\E01C')).toBe('\uE01C');
    expect(decodeFontCharacter('\\e02a')).toBe('\uE02A');
    expect(decodeFontCharacter('A')).toBe('A');
  });
});

describe('buildLoadedIconTheme', () => {
  it('resolves Seti-style font icons by fileName, extension, languageId, light variant, and .svnignore mapping', () => {
    const rawTheme = {
      fonts: [
        {
          id: 'seti',
          src: [{ path: './seti.woff', format: 'woff' }],
          weight: 'normal',
          style: 'normal',
          size: '150%',
        },
      ],
      iconDefinitions: {
        _default: { fontCharacter: '\\E023', fontColor: '#d4d7d6' },
        _default_light: { fontCharacter: '\\E023', fontColor: '#333333' },
        _csharp: { fontCharacter: '\\E01C', fontColor: '#519aba' },
        _ts: { fontCharacter: '\\E099', fontColor: '#519aba' },
        _spec_ts: { fontCharacter: '\\E099', fontColor: '#cbcb41' },
        _git: { fontCharacter: '\\E047', fontColor: '#6d8086' },
        _folder_src: { iconPath: './icons/src.svg' },
      },
      file: '_default',
      fileNames: {
        '.gitignore': '_git',
      },
      fileExtensions: {
        ts: '_ts',
        'test.ts': '_spec_ts',
      },
      languageIds: {
        csharp: '_csharp',
      },
      folderNames: {
        src: '_folder_src',
      },
      light: {
        file: '_default_light',
      },
    };

    const darkTheme = buildLoadedIconTheme(
      rawTheme,
      'C:/themes/seti',
      vscode.ColorThemeKind.Dark,
      (p) => `vscode-resource://${p.replace(/\\/g, '/')}`,
    );

    expect(darkTheme.fontFaceCss).toContain('@font-face');
    expect(darkTheme.fontFaceCss).toContain('svnex-theme-font-seti');
    expect(darkTheme.fontFaceCss).toContain('seti.woff');

    // Language ID fallback for .cs
    expect(darkTheme.resolveFile('FormMain.cs')).toEqual({
      kind: 'font',
      fontFamily: 'svnex-theme-font-seti',
      char: '\uE01C',
      color: '#519aba',
      fontSize: '150%',
    });

    // Multi-dot extension matches longest suffix first (.test.ts before .ts)
    expect(darkTheme.resolveFile('app.test.ts')).toEqual({
      kind: 'font',
      fontFamily: 'svnex-theme-font-seti',
      char: '\uE099',
      color: '#cbcb41',
      fontSize: '150%',
    });

    // .svnignore maps cleanly onto .gitignore definition
    expect(darkTheme.resolveFile('.svnignore')).toEqual({
      kind: 'font',
      fontFamily: 'svnex-theme-font-seti',
      char: '\uE047',
      color: '#6d8086',
      fontSize: '150%',
    });

    // SVG iconPath folder resolution
    const folderIcon = darkTheme.resolveFolder('src', false);
    expect(folderIcon?.kind).toBe('image');
    if (folderIcon?.kind === 'image') {
      expect(folderIcon.src).toContain('src.svg');
    }

    // Light variant default override
    const lightTheme = buildLoadedIconTheme(
      rawTheme,
      'C:/themes/seti',
      vscode.ColorThemeKind.Light,
      (p) => `vscode-resource://${p.replace(/\\/g, '/')}`,
    );
    expect(lightTheme.resolveFile('unknown.bin')).toEqual({
      kind: 'font',
      fontFamily: 'svnex-theme-font-seti',
      char: '\uE023',
      color: '#333333',
      fontSize: '150%',
    });
  });

  it('falls back to colored extension badges instead of blank file icons when minimal theme lacks extensions', () => {
    const minimalTheme = {
      iconDefinitions: {
        _default: { iconPath: './file.svg' },
      },
      file: '_default',
    };

    const resolved = buildLoadedIconTheme(
      minimalTheme,
      'C:/themes/minimal',
      vscode.ColorThemeKind.Dark,
      (p) => `vscode-resource://${p.replace(/\\/g, '/')}`,
    );

    expect(resolved.resolveFile('Program.cs')).toEqual({
      kind: 'badge',
      label: 'C#',
      color: '#519aba',
    });
    expect(resolved.resolveFile('Pharmasoft.sln')).toEqual({
      kind: 'badge',
      label: 'SLN',
      color: '#9b4f96',
    });
    expect(resolved.resolveFile('unknown.xyz')).toEqual({
      kind: 'image',
      src: expect.stringContaining('file.svg'),
    });
  });
});
