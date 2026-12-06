/**
 * AddressText — a long on-chain address that shortens itself in the middle only when the room is short,
 * followed by a Copy control. The whole address stays real text (select-and-copy, assistive technology);
 * the shortening is CSS. Mascot-free (data surface safe).
 */
import { useEffect, useRef, useState } from 'react';
import styles from './AddressText.module.css';

const TAIL = 6;
/** At or below this length the address is one span: nothing to shorten. */
const SHORT = 16;
const FEEDBACK_MS = 1500;

type Outcome = 'idle' | 'copied' | 'failed';

export function AddressText({ address }: { address: string }) {
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(timer.current); };
  }, []);

  async function onCopy() {
    let ok = false;
    try {
      // navigator.clipboard may be missing, or writeText may throw synchronously: both land in the catch.
      await navigator.clipboard.writeText(address);
      ok = true;
    } catch { /* reported as "Copy failed" */ }
    if (!mounted.current) return;
    setOutcome(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOutcome('idle'), FEEDBACK_MS);
  }

  return (
    <span className={styles.addr}>
      <span className={styles.text} title={address}>
        {address.length <= SHORT
          ? <span>{address}</span>
          : <><span className={styles.head}>{address.slice(0, -TAIL)}</span><span className={styles.tail}>{address.slice(-TAIL)}</span></>}
      </span>
      <button
        type="button"
        className={[styles.copy, outcome === 'copied' ? styles['copy--ok'] : '', outcome === 'failed' ? styles['copy--fail'] : ''].filter(Boolean).join(' ')}
        aria-label="Copy address"
        onClick={() => { void onCopy(); }}
      >
        {outcome === 'copied' ? 'Copied' : outcome === 'failed' ? 'Copy failed' : 'Copy'}
      </button>
      <span role="status" className="sr-only">
        {outcome === 'copied' ? 'Address copied to clipboard' : outcome === 'failed' ? 'Could not copy the address' : ''}
      </span>
    </span>
  );
}
