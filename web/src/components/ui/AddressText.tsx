/**
 * AddressText — a long on-chain address shown short, with a Copy control and a float holding the whole value.
 * The whole value also stays real text for assistive technology and select-and-copy; the short form is for the
 * eye only. Mascot-free (data surface safe).
 */
import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { shortAddress } from '../../lib/shortId';
import styles from './AddressText.module.css';

const FEEDBACK_MS = 1500;
/** The float keeps this far from the viewport edges. */
const EDGE = 8;

type Outcome = 'idle' | 'copied' | 'failed';

/** True for focus the browser draws (keyboard), false after a mouse click, a window switch included. */
function focusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true; // selector unknown: better to show the value than to hide it from a keyboard user
  }
}

/** A coin type gets a break opportunity after each `::`, `<` and `, `. */
function breakable(text: string) {
  return text.split(/(?<=::|<|, )/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>);
}

export interface AddressTextProps {
  address: string;
  /** What the value is, in the accessible names: `Copy <label>`. */
  label?: string;
  /** Replaces the shown text (CoinText passes the short coin type). Copy and the float keep the whole value. */
  short?: string;
}

export function AddressText({ address, label = 'address', short }: AddressTextProps) {
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Counts the values shown (and the unmount): a copy that resolves late belongs to an earlier one. */
  const generation = useRef(0);
  const root = useRef<HTMLSpanElement>(null);
  const float = useRef<HTMLSpanElement>(null);

  const shown = short ?? shortAddress(address);
  const shortened = shown !== address;
  const textClass = short === undefined ? styles.text : `${styles.text} ${styles.wrap}`;
  const content = short === undefined ? shown : breakable(shown);
  const open = shortened && (hover || focused || pinned);

  function close() {
    setHover(false);
    setFocused(false);
    setPinned(false);
  }

  // A row switch hands this element another address: nothing said about the old one may stay beside the new one.
  useLayoutEffect(() => {
    setOutcome('idle');
    close();
    return () => { generation.current += 1; clearTimeout(timer.current); };
  }, [address]);

  useLayoutEffect(() => {
    if (!open || !root.current || !float.current) return;
    const anchor = root.current.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = float.current;
    const { clientWidth, clientHeight } = document.documentElement;
    const within = (v: number, max: number) => Math.max(EDGE, Math.min(v, max));
    const top = anchor.top - height >= EDGE ? anchor.top - height : anchor.bottom;
    float.current.style.left = `${within(anchor.left, clientWidth - width - EDGE)}px`;
    float.current.style.top = `${within(top, clientHeight - height - EDGE)}px`;

    // Capture phase on window: Escape closes the float before anything behind it sees the key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    const onDown = (e: Event) => {
      const target = e.target as Node;
      if (!root.current?.contains(target) && !float.current?.contains(target)) close();
    };
    // Only a scroll that moves the text closes it: focusing the button may itself scroll the page, and that
    // event arrives after the float is already placed.
    const onScroll = () => {
      const now = root.current?.getBoundingClientRect();
      if (now && (now.top !== anchor.top || now.left !== anchor.left)) close();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  async function onCopy() {
    const copying = generation.current;
    let ok = false;
    try {
      // navigator.clipboard may be missing, or writeText may throw synchronously: both land in the catch.
      await navigator.clipboard.writeText(address);
      ok = true;
    } catch { /* reported as "Could not copy" */ }
    if (copying !== generation.current) return;
    setOutcome(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOutcome('idle'), FEEDBACK_MS);
  }

  const noun = `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
  return (
    // Rows that hold an address can be clickable; a click in here (the float included) is not a row click.
    <span
      ref={root}
      className={styles.addr}
      onClick={(e) => e.stopPropagation()}
      // Mouse only: a touch also "enters", and would then keep the float open against the second tap.
      onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHover(true); }}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') setHover(false); }}
    >
      {shortened && <span className="sr-only">{address}</span>}
      {shortened
        ? (
          <span className={`${textClass} ${styles.short}`} aria-hidden="true" onClick={() => { if (pinned) close(); else setPinned(true); }}>
            {content}
          </span>
        )
        : <span className={textClass}>{content}</span>}
      <button
        type="button"
        className={styles.copy}
        data-state={outcome}
        aria-label={`Copy ${label}`}
        onFocus={(e) => setFocused(focusVisible(e.currentTarget))}
        onBlur={() => setFocused(false)}
        onClick={() => { void onCopy(); }}
      >
        <Icon outcome={outcome} />
      </button>
      <span role="status" className="sr-only">
        {outcome === 'copied' ? `${noun} copied to clipboard` : outcome === 'failed' ? `Could not copy the ${label}` : ''}
      </span>
      {open && createPortal(
        <span ref={float} role="tooltip" className={styles.float}><span className={styles.bubble}>{address}</span></span>,
        document.body,
      )}
    </span>
  );
}

function Icon({ outcome }: { outcome: Outcome }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {outcome === 'copied' ? <path d="M2.5 7.5 5.5 10.5 11.5 3.5" />
        : outcome === 'failed' ? <path d="M3.5 3.5 10.5 10.5M10.5 3.5 3.5 10.5" />
          : <><rect x="4.75" y="4.75" width="7.5" height="7.5" rx="1.5" /><path d="M2.25 9.25h-.5v-6a1.5 1.5 0 0 1 1.5-1.5h6v.5" /></>}
    </svg>
  );
}
