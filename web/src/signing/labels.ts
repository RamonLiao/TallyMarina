import type { CredentialDTO } from '../api/types';
import { shortAddress } from '../lib/shortId';

export { shortAddress };

export const KIND_LABEL: Record<CredentialDTO['kind'], string> = { zklogin: 'Google sign-in', wallet: 'External wallet' };

/** `Google sign-in · 0xcf0f…c60a` — the one way a signing credential is named on every surface. */
export const credentialLabel = (c: Pick<CredentialDTO, 'kind' | 'address'>) => `${KIND_LABEL[c.kind]} · ${shortAddress(c.address)}`;
