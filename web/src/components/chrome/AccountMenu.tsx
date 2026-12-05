import { Button } from '../ui/Button';
import { useAuth } from '../../auth/AuthContext';

/** Signed-in email + Sign out. Replaces the wallet ConnectButton in the app chrome. */
export function AccountMenu() {
  const { account, logout } = useAuth();
  if (!account) return null;
  return (
    <div className="account-menu">
      <span className="account-menu-email" title={account.email}>{account.email}</span>
      <Button variant="ghost" size="sm" onClick={() => { void logout(); }}>Sign out</Button>
    </div>
  );
}
