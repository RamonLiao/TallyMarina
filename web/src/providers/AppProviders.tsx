import type { ReactNode } from 'react';
import { DAppKitProvider } from '@mysten/dapp-kit-react';
import { QueryClientProvider } from '@tanstack/react-query';
import { dAppKit } from '../wallet/dapp-kit';
import { appQueryClient } from '../api/queryClient';
import { AuthProvider } from '../auth/AuthContext';

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={appQueryClient}>
      <DAppKitProvider dAppKit={dAppKit}>
        <AuthProvider>{children}</AuthProvider>
      </DAppKitProvider>
    </QueryClientProvider>
  );
}
