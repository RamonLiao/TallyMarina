/**
 * The ONE place the signing credential touches wallet-standard. Everything else in src/signing asks this file
 * "which wallet account owns this address" and "sign this with that account".
 *
 * NOT YET EXERCISED with a real Google session and a real external wallet (design §8 V1, V4). The mechanism is the
 * one the design assumes: pick the registered wallet that exposes the credential's address and call ITS
 * `sui:signPersonalMessage` / `sui:signTransaction` feature with ITS account, never dApp Kit's current account.
 * Unverified, and the reason this seam is isolated:
 *   - V4: that signing through a wallet's own feature leaves dApp Kit's current account untouched. The feature gets the
 *     wallet's own account object (converted from the UI-registry one exactly as dApp Kit does), not the UI handle.
 *   - V1: that Enoki's `signTransaction` (which rebuilds the Transaction) returns the bytes it was given;
 *     `signTransactionWith` therefore compares them and the caller refuses to use a signature over other bytes.
 */
import type { UiWallet, UiWalletAccount } from '@mysten/dapp-kit-core';
import { isEnokiWallet } from '@mysten/enoki';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64, normalizeSuiAddress } from '@mysten/sui/utils';
import { getWalletFeature } from '@wallet-standard/ui';
// Not a declared dependency of web: it is the package dApp Kit itself uses (dapp-kit-core depends on it), hoisted.
import { getWalletAccountForUiWalletAccount } from '@wallet-standard/ui-registry';

export interface WalletAccountRef { wallet: UiWallet; account: UiWalletAccount }

/** `zklogin` credentials live in an Enoki wallet, `wallet` credentials in any other one: a wallet of the other class never counts. */
export type CredentialKind = 'zklogin' | 'wallet';

/** The registered wallet account whose address is `address` and whose wallet is of the class `kind` expects; null when there is none. */
export function findAccountOwner(wallets: readonly UiWallet[], address: string, kind: CredentialKind): WalletAccountRef | null {
  const wanted = normalizeSuiAddress(address);
  for (const wallet of wallets) {
    if (isEnokiWallet(wallet) !== (kind === 'zklogin')) continue;
    const account = wallet.accounts.find((a) => normalizeSuiAddress(a.address) === wanted);
    if (account) return { wallet, account };
  }
  return null;
}

type WalletStandardAccount = ReturnType<typeof getWalletAccountForUiWalletAccount>;
type SignPersonalMessageFeature = { signPersonalMessage(i: { message: Uint8Array; account: WalletStandardAccount; chain: `${string}:${string}` }): Promise<{ signature: string }> };
type SignTransactionFeature = { signTransaction(i: { transaction: Transaction; account: WalletStandardAccount; chain: `${string}:${string}` }): Promise<{ bytes: string; signature: string }> };

export async function signPersonalMessageWith(ref: WalletAccountRef, message: Uint8Array, chain: `${string}:${string}`): Promise<{ signature: string }> {
  const feature = getWalletFeature(ref.wallet, 'sui:signPersonalMessage') as SignPersonalMessageFeature;
  const { signature } = await feature.signPersonalMessage({ message, account: getWalletAccountForUiWalletAccount(ref.account), chain });
  return { signature };
}

const sameBytes = (a: string, b: string) => {
  const x = fromBase64(a);
  const y = fromBase64(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/**
 * Signs the sponsored transaction `bytesB64` with the account. The wallet may rebuild the transaction; if the bytes
 * it signed are not byte-for-byte the ones it was given, this throws and returns no signature.
 */
export async function signTransactionWith(ref: WalletAccountRef, bytesB64: string, chain: `${string}:${string}`): Promise<{ signature: string }> {
  const feature = getWalletFeature(ref.wallet, 'sui:signTransaction') as SignTransactionFeature;
  const signed = await feature.signTransaction({ transaction: Transaction.from(bytesB64), account: getWalletAccountForUiWalletAccount(ref.account), chain });
  if (!sameBytes(signed.bytes, bytesB64)) {
    throw new Error('The wallet signed different bytes than the server issued, so the signature was discarded. Nothing was submitted.');
  }
  return { signature: signed.signature };
}
