export interface AuthConfig {
  googleClientId: string;
  enokiSecretKey: string;
  webOrigins: string[];
  demoMemberEmails: string[];
}

function req(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (v === undefined || v === '') throw new Error(`missing required env: ${key}`);
  return v;
}

const csv = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter((s) => s !== '');

function isOrigin(o: string): boolean {
  try {
    const u = new URL(o);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === o;
  } catch {
    return false;
  }
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const googleClientId = req(env, 'GOOGLE_CLIENT_ID');
  const enokiSecretKey = req(env, 'ENOKI_SECRET_KEY');
  const webOrigins = csv(req(env, 'WEB_ORIGINS'));
  if (webOrigins.length === 0) throw new Error('WEB_ORIGINS must list at least one origin');
  for (const o of webOrigins) if (!isOrigin(o)) throw new Error(`invalid WEB_ORIGINS entry: ${o}`);
  return { googleClientId, enokiSecretKey, webOrigins, demoMemberEmails: csv(env['DEMO_MEMBER_EMAILS'] ?? '').map((e) => e.toLowerCase()) };
}
