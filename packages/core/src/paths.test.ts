import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateLegacyStore, storeHome } from './paths.js';

describe('migrateLegacyStore (ChatDiff → ChangeTrail)', () => {
  let home: string;
  const realHome = process.env.HOME;
  const realProfile = process.env.USERPROFILE;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'changetrail-home-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
  });
  afterEach(() => {
    process.env.HOME = realHome;
    process.env.USERPROFILE = realProfile;
    rmSync(home, { recursive: true, force: true });
  });

  const env = (): NodeJS.ProcessEnv => ({ HOME: home });

  it('moves ~/.chatdiff/v1 and leaves the old recorder in place', () => {
    mkdirSync(path.join(home, '.chatdiff', 'v1', 'abc'), { recursive: true });
    writeFileSync(path.join(home, '.chatdiff', 'v1', 'abc', 'workspace.json'), '{"v":1}');
    writeFileSync(path.join(home, '.chatdiff', 'recorder.cjs'), '// old');
    migrateLegacyStore(env());
    expect(storeHome(env())).toBe(path.join(home, '.changetrail', 'v1'));
    expect(
      readFileSync(path.join(home, '.changetrail', 'v1', 'abc', 'workspace.json'), 'utf8'),
    ).toBe('{"v":1}');
    expect(existsSync(path.join(home, '.chatdiff', 'v1'))).toBe(false);
    expect(existsSync(path.join(home, '.chatdiff', 'recorder.cjs'))).toBe(true);
  });

  it('never overwrites an existing ChangeTrail store', () => {
    mkdirSync(path.join(home, '.chatdiff', 'v1', 'old'), { recursive: true });
    mkdirSync(path.join(home, '.changetrail', 'v1', 'new'), { recursive: true });
    migrateLegacyStore(env());
    expect(existsSync(path.join(home, '.changetrail', 'v1', 'new'))).toBe(true);
    expect(existsSync(path.join(home, '.changetrail', 'v1', 'old'))).toBe(false);
    expect(existsSync(path.join(home, '.chatdiff', 'v1', 'old'))).toBe(true);
  });

  it('is a no-op with a custom CHANGETRAIL_HOME or nothing to move', () => {
    mkdirSync(path.join(home, '.chatdiff', 'v1'), { recursive: true });
    migrateLegacyStore({ ...env(), CHANGETRAIL_HOME: path.join(home, 'custom') });
    expect(existsSync(path.join(home, '.chatdiff', 'v1'))).toBe(true);
    rmSync(path.join(home, '.chatdiff'), { recursive: true });
    expect(() => migrateLegacyStore(env())).not.toThrow();
    expect(existsSync(path.join(home, '.changetrail'))).toBe(false);
  });
});
