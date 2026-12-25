// A read that failed with nothing to show. An empty text is only ever shown after a successful answer.
import { Button } from '../ui/Button';

export function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div role="alert" className="font-body">
      <p>Could not load {what}.</p>
      <Button type="button" variant="ghost" size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}
