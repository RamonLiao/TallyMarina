/** A full Fastify app wired with the fake chain/sponsor and a real default session, for the HTTP-level chain tests. */
import { openDb } from '../../src/store/db.js';
import { buildApp, type AppDeps } from '../../src/app.js';
import { attachDefaultSession, testDeps, type TestApp } from '../helpers/app.js';
import { makeFakeAuth } from '../helpers/auth.js';
import { chainCfg } from './chainHarness.js';
import { makeFakeChain, type FakeChain } from './fakeChain.js';

export async function buildChainApp(o: { sponsor?: AppDeps['sponsor'] | null } = {}): Promise<{ app: TestApp; fake: FakeChain }> {
  const auth = makeFakeAuth();
  const fake = makeFakeChain({ now: () => auth.now() });
  const deps = testDeps({
    db: openDb(':memory:'), auth, cfg: chainCfg(), chain: fake,
    ...(o.sponsor === null ? {} : { sponsor: o.sponsor ?? fake }),
  });
  const app = attachDefaultSession(buildApp(deps), deps);
  await app.ready();
  return { app, fake };
}

export async function createCompany(app: TestApp, displayName = 'Acme'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/entities', payload: { displayName } });
  if (res.statusCode !== 201) throw new Error(`createCompany failed: ${res.statusCode} ${res.body}`);
  return (res.json() as { entity: { id: string } }).entity.id;
}
