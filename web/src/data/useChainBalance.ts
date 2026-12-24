import { useEffect, useState } from 'react';
import { useCurrentClient } from '@mysten/dapp-kit-react';

export type ChainState = 'idle' | 'loading' | 'live' | 'unavailable';

// SUI-only live read; fail-loud — never returns a silent 0 on error.
export function useChainBalance(wallet: string | null, coinType: string) {
  const client = useCurrentClient();
  const [state, setState] = useState<ChainState>('idle');
  const [balanceMinor, setBalanceMinor] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    if (!wallet || coinType !== '0x2::sui::SUI') { setState('idle'); return; }
    setState('loading');
    // core.getBalance is the transport-independent read (same call and shape over gRPC, GraphQL or JSON-RPC).
    client.core.getBalance({ owner: wallet, coinType })
      .then((r) => {
        const minor = r?.balance?.balance;
        if (typeof minor !== 'string') throw new Error('balance missing from the response');
        if (!cancelled) { setBalanceMinor(minor); setState('live'); }
      })
      .catch(() => { if (!cancelled) { setBalanceMinor(undefined); setState('unavailable'); } });
    return () => { cancelled = true; };
  }, [client, wallet, coinType]);
  return { state, balanceMinor };
}
