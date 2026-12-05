import { describe, expect, it } from 'vitest';
import {
  globToRegExp,
  isFormatterCommand,
  isGeneratedPath,
  isReadOnlyCommand,
  isSecretPath,
  looksBinary,
  matchesGlob,
} from './policy.js';

describe('isReadOnlyCommand', () => {
  it.each([
    'ls -la',
    'cat a.txt | head -5',
    'git status && git diff --stat',
    'rg foo src | wc -l',
    'cd src && ls',
    'git log --oneline -5; pwd',
    '',
  ])('read-only: %j', (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  it.each([
    'npm run format',
    'echo hi > a.txt',
    'cat a >> b',
    'ls | tee out.txt',
    "sed -i '' 's/a/b/' x",
    'sed --in-place s/a/b/ x',
    'git commit -m x',
    'git diff --output=patch.diff',
    'rm -rf dist',
    'echo $(touch x)',
    'echo `touch x`',
    'FOO=1 ls',
    'ls & touch x',
    'git checkout -- .',
    'rg --pre ./script foo',
    '(cd x && touch y)',
  ])('writer: %j', (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
});

describe('globs', () => {
  it('matches basenames when the glob has no slash', () => {
    expect(matchesGlob('config/.env.local', '.env.*')).toBe(true);
    expect(matchesGlob('a/b/server.pem', '*.pem')).toBe(true);
    expect(matchesGlob('src/env.ts', '.env*')).toBe(false);
  });

  it('supports ** across directories', () => {
    expect(globToRegExp('src/**/secret.json').test('src/a/b/secret.json')).toBe(true);
    expect(globToRegExp('src/**/secret.json').test('src/secret.json')).toBe(true);
  });

  it('flags secret paths', () => {
    expect(isSecretPath('.env')).toBe(true);
    expect(isSecretPath('keys/id_rsa.pub')).toBe(true);
    expect(isSecretPath('src/index.ts')).toBe(false);
  });
});

describe('content classification', () => {
  it('detects binary by NUL byte', () => {
    expect(looksBinary(Buffer.from('abc\0def'))).toBe(true);
    expect(looksBinary(Buffer.from('plain text'))).toBe(false);
  });

  it('recognizes formatter commands', () => {
    expect(isFormatterCommand('npx prettier --write src')).toBe(true);
    expect(isFormatterCommand('npm run format')).toBe(true);
    expect(isFormatterCommand('cargo fmt --all')).toBe(true);
    expect(isFormatterCommand('oxlint --fix src')).toBe(true);
    expect(isFormatterCommand('npm test')).toBe(false);
  });

  it('recognizes generated paths', () => {
    expect(isGeneratedPath('package-lock.json')).toBe(true);
    expect(isGeneratedPath('e2e/__screenshots__/a.png')).toBe(true);
    expect(isGeneratedPath('src/app.ts')).toBe(false);
  });
});
