import { cloneElement, useEffect, type ReactElement } from 'react';
import { render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createAppQueryClient } from '../../api/queryClient';
import { EntityProvider, useEntityCtx } from '../../app/EntityContext';

/** Selects `id` as the current company on mount and prints the selection, so tests can see it cleared. */
function Seed({ id, name }: { id: string; name: string }) {
  const { entity, setEntity } = useEntityCtx();
  useEffect(() => {
    setEntity({ id, displayName: name, chainObjectId: null, capObjectId: null, originalPackageId: null });
  }, [id, name, setEntity]);
  return <output aria-label="selected">{entity ? entity.id : 'none'}</output>;
}

export function renderSettings(ui: ReactElement, selectedId = 'e1', displayName = 'Acme') {
  const qc = createAppQueryClient({ retry: false });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const tree = () => (
    <QueryClientProvider client={qc}>
      <EntityProvider><Seed id={selectedId} name={displayName} />{cloneElement(ui)}</EntityProvider>
    </QueryClientProvider>
  );
  const { container, rerender } = render(tree());
  return { qc, invalidate, container, rerender: () => rerender(tree()) };
}
