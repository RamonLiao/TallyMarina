import { useCallback } from 'react';
import { useWorkspace } from './WorkspaceContext';
import type { WorkspaceId } from './workspaces';

const MAX_FRAMES = 60; // ~1 s: long enough for a workspace to mount and its data to render, short enough to give up quietly

/**
 * Switch workspace, then bring one element of it into view and focus it. The element does not exist (or is not yet
 * visible) until the new workspace has rendered (and, for a proposal row, until the chain view has loaded), so it is
 * looked for, and focused, on each animation frame until focus sticks, for about a second. Nothing more is done if it
 * never works; the workspace switch still happened.
 * An element that is not focusable (a plain card or heading) gets `tabindex="-1"` so it can take focus without joining
 * the tab order.
 */
export function useGoTo(): (workspace: WorkspaceId, elementId: string, focusId?: string) => void {
  const { setWorkspace } = useWorkspace();
  return useCallback((workspace, elementId, focusId) => {
    setWorkspace(workspace);
    let frames = 0;
    const look = () => {
      const el = document.getElementById(elementId);
      const target = el && ((focusId ? document.getElementById(focusId) : null) ?? el.querySelector<HTMLElement>('h2') ?? el);
      if (el && target) {
        if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
        target.focus();
        // Focus can fail while the element is still hidden (a collapsed <details> that opens in an effect): keep trying.
        if (document.activeElement === target) { el.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); return; }
      }
      if (++frames < MAX_FRAMES) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, [setWorkspace]);
}
