import { Link } from 'react-router-dom';

/**
 * Landing page of the Enoki OAuth popup. The opener window polls this page's URL and closes the
 * popup itself, so nothing is needed here beyond something to look at. Deliberately does not read
 * the URL: the ID token must not pass through our code on this page.
 */
export function AuthCallback() {
  return (
    <main className="auth-page">
      <p>Signing you in…</p>
      <p><Link to="/login">Back to sign in</Link></p>
    </main>
  );
}
