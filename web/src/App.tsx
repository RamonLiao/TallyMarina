import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useEntities } from './api/hooks';
import { CreateCompany } from './app/CreateCompany';
import { EntityProvider, useEntityCtx } from './app/EntityContext';
import { WorkspaceProvider, useWorkspace } from './app/WorkspaceContext';
import { WORKSPACES } from './app/workspaces';
import { useCloseCockpit } from './data/useCloseCockpit';
import { AppBackground } from './components/chrome/AppBackground';
import { TopBar } from './components/chrome/TopBar';
import { WorkspaceHeader, focusTitle } from './components/chrome/WorkspaceHeader';
import { SideNav } from './components/chrome/SideNav';
import { StepRail } from './components/chrome/StepRail';
import { EmptyState } from './components/chrome/EmptyState';
import { GuardrailBanner } from './components/data/GuardrailBanner';
import { IngestStep } from './steps/IngestStep';
import { ClassifyStep } from './steps/ClassifyStep';
import { ReviewStep } from './steps/ReviewStep';
import { JournalStep } from './steps/JournalStep';
import { AnchorStep } from './steps/AnchorStep';
import { ExceptionsWorkspace } from './workspaces/ExceptionsWorkspace';
import { AuditWorkspace } from './workspaces/AuditWorkspace';
import { ReconciliationWorkspace } from './workspaces/ReconciliationWorkspace';
import { CloseCockpit } from './workspaces/close/CloseCockpit';
import { ExportWorkspace } from './workspaces/export/ExportWorkspace';
import { PolicyWorkspace } from './workspaces/policy/PolicyWorkspace';
import { OnboardingWorkspace } from './workspaces/onboarding/OnboardingWorkspace';
import { ReportsWorkspace } from './workspaces/reports/ReportsWorkspace';
import { SettingsWorkspace } from './workspaces/settings/SettingsWorkspace';
import { ActionSignerBridge } from './auth/ActionSignerBridge';
import { SigningCredentialProvider } from './signing/SigningCredentialContext';

