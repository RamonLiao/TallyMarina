import { vi } from 'vitest';

const enokiWalletsInitializer = vi.fn(() => ({ id: 'enoki', initialize: async () => ({ unregister() {} }) }));
vi.mock('@mysten/enoki', () => ({ enokiWalletsInitializer }));

beforeEach(() => { vi.resetModules(); enokiWalletsInitializer.mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });

it('registers the Google Enoki wallet with the callback URL, the email scope and the account chooser', async () => {
  // WHY prompt: on a shared browser Google would otherwise silently reuse the first person's Google session.
  // WHY scope: Enoki asks Google for `openid` only; without `email` the ID token has no email claim and
  // the server cannot create the account.
  vi.stubEnv('VITE_ENOKI_API_KEY', 'enoki_public_x');
  vi.stubEnv('VITE_GOOGLE_CLIENT_ID', 'client-id.apps.googleusercontent.com');
  const mod = await import('./dapp-kit');
  expect(mod.enokiConfigured).toBe(true);
  expect(enokiWalletsInitializer).toHaveBeenCalledWith({
    apiKey: 'enoki_public_x',
    providers: {
      google: {
        clientId: 'client-id.apps.googleusercontent.com',
        redirectUrl: `${window.location.origin}/auth/callback`,
        extraParams: { scope: 'email', prompt: 'select_account' },
      },
    },
  });
});

it.each([
  ['VITE_ENOKI_API_KEY', 'VITE_GOOGLE_CLIENT_ID'],
  ['VITE_GOOGLE_CLIENT_ID', 'VITE_ENOKI_API_KEY'],
])('still loads, unconfigured, when only %s is set (no throw at module load)', async (present, absent) => {
  vi.stubEnv(present, 'x');
  vi.stubEnv(absent, '');
  const mod = await import('./dapp-kit');
  expect(mod.enokiConfigured).toBe(false);
  expect(enokiWalletsInitializer).not.toHaveBeenCalled();
});
