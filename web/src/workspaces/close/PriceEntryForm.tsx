// web/src/workspaces/close/PriceEntryForm.tsx — manual period-end price entry (Task 12, spec §7).
// The coin dropdown is LIMITED to the asset registry (an unregistered coin 400s at the API —
// ASSET_NOT_REGISTERED — so offering it would be a guaranteed dead end, same rationale as
// PolicyEditForm's disabled WAC option). Price is a fiat DECIMAL string: the client validates
// shape and sends the string untouched; the server owns decimal→minor conversion (no float ever).
import { useEffect, useState } from 'react';
import type { EntityAssetDTO, PeriodDTO } from '../../api/types';
import { postPrice } from '../../api/endpoints';
import { refreshOnMonthRefusal } from '../../data/cockpitSignal';
import { CoinText } from '../../components/ui/CoinText';
import { shortCoinType } from '../../lib/shortId';
import '../policy/policy.css';
import './close.css';

// Mirror of the server's PRICE_RE: plain decimal, at most 2 decimal places, no sign/exponent.
const PRICE_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

export function PriceEntryForm({
  entityId,
  period,
  assets,
  assetsError,
  onSaved,
}: {
  entityId: string;
  /** The month on screen: the date input is bounded to it. The server re-validates. */
  period?: PeriodDTO | null;
  assets: EntityAssetDTO[];
  assetsError?: string;
  onSaved: () => void;
}) {
  const [coinType, setCoinType] = useState('');
  const [asOf, setAsOf] = useState(period?.endDate ?? '');
  const [price, setPrice] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  // Default the dropdown to the first registered asset once the registry arrives.
  useEffect(() => {
    if (!coinType && assets.length > 0) setCoinType(assets[0]!.coinType);
  }, [assets, coinType]);

  const chosen = assets.find((a) => a.coinType === coinType);

  const submit = async () => {
    setSaved(false);
    setError(undefined);
    if (!coinType) { setError('Pick a registered asset — unregistered coins cannot be priced.'); return; }
    if (!asOf) { setError('As-of date is required.'); return; }
    const m = PRICE_RE.exec(price);
    if (!m) { setError('Price must be a plain decimal with at most 2 decimal places, e.g. 3.25'); return; }
    if (BigInt(m[1]!) === 0n && BigInt((m[2] ?? '').padEnd(2, '0') || '0') === 0n) {
      setError('Price must be greater than zero.'); return;
    }
    setSaving(true);
    try {
      // Send the decimal STRING as typed — the server converts to minor units (never a float here).
      await postPrice(entityId, { coinType, asOf, price });
      setSaved(true);
      setPrice('');
      onSaved();
    } catch (e) {
      refreshOnMonthRefusal(e, entityId);
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="reval-price-form policy-edit">
      <div className="policy-cluster-head">
        Enter period-end price{' '}
        <span className="policy-chip-deferred" title="Manual entry — fair-value hierarchy Level 2 (spec §5)">LEVEL_2 · manual</span>
      </div>
      {assetsError && <p className="policy-bad">asset registry unavailable: {assetsError}</p>}
      <label className="policy-field">
        <span className="policy-defrow-label">Asset</span>
        <select aria-label="price asset" value={coinType} onChange={(e) => setCoinType(e.target.value)}>
          {assets.map((a) => (
            <option key={a.coinType} value={a.coinType}>{a.symbol} — {shortCoinType(a.coinType)}</option>
          ))}
        </select>
      </label>
      {/* An option holds text only: the whole type is read and copied here, before a price is entered. */}
      {chosen && (
        <div className="policy-field reval-price-chosen">
          <span className="policy-defrow-label" aria-hidden="true" />
          <div><CoinText coinType={chosen.coinType} symbol={chosen.symbol} /></div>
        </div>
      )}
      <label className="policy-field">
        <span className="policy-defrow-label">As of (period cut-off)</span>
        <input
          type="date"
          aria-label="price as-of date"
          value={asOf}
          min={period?.startDate}
          max={period?.endDate}
          onChange={(e) => setAsOf(e.target.value)}
        />
      </label>
      <label className="policy-field">
        <span className="policy-defrow-label">Price (USD)</span>
        <input
          className="policy-coa-input"
          aria-label="price (USD)"
          inputMode="decimal"
          placeholder="e.g. 3.25"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
        />
      </label>
      <div className="policy-apply-row">
        <button
          type="button"
          className="export-retry-btn"
          disabled={saving}
          title={saving ? 'Save in progress…' : undefined}
          onClick={submit}
        >
          Save price
        </button>
      </div>
      {error && <p className="policy-bad">{error}</p>}
      {saved && <div className="policy-applied-badge">Price saved</div>}
    </div>
  );
}
