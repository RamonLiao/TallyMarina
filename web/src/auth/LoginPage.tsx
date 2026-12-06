import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Mascot } from '../components/chrome/Mascot';
import { ApiClientError } from '../api/client';
import { enokiConfigured } from '../wallet/dapp-kit';
import { useAuth } from './AuthContext';

function describe(e: unknown): string {
  if (e instanceof ApiClientError) {
    if (e.code === 'NO_GOOGLE_WALLET') return 'Google sign-in is not available in this build.';
    if (e.code === 'NO_ID_TOKEN') return 'Google did not return an ID token. Try signing in again.';
  }
  return (e instanceof Error && e.message) || 'Sign-in failed.';
}

export function LoginPage() {
  const { status, login, logoutUnconfirmed } = useAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === 'authenticated') return <Navigate to="/app" replace />;
  if (status === 'loading') return null;

  async function onSignIn() {
    setPending(true);
    setError(null);
    try {
      await login();
    } catch (e) {
      setError(describe(e));
      setPending(false);
    }
  }

  return (
    <main className="auth-page">
      <Mascot pose="sailing" size={48} />
      <h1>TallyMarina</h1>
      {enokiConfigured ? (
        <Button variant="primary" onClick={onSignIn} disabled={pending}>Sign in with Google</Button>
      ) : (
        <p role="alert">
          Sign-in is not configured. Set VITE_ENOKI_API_KEY and VITE_GOOGLE_CLIENT_ID in web/.env and restart.
        </p>
      )}
      {logoutUnconfirmed && (
        <p role="alert">
          Sign-out could not be confirmed with the server. Close this browser window, or sign in and sign out again.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