function CloseWorkspace() {
  const { step, entity, periodId } = useEntityCtx();
  // Same cockpit data CloseCockpit fetches — re-read here so AnchorStep's Freeze CTA
  // can reflect anchorStaleness (§W-F2) without prop-drilling through CloseCockpit.
  const { data: cockpit } = useCloseCockpit(entity?.id ?? null, periodId);
  // The flow is collapsed by default; going to the anchor step from elsewhere (the pending-approvals list) opens it.
  const [flowOpen, setFlowOpen] = useState(step === 'anchor');
  useEffect(() => { if (step === 'anchor') setFlowOpen(true); }, [step]);
  return (
    <>
      <CloseCockpit entityId={entity?.id ?? ''} />
      {/* StepRail + steps are now SECONDARY — the cockpit is the primary landing. */}
      <details
        className="close-steps-secondary"
        style={{ marginTop: 'var(--space-6)' }}
        open={flowOpen}
        onToggle={(ev) => setFlowOpen((ev.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>Step-by-step close flow</summary>
        <StepRail current={step} />
        <section data-step={step}>
          {step === 'ingest' && <IngestStep />}
          {step === 'classify' && <ClassifyStep />}
          {step === 'review' && <ReviewStep />}
          {step === 'journal' && <JournalStep />}
          {step === 'anchor' && <AnchorStep anchorStaleness={cockpit?.anchorStaleness} />}
        </section>
      </details>
    </>
  );
}

function Workspace() {
  const { activeWorkspace } = useWorkspace();
  const { entity, periodId, period, periods, rollups, activePeriodId, setPeriodId } = useEntityCtx();
  if (activeWorkspace === 'close') return <CloseWorkspace />;
  if (activeWorkspace === 'exceptions') return <ExceptionsWorkspace />;
  if (activeWorkspace === 'audit') return <AuditWorkspace />;
  if (activeWorkspace === 'reconciliation') return <ReconciliationWorkspace entityId={entity?.id ?? ''} periodId={periodId} period={period} activePeriodId={activePeriodId} />;
  if (activeWorkspace === 'export') return <ExportWorkspace entityId={entity?.id ?? ''} />;
  if (activeWorkspace === 'policy') return <PolicyWorkspace />;
  if (activeWorkspace === 'onboarding') return <OnboardingWorkspace />;
  if (activeWorkspace === 'settings') return <SettingsWorkspace />;
  if (activeWorkspace === 'reports') return <ReportsWorkspace entityId={entity?.id ?? ''} periodId={periodId} period={period} periods={periods} rollups={rollups} onPickMonth={setPeriodId} />;
  const meta = WORKSPACES.find((w) => w.id === activeWorkspace);
  return (
    <EmptyState
      title={`${meta?.label ?? 'Workspace'} — coming soon`}
      body="此工作面尚未啟用。目前 demo 的可操作流程在 Close workspace。"
    />
  );
}

/**
 * A workspace is remounted when the company or the month changes, so nothing half-filled, selected or loaded carries
 * over. Settings holds nothing that belongs to a month, and a remount would wipe its saved message.
 */
function WorkspaceContent() {
  const { activeWorkspace } = useWorkspace();
  const { entity, periodId } = useEntityCtx();
  const key = activeWorkspace === 'settings' ? entity!.id : `${entity!.id}|${periodId}`;
  return <Fragment key={key}><Workspace /></Fragment>;
}

/** No workspace, Settings included, and no request naming a month, until the company's month list is known. */
function PeriodGate({ children }: { children: ReactNode }) {
  const { periodId, periodsFailed, periodsFetching, refetchPeriods } = useEntityCtx();
  const retried = useRef(false);
  useEffect(() => {
    if (!periodId || !retried.current) return;
    retried.current = false;
    focusTitle(); // the button that was pressed is gone
  }, [periodId]);

  if (periodId) return <>{children}</>;
  if (!periodsFailed) return <p className="font-body" role="status">Loading accounting months…</p>;
  return (
    <div role="alert" className="font-body">
      <p>Could not load the accounting months.</p>
      <button type="button" className="btn-primary" disabled={periodsFetching} onClick={() => { retried.current = true; void refetchPeriods(); }}>
        {periodsFetching ? 'Trying again…' : 'Try again'}
      </button>
    </div>
  );
}

/**
 * Decides what the signed-in person sees before any workspace: the company list loading, a failed
 * load, no company yet (create one), several companies and none picked, or the workspace itself.
 * Selection is only touched on a settled list, so a refetch in flight cannot re-select a company
 * the user just left or deselect one they just created.
 */
function CompanyGate({ children }: { children: ReactNode }) {
  const { data: entities, isLoading, isFetching, refetch } = useEntities();
  const { entity, setEntity } = useEntityCtx();
  const qc = useQueryClient();

  useEffect(() => {
    if (!entities || isFetching) return;
    if (entity && !entities.some((e) => e.id === entity.id)) {
      // Access to the company is gone: drop it and everything cached under its id.
      setEntity(null);
      qc.removeQueries({ predicate: (q) => q.queryKey.includes(entity.id) });
      return;
    }
    if (!entity && entities.length === 1) setEntity(entities[0]!);
  }, [entities, isFetching, entity, setEntity, qc]);

  if (isLoading) return <p className="font-body" role="status">Loading…</p>;
  if (!entities) {
    return (
      <>
        <h1 className="workspace-title">Your companies</h1>
        <div role="alert" className="font-body">
          <p>Could not load your companies.</p>
          <button type="button" className="btn-primary" onClick={() => { void refetch(); }}>Retry</button>
        </div>
      </>
    );
  }
  if (entity) return <><WorkspaceHeader /><PeriodGate key={entity.id}>{children}</PeriodGate></>;
  if (entities.length === 0) return <CreateCompany />;
  if (entities.length > 1) return <EmptyState title="Select a company" body="Choose a company from the switcher above." headingLevel={1} />;
  return null; // exactly one company: the effect above is selecting it
}

function Shell() {
  return (
    <>
      <TopBar />
      {/* Full-width governance strip — directly under TopBar so the AI "leash" is never
          buried below the sidebar on mobile and stays prominent on desktop (spec §8.5). */}
      <div
        style={{
          maxWidth: 1200,
          margin: '0 auto',
          padding: 'var(--space-3) clamp(16px, 4vw, 48px) 0',
        }}
      >
        <GuardrailBanner />
      </div>
      <div className="shell-body" style={{ display: 'flex', maxWidth: 1200, margin: '0 auto', alignItems: 'flex-start' }}>
        <aside
          className="shell-sidenav"
          style={{
            position: 'sticky',
            top: 'var(--space-4)',
            alignSelf: 'flex-start',
            // Constrain to the viewport and own the overflow so a long content
            // column can't make the rail extend off-screen / peek past the chrome.
            maxHeight: 'calc(100vh - var(--space-8))',
            overflowY: 'auto',
          }}
        >
          <SideNav />
        </aside>
        <main
          aria-label="TallyMarina"
          style={{ flex: 1, minWidth: 0, padding: 'var(--space-4) clamp(16px, 4vw, 48px) var(--space-10)' }}
        >
          <CompanyGate><WorkspaceContent /></CompanyGate>
        </main>
      </div>
    </>
  );
}

export default function App() {
  return (
    <EntityProvider>
      <SigningCredentialProvider>
        <ActionSignerBridge />
        {/* NOTE: workspace state is intentionally NON-URL (Context, not routes).
            Browser back from /app returns to the "/" landing and unmounts these
            providers — that's by design, not a bug. */}
        <WorkspaceProvider>
          <AppBackground />
          <Shell />
        </WorkspaceProvider>
      </SigningCredentialProvider>
    </EntityProvider>
  );
}
