import { Link } from 'react-router-dom';
import { Mascot } from './Mascot';
import { EntitySwitcher } from './EntitySwitcher';
import { PeriodSwitcher } from './PeriodSwitcher';
import { useEntityCtx } from '../../app/EntityContext';
import { NavDrawer } from './NavDrawer';
import { AccountMenu } from './AccountMenu';
import { PendingApprovals } from './PendingApprovals';

// All layout, colour and type live in base.css .topbar* so the mobile reflow
// is a clean media query rather than an !important fight with inline styles.
export function TopBar() {
  const { entity } = useEntityCtx();
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <NavDrawer />
        <Link className="topbar-brand" to="/" style={{ textDecoration: 'none' }}>
          <Mascot pose="sailing" size={32} />
          <span className="topbar-brand-name">TallyMarina</span>
        </Link>
        <div className="topbar-context">
          <EntitySwitcher />
          {/* Keyed by company: an open list and the last announcement belong to one. */}
          <PeriodSwitcher key={entity?.id ?? ''} />
        </div>
        <PendingApprovals />
        <div className="wallet-slot topbar-wallet">
          <AccountMenu />
        </div>
      </div>
    </header>
  );
}
