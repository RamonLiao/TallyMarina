import { Button } from '../ui/Button';
import { useAuth } from '../../auth/AuthContext';

/** Signed-in email + Sign out. Replaces the wallet ConnectButton in the app chrome. */
export function AccountMenu() {
  const { account, logout } = useAuth();
  if (!account) return null;
  return (
    <div className="account-menu">
      <span className="account-menu-email" title={account.email}>{account.email}</span>
      {/* The email is hidden at some widths (base.css): the button still says whose session it ends. */}
      <Button variant="ghost" size="sm" title={account.email} onClick={() => { void logout(); }}>Sign out</Button>
    </div>
  );
}
