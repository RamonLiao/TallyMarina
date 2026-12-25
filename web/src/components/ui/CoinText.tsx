/**
 * CoinText — a coin by its symbol, always with the shortened type beside or under it: two coins may share a
 * symbol, and one of them may be fake. Mascot-free (data surface safe).
 */
import { coinSymbol, shortCoinType } from '../../lib/shortId';
import { AddressText } from './AddressText';
import styles from './CoinText.module.css';

export function CoinText({ coinType, symbol = coinSymbol(coinType) }: { coinType: string; symbol?: string }) {
  return (
    <span className={styles.coin}>
      {/* A value that is not a coin type has no symbol: show it once, shortened. */}
      {symbol !== coinType && <span className={styles.symbol}>{symbol}</span>}
      <span className={styles.type}>
        <AddressText address={coinType} label="coin type" short={shortCoinType(coinType)} />
      </span>
    </span>
  );
}
