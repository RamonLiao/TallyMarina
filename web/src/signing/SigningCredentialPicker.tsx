import { useRef, useState } from 'react';
import { Button } from '../components/ui';
import { useGoTo } from '../app/useGoTo';
import { useSigningContext, useSigningCredential, type SigningCredential } from './SigningCredentialContext';
import '../workspaces/settings/settings.css';

/** One radio per credential of the account; choosing one applies at once (no Save). Shown only when there is a choice. */
export function SigningCredentialPicker({ onSelected }: { onSelected?(c: SigningCredential): void }) {
  const { available, credential, select } = useSigningCredential();
  if (available.length < 2) return null;
  return (
    <fieldset className="st-pick">
      <legend className="st-field-legend">Used for signing</legend>
      {available.map((c) => (
        <label key={c.address}>
          <input
            type="radio"
            name="signing-credential"
            checked={credential?.address === c.address}
            onChange={() => { select(c.address); onSelected?.(c); }}
          />
          <span>{c.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

const LINE: Record<'needsReauth' | 'none', string> = {
  needsReauth: 'Your Google sign-in has expired for signing.',
  none: 'There is no signing credential for this account.',
};

/**
 * The one restore action, worded identically wherever signing can be blocked. Renders nothing while the credential
 * can sign. `focusTarget` names the sign button of the surface; it gets focus after a restore that completed.
 */
export function SigningRestore({ focusTarget }: { focusTarget?(): HTMLElement | null | undefined }) {
  const { status, credential, restore, loaded } = useSigningContext();
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false); // set synchronously: two quick clicks must open one sign-in

  // Until this account's credentials are known (loading, or the read failed) there is nothing to restore.
  if (status === 'ready' || !loaded) return null;

  async function onRestore() {
    if (inFlight.current) return;
    inFlight.current = true;
    setRunning(true); setFailed(false);
    try {
      await restore();
      focusTarget?.()?.focus();
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setRunning(false);
    }
  }

  const line = status === 'walletNotAuthorized' ? `${credential?.label ?? 'The wallet'} is not connected in this browser.` : LINE[status];
  const action = status === 'walletNotAuthorized' ? 'Reconnect wallet' : 'Sign in with Google again';
  return (
    <>
      <div className="st-restore" role="status">
        <p className="st-note">{line}</p>
        <Button variant="ghost" size="sm" aria-disabled={running} onClick={() => { void onRestore(); }}>{running ? 'Opening…' : action}</Button>
      </div>
      {failed && <p className="st-error" role="alert">Sign-in was not completed. Nothing was signed.</p>}
    </>
  );
}

/** Which credential will sign, with the way to change it. Needs a WorkspaceProvider (Change opens Settings). */
export function SigningAsLine() {
  const { credential } = useSigningCredential();
  const goTo = useGoTo();
  if (!credential) return null;
  return (
    <p className="st-note">
      Signing with {credential.label}.{' '}
      <Button variant="ghost" size="sm" onClick={() => goTo('settings', 'signing-credentials')}>Change</Button>
    </p>
  );
}
