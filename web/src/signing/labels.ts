import type { CredentialDTO } from '../api/types';

export const KIND_LABEL: Record<CredentialDTO['kind'], string> = { zklogin: 'Google sign-in', wallet: 'External wallet' };

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** `Google sign-in · 0xcf0f…c60a` — the one way a signing credential is named on every surface. */
export const credentialLabel = (c: Pick<CredentialDTO, 'kind' | 'address'>) => `${KIND_LABEL[c.kind]} · ${shortAddress(c.address)}`;
