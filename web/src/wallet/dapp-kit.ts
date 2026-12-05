import { createDAppKit, type WalletInitializer } from '@mysten/dapp-kit-core';
import { enokiWalletsInitializer } from '@mysten/enoki';
import { SuiJsonRpcClient, getJsonRpcFullnodeUrl } from '@mysten/sui/jsonRpc';

// Google sign-in is an Enoki wallet. The only place the two env vars are read; when either is
// missing the app still boots (landing works) and the login page reports the configuration error.
const ENOKI_API_KEY = import.meta.env.VITE_ENOKI_API_KEY as string | undefined;
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
export const enokiConfigured = Boolean(ENOKI_API_KEY && GOOGLE_CLIENT_ID);

// Cast: @mysten/enoki resolves the hoisted @mysten/sui (2.19.x) while web uses its own 2.20.x, so
// the two `ClientWithCoreApi` types are nominally different (private fields). Same shape at runtime.
const walletInitializers: WalletInitializer[] = enokiConfigured
  ? [
      enokiWalletsInitializer({
        apiKey: ENOKI_API_KEY!,
        providers: {
          google: {
            clientId: GOOGLE_CLIENT_ID!,
            redirectUrl: `${window.location.origin}/auth/callback`,
            // Enoki requests only `openid` by default; the server needs the email claim. `prompt` makes Google
            // show its account chooser so a shared browser does not silently reuse the previous person's Google session.
            extraParams: { scope: 'email', prompt: 'select_account' },
          },
        },
      }) as unknown as WalletInitializer,
    ]
  : [];

export const dAppKit = createDAppKit({
  networks: ['testnet', 'mainnet'] as const,
  defaultNetwork: (import.meta.env.VITE_SUI_NETWORK as 'testnet' | 'mainnet') ?? 'testnet',
  createClient: (network) =>
    new SuiJsonRpcClient({ url: getJsonRpcFullnodeUrl(network), network }),
  walletInitializers,
});

declare module '@mysten/dapp-kit-react' {
  interface Register {
    dAppKit: typeof dAppKit;
  }
}
