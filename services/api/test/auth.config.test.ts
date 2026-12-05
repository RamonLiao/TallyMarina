import { describe, expect, it } from 'vitest';
import { loadAuthConfig } from '../src/auth/config.js';

const base = { GOOGLE_CLIENT_ID: 'gid', ENOKI_SECRET_KEY: 'enoki_secret', WEB_ORIGINS: 'https://a.example' };

describe('loadAuthConfig', () => {
  it.each(['GOOGLE_CLIENT_ID', 'ENOKI_SECRET_KEY', 'WEB_ORIGINS'])('missing %s -> throws', (key) => {
    expect(() => loadAuthConfig({ ...base, [key]: undefined })).toThrow(`missing required env: ${key}`);
    expect(() => loadAuthConfig({ ...base, [key]: '' })).toThrow(`missing required env: ${key}`);
  });

  it('trims origins and parses the optional demo emails', () => {
    const c = loadAuthConfig({ ...base, WEB_ORIGINS: ' https://a.example , http://localhost:5173 ', DEMO_MEMBER_EMAILS: ' Bob@x.com, ,carol@x.com ' });
    expect(c).toEqual({
      googleClientId: 'gid', enokiSecretKey: 'enoki_secret',
      webOrigins: ['https://a.example', 'http://localhost:5173'],
      demoMemberEmails: ['bob@x.com', 'carol@x.com'],
    });
  });

  it('DEMO_MEMBER_EMAILS is optional', () => {
    expect(loadAuthConfig(base).demoMemberEmails).toEqual([]);
  });

  // An empty allow-list would also make cookieSecure false; refuse it rather than start insecure.
  it.each([[' , ,'], [' ']])('WEB_ORIGINS with no usable entries (%j) -> throws', (raw) => {
    expect(() => loadAuthConfig({ ...base, WEB_ORIGINS: raw })).toThrow('WEB_ORIGINS must list at least one origin');
  });

  it.each([
    ['https://a.example/'], ['https://a.example/path'], ['https://a.example?x=1'], ['ftp://a.example'],
    ['a.example'], ['javascript:alert(1)'], ['*'],
  ])('rejects non-origin entry %s', (bad) => {
    expect(() => loadAuthConfig({ ...base, WEB_ORIGINS: `https://ok.example,${bad}` })).toThrow(`invalid WEB_ORIGINS entry: ${bad}`);
  });
});
