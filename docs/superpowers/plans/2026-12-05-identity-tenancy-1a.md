# 子專案 1a：帳號、登入、授權、公司與成員、記帳地址 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓沒有錢包的人用 Google 登入後建立公司、邀請同事、登記記帳地址，且所有 API 都依登入身分授權、簽核類動作附簽名。

**Architecture:** 後端新增一層授權（每條路由宣告存取類別，未宣告即拒絕啟動）與一層簽核（兩段式：先取聲明、再帶簽名重送），外部依賴（Google 驗證、Enoki 地址查詢、Sui 驗簽）全部經由注入的介面進來。前端用 Enoki 錢包完成 Google 登入並把 JWT 交給後端換 session cookie；簽核統一走一個 `signedFetchJson`。

**Tech Stack:** Fastify、better-sqlite3、`@mysten/sui` 2.19.0、`@mysten/enoki`（新增）、`jose`（新增）、`@fastify/cookie`（新增）；React 18、react-router-dom 6、`@mysten/dapp-kit-react` ^2、vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-05-identity-tenancy-1a-design.md`（以下稱「設計」）。上層：`tasks/spec.md` rev4。

## Global Constraints

- 禁止任何讀環境變數或旗標以略過登入、授權或簽名驗證的分支。測試與正式的差異只能來自測試程式注入的 `AuthDeps`。
- 前端不得自行把 JWT 或金鑰寫進 `localStorage`／`sessionStorage`。
- 非成員的回應必須與「該 id 不存在」的回應同 status、同 error code。未登入回 401 `UNAUTHENTICATED`。
- 錯誤回應維持既有信封 `{ error: { code, message } }`（`services/api/src/http/errors.ts`）。
- actor 欄位一律寫入 session 帳號的 email；request body 的 `actor` 一律忽略。
- 所有「放行」判斷用 allow-list；未知值預設拒絕。
- 既有測試不刪、不 skip；因加上授權而需調整者改為帶 session 執行。確需刪除者寫進設計的修訂紀錄。
- 每條新守衛的測試要先在拿掉該守衛時紅一次，且測試輸入必須是只有該守衛擋得住的輸入。紅過的證據（指令與輸出摘要）寫進該 task 的回報。
- 指令：型別檢查用根目錄 `npm run typecheck`（不是 `npx tsc --noEmit`）。API 全量測試本機需 `npm run test --workspace services/api -- --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`。開發中只跑受影響的測試檔，全量只在 Task 13 跑。
- 開工先實跑三套測試記下基線數量（上次紀錄：api 756、rules-engine 156、web 545）；收尾數量不得低於基線。
- git 只准 `git add <明確檔名>`；`.move` 檔零改動；金鑰只放本機 `.env`，不進版本庫、不寫進任何筆記。
- 動到 Enoki、zkLogin、dApp Kit 的 task（0、3、9）動手前先載入 `sui-dev-agents:sui-enoki` 與 `sui-dev-agents:sui-frontend` skill。
- Task 4 完成到 Task 11 完成之間，前端無法對後端運作（沒有登入畫面）。這是預期的中間狀態，全程在 feature branch 上進行。

## Review Focus

1. **email 大小寫與空白**：邀請 ` Alice@Corp.com `，Google 回 `alice@corp.com` → 應視為同一人。測試在 Task 7。
2. **session 還在但錢包沒連上**（重新整理後、或 zkLogin 證明過期）：按鎖帳應出現「請重新用 Google 登入後再試」，不是泛用錯誤，也不是無反應。測試在 Task 10。
3. **同一人兩個瀏覽器**：一邊登出不影響另一邊；被移除成員的所有 session 下一個請求都失效。測試在 Task 2、Task 4。
4. **取聲明與送出之間 body 不同**：鍵的順序不同、含中文與 emoji 的 `reasonNote` → 雜湊穩定、照常通過；內容真的改了 → 4xx。測試在 Task 6。
5. **地址輸入的變體**：大寫十六進位、前後空白、短寫 `0x2`、沒有 `0x`、超過 64 個十六進位字元 → 正規化後一致或一致拒絕；重複判定在正規化之後。測試在 Task 8。

---

### Task 0: 用真的金鑰驗證 V1–V6（丟棄式，需使用者配合）

**Files:**
- Create（repo 之外）：`$SPIKE/`（`SPIKE=$(mktemp -d)`）下的 `web/`（Vite 單頁）與 `verify.ts`（Node 腳本）
- Modify: `docs/superpowers/specs/2026-12-05-identity-tenancy-1a-design.md` §8（填結果欄）

**Interfaces:**
- Produces: 設計 §8 表格每列的實測結果；若 V1、V2 或 V6 失敗，Task 3、Task 9 改走該列的退路。

- [ ] **Step 1:** 在 `$SPIKE` 建 `.env.example`（鍵名：`VITE_GOOGLE_CLIENT_ID`、`VITE_ENOKI_API_KEY`、`ENOKI_SECRET_KEY`、`SUI_GRPC_URL`），請使用者複製成 `.env` 並填值；請使用者在 Google Console 的已授權重新導向 URI 加上 `http://localhost:5199/auth/callback`。
- [ ] **Step 2:** 寫 `$SPIKE/web`：用 `@mysten/enoki` 的 `registerEnokiWallets`（`providers.google = { clientId, redirectUrl: 'http://localhost:5199/auth/callback', extraParams: { scope: 'email' } }`、`network: 'testnet'`），頁面一個按鈕：連上 Google 錢包 → `getSession(wallet)` → 簽 personal message `spike-<timestamp>` → 把 `{ jwt, message, signature, address, maxEpoch, expiresAt }` POST 到 `http://localhost:5198/verify`。參考使用者已跑通的寫法（唯讀，不讀其 `.env`）：`/Users/ramonliao/Documents/Code/Project/Web3/Hackathon/2026_Tokyo_Builders_Arena_ONE_Samurai/DOHYO_Arena_Experiences/frontend/src/dapp-kit.ts:25-39`。
- [ ] **Step 3:** 寫 `$SPIKE/verify.ts`（port 5198）：收到後印出並寫入 `$SPIKE/result.json`——
  (a) JWT payload 的**鍵名清單**與 `email_verified` 的值（不印 email、sub 的值）；
  (b) `isValidPersonalMessageSignature(bytes, signature, { client: new SuiGrpcClient(...), address })` 的回傳值或例外訊息；
  (c) `new EnokiClient({ apiKey: ENOKI_SECRET_KEY }).getZkLogin({ jwt })` 的 `address === address`、`salt` 是否非空（不印 salt）；
  (d) `maxEpoch`、`expiresAt` 與目前 epoch 的差。
- [ ] **Step 4:** 請使用者開 `http://localhost:5199` 點一次登入；讀 `$SPIKE/result.json`。
  Expected: (a) 鍵名含 `email`、`email_verified` 且值為 true（V6）；(b) `true`（V1）；(c) 兩者皆真（V2 與搬離能力）；(d) 有數字（V3）。
- [ ] **Step 5:** (b) 若丟例外：改用 `SuiGraphQLClient` 當 `client` 重跑一次，記錄哪一種可行。
- [ ] **Step 6:** 把結果填進設計 §8（新增「實測結果」欄，含日期）；V4 記「未在本次驗證，證據以簽核紀錄為準」；V5 讀 Enoki Portal 的方案頁，記下用量上限或「未公開」。
- [ ] **Step 7:** 刪除 `$SPIKE`。Commit 設計文件的變更：`git add docs/superpowers/specs/2026-12-05-identity-tenancy-1a-design.md && git commit -m "docs(1a): record V1–V6 verification results"`。

---

### Task 1: 抽出 `buildApp` 工廠與來源檢查

**Files:**
- Create: `services/api/src/app.ts`、`services/api/test/app.origin.test.ts`
- Modify: `services/api/src/server.ts:34-45`、`services/api/src/http/routes.ts:76-88`（`RouteDeps`）、`services/api/test/helpers/app.ts:53`

**Interfaces:**
- Produces:
  - `export interface AppDeps extends RouteDeps { webOrigins: string[] }`
  - `export function buildApp(deps: AppDeps): FastifyInstance` — 建立 Fastify、掛 `@fastify/cookie`、來源與 CORS hook、`registerRoutes`。不 listen、不 seed。
  - `buildTestApp(...)` 簽名不變，內部改呼叫 `buildApp`，`webOrigins: ['http://localhost:5173']`。

- [ ] **Step 1: 寫失敗測試** `services/api/test/app.origin.test.ts`

```ts
it('reflects CORS only for a configured origin, with credentials', async () => {
  const ok = await app.inject({ method: 'GET', url: '/entities', headers: { origin: 'http://localhost:5173' } });
  expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  expect(ok.headers['access-control-allow-credentials']).toBe('true');
  const bad = await app.inject({ method: 'GET', url: '/entities', headers: { origin: 'http://localhost:9999' } });
  expect(bad.headers['access-control-allow-origin']).toBeUndefined();
});
it('rejects a state-changing request from a foreign origin', async () => {
  const r = await app.inject({ method: 'POST', url: `/entities/${TEST_ENTITY_ID}/ingest`, headers: { origin: 'https://evil.example' }, payload: {} });
  expect(r.statusCode).toBe(403);
  expect(r.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
});
it('allows a state-changing request with no Origin header (non-browser client)', async () => {
  const r = await app.inject({ method: 'POST', url: `/entities/${TEST_ENTITY_ID}/ingest`, payload: {} });
  expect(r.statusCode).not.toBe(403);
});
```

- [ ] **Step 2:** Run `npm run test --workspace services/api -- test/app.origin.test.ts`。Expected: FAIL（`access-control-allow-credentials` 未設、舊的 localhost 正則仍放行 9999）。
- [ ] **Step 3:** 實作 `buildApp`：把 `server.ts:34-45` 搬進 `app.ts`；CORS hook 改為只對 `deps.webOrigins` 內的 Origin 回 `access-control-allow-origin`（原值）、`access-control-allow-credentials: true`、`access-control-allow-headers: content-type,x-action-prepare,x-action-nonce,x-action-signature,x-action-address`、`access-control-allow-methods`（沿用現值）；方法不是 GET、HEAD、OPTIONS 且帶 Origin 且不在清單 → `ApiError(403, 'ORIGIN_NOT_ALLOWED', ...)`。`server.ts` 改為組裝依賴後呼叫 `buildApp`，`webOrigins` 暫時寫 `['http://localhost:5173']`（Task 3 改讀設定）。
- [ ] **Step 4:** Run 同上測試檔加 `test/onboardingRoute.test.ts`。Expected: PASS。
- [ ] **Step 5:** Commit：`git add services/api/src/app.ts services/api/src/server.ts services/api/src/http/routes.ts services/api/test/helpers/app.ts services/api/test/app.origin.test.ts services/api/package.json package-lock.json && git commit -m "refactor(api): extract buildApp factory; origin allow-list replaces localhost regex"`

---

### Task 2: 身分資料表、session、登入與憑證綁定端點

**Files:**
- Create: `services/api/src/auth/ports.ts`、`auth/session.ts`、`auth/statements.ts`、`store/authStore.ts`、`http/authRoutes.ts`、`services/api/test/helpers/auth.ts`、`test/auth.login.test.ts`、`test/auth.session.test.ts`、`test/auth.credentials.test.ts`
- Modify: `services/api/src/store/schema.sql`（檔尾新增）、`http/routes.ts`（`RouteDeps` 加 `auth: AuthDeps`；`registerRoutes` 內呼叫 `registerAuthRoutes`）、`test/helpers/app.ts`（注入 `makeFakeAuth()`）

**Interfaces:**
- Produces（`auth/ports.ts`）：

```ts
export interface IdentityClaims { provider: 'google'; subject: string; email: string }
export interface IdTokenVerifier { verify(jwt: string): Promise<IdentityClaims> }   // 無效 → throw ApiError(401,'INVALID_ID_TOKEN')
export interface ZkAddressResolver { resolve(jwt: string): Promise<string> }
export interface SignatureVerifier {
  isValid(message: Uint8Array, signature: string, address: string): Promise<boolean>; // 只有環境失敗才 throw
  schemeOf(signature: string): string;
}
export interface AuthDeps { idToken: IdTokenVerifier; zkAddress: ZkAddressResolver; signatures: SignatureVerifier; now: () => number }
```

- Produces（`auth/session.ts`）：`SESSION_COOKIE = 'sl_session'`、`SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000`、`SESSION_IDLE_MS = 12 * 3600_000`；`createSession(db, accountId, now): { token: string; expiresAt: number }`；`resolveSession(db, token, now): { accountId: string; email: string } | null`（命中時更新 last_seen）；`destroySession(db, token): void`。資料庫只存 `sha256(token)`。
- Produces（`auth/statements.ts`）：`buildLoginStatement(i: { nonce: string; expiresAt: number }): string`、`buildBindStatement(i: { email: string; address: string; nonce: string; expiresAt: number }): string`、`canonicalJson(v: unknown): string`（物件鍵遞迴排序）、`sha256Hex(s: string): string`。
- Produces（`store/authStore.ts`）：`findOrCreateAccount(db, claims, now): { id: string; email: string }`（先比 `(provider, subject)`；再比小寫 email，僅當該帳號尚無同一 provider 的登入身分時掛上，否則 `ApiError(409,'IDENTITY_CONFLICT')`）；`upsertCredential(db, c: { accountId: string; address: string; kind: 'zklogin' | 'wallet' }, now): void`（地址已是別的帳號的有效憑證 → `ApiError(409,'CREDENTIAL_IN_USE')`）；`hasActiveCredential(db, accountId, address): boolean`；`listCredentials(db, accountId)`；`revokeCredential(db, accountId, address, now): boolean`；`insertAuthChallenge(db, row)`；`getOpenAuthChallenge(db, nonce, now)`；`consumeAuthChallenge(db, nonce, now): boolean`。
- Produces（HTTP，皆 `{ error }` 信封）：
  - `POST /auth/login-challenge` → `{ nonce, statement, expiresAt }`
  - `POST /auth/login` body `{ jwt, nonce, signature }` → 200 `{ account: { id, email } }` 並設 cookie
  - `POST /auth/logout` → 204；`GET /auth/me` → `{ account, credentials: [{ address, kind, addedAt }] }`
  - `POST /auth/credentials/challenge` body `{ address }` → `{ nonce, statement, expiresAt }`；`POST /auth/credentials` body `{ address, nonce, signature }` → 201；`DELETE /auth/credentials/:address` → 204
- Produces（`test/helpers/auth.ts`）：`makeFakeAuth(): AuthDeps & { issueJwt(c: { sub: string; email: string; emailVerified?: boolean; address: string }): string }`（假驗證器：JWT 為 `fake.<base64url(JSON)>`；`signatures` 用真的 `@mysten/sui/verify`）；`makeTestSigner(): { address: string; sign(statement: string): Promise<string> }`（Ed25519）；`loginAs(app, o: { email: string; sub?: string }): Promise<{ cookie: string; accountId: string; signer: ReturnType<typeof makeTestSigner> }>`。

資料表（`schema.sql`）：

```sql
CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_identity (provider TEXT NOT NULL, subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES account(id), created_at TEXT NOT NULL, PRIMARY KEY (provider, subject));
CREATE TABLE IF NOT EXISTS credential (address TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES account(id),
  kind TEXT NOT NULL CHECK (kind IN ('zklogin','wallet')), added_at TEXT NOT NULL, revoked_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS credential_active_address ON credential(address) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES account(id),
  created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS auth_challenge (nonce TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('login','bind','action')),
  account_id TEXT, entity_id TEXT, action TEXT, target TEXT, body_sha256 TEXT, address TEXT,
  expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL);
```

聲明全文（固定字樣，換行為 `\n`）：

```
Sui Agentic Subledger — sign in
version: 1
nonce: <nonce>
expires: <ISO8601>
```

```
Sui Agentic Subledger — bind signing credential
version: 1
account: <email>
address: <address>
nonce: <nonce>
expires: <ISO8601>
```

- [ ] **Step 1: 寫失敗測試** `test/auth.login.test.ts`（用 `app.inject` 原始呼叫，不帶 cookie）

```ts
it('logs in with a valid token + challenge signature and sets an httpOnly session cookie', ...)
  // 200；set-cookie 含 'sl_session='、'HttpOnly'、'SameSite=Lax'；GET /auth/me 帶該 cookie → account.email === 'a@x.test'，credentials[0].kind === 'zklogin'
it.each([
  ['token rejected by the verifier', 'INVALID_ID_TOKEN'],        // fake.issueJwt({ emailVerified: false })
  ['signature by a different key than the token resolves to', 'INVALID_SIGNATURE'],
  ['nonce already used', 'CHALLENGE_INVALID'],
  ['nonce expired', 'CHALLENGE_INVALID'],                         // now() 往後撥 6 分鐘
  ['signature over a different statement', 'INVALID_SIGNATURE'],
])('rejects login: %s', ...)                                      // 皆 401、無 set-cookie、account 表列數不變
it('surfaces a verifier outage as 503, never as success or as invalid', ...) // signatures.isValid throws → 503 'SIGNATURE_VERIFY_UNAVAILABLE'
it('finds the same account on second login; links by email only an account that has no identity for that provider', ...)
it('409 IDENTITY_CONFLICT for a second subject of the same provider with the same verified email; nonce not consumed', ...)
it('rotates: a second login issues a different token and the first still works until logout', ...)
```

- [ ] **Step 2:** Run `npm run test --workspace services/api -- test/auth.login.test.ts`。Expected: FAIL（404 route not found）。
- [ ] **Step 3:** 實作 schema、`authStore`、`statements`、`session`、`makeFakeAuth`，以及 `POST /auth/login-challenge`、`POST /auth/login`。登入順序固定：`idToken.verify(jwt)` → `getOpenAuthChallenge(purpose 'login')` → `address = zkAddress.resolve(jwt)` → `signatures.isValid(statementBytes, signature, address)` → 單一 `db.transaction` 內 `consumeAuthChallenge`（false → 401 `CHALLENGE_INVALID`）、`findOrCreateAccount`、`upsertCredential(kind 'zklogin')`、`createSession`。cookie：`HttpOnly; SameSite=Lax; Path=/`，`Secure` 當且僅當 `webOrigins` 全為 https。nonce 為 `randomBytes(16)` hex，TTL 5 分鐘。
- [ ] **Step 4:** Run 同上。Expected: PASS。
- [ ] **Step 5: 寫失敗測試** `test/auth.session.test.ts`

```ts
it('expires after 12h idle', ...)            // now() + SESSION_IDLE_MS + 1 → /auth/me 401 'UNAUTHENTICATED'
it('expires after 7d absolute even if active', ...)
it('logout kills only the presented session', ...)   // 同帳號兩個 session，登出 A，B 仍 200（Review Focus 3）
it('stores only a hash of the token', ...)           // SELECT id FROM session 不含 cookie 值
```

- [ ] **Step 6:** Run。Expected: FAIL。實作 `POST /auth/logout`、`GET /auth/me` 與一個讀 cookie 的 `getSessionFromRequest(req)` helper。Run。Expected: PASS。
- [ ] **Step 7: 寫失敗測試** `test/auth.credentials.test.ts`

```ts
it('binds a wallet credential after a signed bind statement', ...)       // 201；/auth/me 出現 kind 'wallet'
it('rejects binding an address that is another account\'s active credential', ...) // 409 'CREDENTIAL_IN_USE'
it('rejects a bind signature made by a different key than the claimed address', ...) // 401 'INVALID_SIGNATURE'
it('revoke removes it from /auth/me and frees the address for another account', ...)
```

- [ ] **Step 8:** Run。Expected: FAIL。實作三個 `/auth/credentials*` 端點。Run。Expected: PASS。
- [ ] **Step 9:** 守衛紅燈檢查：暫時拿掉 `ADDRESS_MISMATCH` 的比對 → 該案例轉紅；暫時把 `consumeAuthChallenge` 的回傳值忽略 → 「nonce already used」轉紅。還原後重跑綠。
- [ ] **Step 10:** Commit（列出本 task 所有新增與修改的檔名）：`git commit -m "feat(api): accounts, sessions, Google login and credential binding behind injected auth ports"`

---

### Task 3: 正式的三個外部介面實作與設定

**Files:**
- Create: `services/api/src/auth/adapters/idToken.ts`、`adapters/enokiAddress.ts`、`adapters/suiSignature.ts`、`auth/config.ts`、`test/auth.adapters.idToken.test.ts`、`test/auth.adapters.suiSignature.test.ts`、`test/auth.config.test.ts`
- Modify: `services/api/src/server.ts`、`services/api/.env.example`、`services/api/package.json`

**Interfaces:**
- Consumes: Task 0 的結果（V1 決定 `makeSuiSignatureVerifier` 收哪種 client）。
- Produces:
  - `makeIdTokenVerifier(o: { issuers: string[]; audience: string; jwks: JWTVerifyGetKey }): IdTokenVerifier`；`makeGoogleIdTokenVerifier(clientId: string): IdTokenVerifier`（issuers `['https://accounts.google.com','accounts.google.com']`、JWKS `https://www.googleapis.com/oauth2/v3/certs`）
  - `makeEnokiAddressResolver(secretKey: string): ZkAddressResolver`
  - `makeSuiSignatureVerifier(client?: ClientWithCoreApi): SignatureVerifier`（不給 client 時，需要查鏈的簽名種類會 throw，即視為環境失敗）
  - `loadAuthConfig(env): { googleClientId: string; enokiSecretKey: string; webOrigins: string[]; demoMemberEmails: string[] }`（環境變數 `GOOGLE_CLIENT_ID`、`ENOKI_SECRET_KEY`、`WEB_ORIGINS` 必填，逗號分隔；`DEMO_MEMBER_EMAILS` 選填）

- [ ] **Step 1: 寫失敗測試** `test/auth.adapters.idToken.test.ts`（用 `jose` 產一把本機 RSA 金鑰與 `createLocalJWKSet`）

```ts
it('accepts a well-formed token and returns provider/subject/lower-cased email', ...)
it.each([
  ['wrong audience'], ['wrong issuer'], ['expired'], ['signed by another key'],
  ['email_verified false'], ['email claim missing'], ['email_verified claim missing'],   // C7、C15
])('rejects: %s', ...)   // 皆 throw ApiError，statusCode 401，code 'INVALID_ID_TOKEN'
```

- [ ] **Step 2:** Run。Expected: FAIL（模組不存在）。實作 `idToken.ts`（`jose` 的 `jwtVerify`）。Run。Expected: PASS。
- [ ] **Step 3: 寫失敗測試** `test/auth.adapters.suiSignature.test.ts`

```ts
it('true for an Ed25519 personal-message signature by the claimed address', ...)
it('false when one byte of the signature is flipped', ...)
it('false when the address is another key\'s', ...)
it('false for a malformed signature string', ...)                 // 不 throw
it('throws when the chain client fails during a zkLogin check', ...) // 傳入會 reject 的假 client 與一個 zkLogin 形狀的簽名 fixture
it('schemeOf reports ED25519 for an Ed25519 signature', ...)
```

- [ ] **Step 4:** Run。Expected: FAIL。實作：`isValid` 用 `isValidPersonalMessageSignature(message, signature, { client, address })`；`schemeOf` 用 `parseSerializedSignature(signature).signatureScheme`。Run。Expected: PASS。
- [ ] **Step 5:** 寫 `test/auth.config.test.ts`：缺任一必填 → throw `missing required env: <KEY>`；`WEB_ORIGINS=' https://a.example , http://localhost:5173 '` → 兩個去空白的值；空字串項目被丟棄後若為空陣列 → throw。Run FAIL → 實作 `loadAuthConfig` 與 `enokiAddress.ts`（`new EnokiClient({ apiKey }).getZkLogin({ jwt })` 取 `address`）→ Run PASS。
- [ ] **Step 6:** `server.ts` 改為 `loadAuthConfig()` 後組出真的 `AuthDeps` 與 `webOrigins` 傳給 `buildApp`。`.env.example` 加四個鍵名（值留空）。
- [ ] **Step 7:** Run `npm run typecheck`。Expected: 0 errors。Commit：`git commit -m "feat(api): Google id-token, Enoki address and Sui signature adapters; auth config"`

---

### Task 4: 授權層——每條路由宣告存取類別，未宣告拒絕啟動

**Files:**
- Create: `services/api/src/http/access.ts`、`services/api/src/store/tenancyStore.ts`（本 task 只含 membership 部分）、`test/access.sweep.test.ts`、`test/access.crossTenant.test.ts`
- Modify: `services/api/src/store/schema.sql`、`http/routes.ts`（全部 44 條路由加 `config.access`；`:306-308`、`:505-528`、`:657`、`:1501-1518`）、`http/authRoutes.ts`（加 `config.access`）、`test/helpers/app.ts`、`test/helpers.ts:14`（`seedEntity`）、直接呼叫 `registerRoutes` 的 17 個測試檔

**Interfaces:**
- Produces（`http/access.ts`）：

```ts
export type EntityResolution = { entityId: string | null; notFound: () => ApiError };
export type EntityResolver = (req: FastifyRequest, db: Db) => EntityResolution;
export type Access = { kind: 'public' } | { kind: 'account' } | { kind: 'entity'; from: EntityResolver };
export const publicAccess: Access; export const accountAccess: Access;
export function entityAccess(from: EntityResolver): Access;
export function fromParam(name: string): EntityResolver;          // 路徑上的公司代號
export function fromQuery(name: string): EntityResolver;          // 缺值 → ApiError(400,'VALIDATION')
export function fromBody(name: string): EntityResolver;
export function fromEventParam(name: string): EntityResolver;     // getEvent(db,id)?.entityId
export function fromExceptionParam(name: string): EntityResolver; // 解析 `category:eventId` 後同上
export function fromProposalParam(name: string): EntityResolver;  // getProposal(db,Number(id))?.entityId
export function installAccessControl(app: FastifyInstance, deps: { db: Db; auth: AuthDeps }): void;
```

  - `installAccessControl` 掛一個 `onRoute` hook：`routeOptions.config?.access` 缺少時 throw `Error('route <METHOD> <url> has no access declaration')`（HEAD 與 `OPTIONS /*` 例外），以及一個 `preHandler`：public 放行；其餘先解 session（無 → 401 `UNAUTHENTICATED`）並設 `req.auth = { accountId, email }`；entity 類再呼叫 resolver，`entityId` 為 null 或非成員 → throw `notFound()`，否則設 `req.entityId`。
  - 各 resolver 的 `notFound()` 必須與該路由 handler 對不存在 id 丟出的錯誤同 status、同 code（`fromParam` → `ENTITY_NOT_FOUND`；事件、例外、提案類沿用 handler 現有的錯誤，實作時讀 `requireEvent` 與 `routes.ts:1211`、`:1281`）。
- Produces（`store/tenancyStore.ts`）：`isMember(db, entityId, accountId): boolean`；`addMember(db, entityId, accountId, now): void`；`listEntitiesForAccount(db, accountId): EntityRow[]`。
- Produces（測試 helper）：`buildTestApp` 回傳的 app 多出 `session: { cookie; accountId; email; signer }`（預設帳號 `test@example.com`，已是 `TEST_ENTITY_ID` 成員）與 `rawInject`（原始 `inject`）；`app.inject` 被包裝為自動帶上該 cookie。`seedEntity` 自動把預設帳號加為新公司成員。另提供 `addTestMember(db, entityId, accountId)` 與 `testDeps(): AppDeps`（`buildTestApp` 內部用的同一組依賴，供需要自建 app 的測試使用）。
- 路由變更：
  - `POST /recon-breaks/:breakId/disposition` → `POST /entities/:id/recon-breaks/:breakId/disposition`；刪除 `requireEntityForWallet`（`routes.ts:218`）。
  - `POST /onboarding/challenge`、`/onboarding/verify` → `POST /entities/:id/onboarding/challenge`、`/verify`，使用路徑上的公司。
  - `GET /policy/active` 的 `entity` query 改為必填（缺 → 400 `VALIDATION`），移除 `cfg.entityId` fallback（`routes.ts:307`）。
  - `GET /entities` 改回 `listEntitiesForAccount(req.auth.accountId)`。

資料表：`CREATE TABLE IF NOT EXISTS membership (entity_id TEXT NOT NULL REFERENCES entities(id), account_id TEXT NOT NULL REFERENCES account(id), joined_at TEXT NOT NULL, PRIMARY KEY (entity_id, account_id));`

各路由的宣告：`/auth/login-challenge`、`/auth/login` 為 public；`/auth/logout`、`/auth/me`、`/auth/credentials*`、`GET /entities` 為 account；路徑含 `/entities/:id` 或 `/onboarding/:id` 者 `entityAccess(fromParam('id'))`；`/events/:id/classify` 用 `fromEventParam('id')`；`/reviews/:eventId/*` 用 `fromEventParam('eventId')`；`/exceptions/:exceptionId/disposition` 用 `fromExceptionParam('exceptionId')`；`/triage/proposals/:id/*` 用 `fromProposalParam('id')`；`GET /policy/active`、`/policy/history` 用 `fromQuery('entity')`；`PATCH /policy/policy-set`、`PUT /policy/coa-mapping` 用 `fromBody('entity')`。

- [ ] **Step 1: 寫失敗測試** `test/access.sweep.test.ts`

```ts
const PUBLIC = new Set(['POST /auth/login-challenge', 'POST /auth/login']);
it('every registered route except the public list answers 401 without a session', async () => {
  const routes = collectRoutes(app);                 // 於 buildTestApp 內用 onRoute 收集 { method, url }
  expect(routes.length).toBeGreaterThanOrEqual(44);
  for (const r of routes) {
    if (PUBLIC.has(`${r.method} ${r.url}`) || r.method === 'OPTIONS' || r.method === 'HEAD') continue;
    const res = await app.rawInject({ method: r.method, url: fillParams(r.url), payload: {} });
    expect([r.method, r.url, res.statusCode]).toEqual([r.method, r.url, 401]);
  }
});
it('refuses to start with a route that has no access declaration', async () => {
  const fresh = buildApp(testDeps());                 // 尚未 ready
  const attempt = async () => { fresh.get('/undeclared', async () => 'x'); await fresh.ready(); };
  await expect(attempt()).rejects.toThrow(/no access declaration/);
});
```

- [ ] **Step 2:** Run。Expected: FAIL（多數路由回 200／404，不是 401）。
- [ ] **Step 3:** 實作 `access.ts`、membership 表與 store、為全部路由加 `config.access`、四項路由變更、測試 helper 的包裝與預設成員。
- [ ] **Step 4:** Run `test/access.sweep.test.ts`。Expected: PASS。
- [ ] **Step 5: 寫失敗測試** `test/access.crossTenant.test.ts`

```ts
// A 是公司 EA 的成員；B 是公司 EB 的成員；EB 有一筆事件、一筆待審例外、一筆 triage 提案、一筆對帳差異。
it.each(ENTITY_SCOPED_ROUTES_FOR(EB))('A gets the not-found response on B\'s %s', async (method, url, body) => {
  const asStranger = await app.rawInject({ method, url, payload: body, headers: { cookie: A.cookie } });
  const missing = await app.rawInject({ method, url: withUnknownId(url), payload: body, headers: { cookie: B.cookie } });
  expect(asStranger.statusCode).toBe(404);
  expect(asStranger.json().error.code).toBe(missing.json().error.code);
});
it('B\'s data is unchanged after A\'s attempts', ...)       // 比對 EB 的 events、journal、dispositions、proposals 列數與內容雜湊
it('GET /entities lists only the caller\'s companies', ...)
it('a removed member\'s every session is refused on the next request', ...)   // 兩個 session，DELETE membership 列後皆 404（Review Focus 3）
```

  `ENTITY_SCOPED_ROUTES_FOR` 必須涵蓋每一種 resolver 至少一條寫入路由與一條讀取路由，含 `/events/:id/classify`、`/reviews/:eventId/decide`、`/exceptions/:exceptionId/disposition`、`/triage/proposals/:id/accept`、`/entities/:id/recon-breaks/:breakId/disposition`、`/policy/policy-set`。

- [ ] **Step 6:** Run。Expected: PASS（若 FAIL，修 resolver 或宣告）。
- [ ] **Step 7:** 把直接呼叫 `registerRoutes` 的 17 個測試檔改為透過 `buildApp` 與預設 session（`grep -rl registerRoutes services/api/test --include='*.test.ts'` 取得清單）。Run 這 17 檔加上所有用到 `buildTestApp` 的檔。Expected: PASS，測試數不少於改動前。
- [ ] **Step 8:** 守衛紅燈檢查：(a) 把 `fromEventParam` 的成員檢查暫時改成只檢查事件存在 → cross-tenant 的 `/reviews/:eventId/decide` 轉紅；(b) 拿掉 `onRoute` 的 throw → sweep 第二個測試轉紅。還原後重跑綠。
- [ ] **Step 9:** Commit：`git commit -m "feat(api): default-deny route access declarations, membership checks, entity-scoped recon-break and onboarding routes"`

---

### Task 5: actor 一律取自 session

**Files:**
- Create: `services/api/test/actor.fromSession.test.ts`
- Modify: `services/api/src/http/routes.ts:73`（`ASSET_ACTOR`）、`:1146`（`LOCKED_BY`）、`:1229`、`:1531`（`decidedBy`）、`:323`、`:343`、`:412`、`:419`（政策路由的 body actor）、`:1193`（reopen 的 `requestedBy`／`approvedBy`）、`:1268-1348`（triage 寫入）、`:505-528`（attestation 的 `initiated_by`）

**Interfaces:**
- Consumes: `req.auth.email`（Task 4）。
- Produces: 上列每個落庫的 actor 欄位等於發出請求的 session 的 email。`services/api/src/onboarding/constants.ts:2-3` 的常數只留給 seed 使用。

- [ ] **Step 1: 寫失敗測試** `test/actor.fromSession.test.ts`

```ts
it.each([
  ['asset register',        'POST',  `/entities/${E}/assets`,                 { ...validAsset, decidedBy: 'mallory' }, readAssetDecidedBy],
  ['period lock',           'POST',  `/entities/${E}/period/lock`,            { periodId: P, lockedBy: 'mallory' },    readLockedBy],
  ['period reopen',         'POST',  `/entities/${E}/period/reopen`,          { ...validReopen, requestedBy: 'mallory', approvedBy: 'mallory' }, readReopenActors],
  ['exception disposition', 'POST',  `/exceptions/${X}/disposition`,          { ...validDisp, decidedBy: 'mallory' },  readExceptionDecidedBy],
  ['recon disposition',     'POST',  `/entities/${E}/recon-breaks/${B}/disposition`, { ...validDisp, decidedBy: 'mallory' }, readReconDecidedBy],
  ['policy patch',          'PATCH', '/policy/policy-set',                    { entity: E, actor: 'mallory', reason: 'r', changes },             readPolicyCreatedBy],
  ['coa mapping',           'PUT',   '/policy/coa-mapping',                   { entity: E, actor: 'mallory', reason: 'r', rules },               readCoaCreatedBy],
])('%s stores the session email, not the client-supplied actor', async (_n, method, url, body, read) => {
  const r = await app.inject({ method, url, payload: body });
  expect(r.statusCode).toBeLessThan(300);
  expect(read(app._db)).toEqual(expect.not.stringContaining('mallory'));
  expect(read(app._db)).toContain('test@example.com');
});
```

- [ ] **Step 2:** Run。Expected: FAIL（落庫為 `demo-controller` 或 `mallory`）。
- [ ] **Step 3:** 把上列常數與 body 取值改為 `req.auth!.email`。
- [ ] **Step 4:** Run 本檔與既有斷言 `demo-controller` 的測試（`grep -rl "demo-controller" services/api/test`），把期望值改為 `test@example.com`。Expected: PASS。
- [ ] **Step 5:** Commit：`git commit -m "fix(api): actor fields come from the session, client-supplied actors are ignored (S1)"`

---

### Task 6: 簽核——兩段式聲明、驗簽、與動作同交易落庫

**Files:**
- Create: `services/api/src/auth/actionSignature.ts`、`services/api/src/store/actionSignatureStore.ts`、`test/actionSignature.test.ts`
- Modify: `services/api/src/store/schema.sql`、`auth/statements.ts`、`http/routes.ts`（九條路由加 `config.signed` 並在寫入交易內呼叫 `commitActionSignature`）、`test/helpers/app.ts`（包裝的 `inject` 自動簽核）

**Interfaces:**
- Consumes: `AuthDeps.signatures`、`hasActiveCredential`、`insertAuthChallenge`／`getOpenAuthChallenge`／`consumeAuthChallenge`、`canonicalJson`、`sha256Hex`。
- Produces:
  - `export type SignedSpec = { action: string; target: (req: FastifyRequest) => string }`，放在路由的 `config.signed`。
  - `export function installActionSignatures(app, deps: { db: Db; auth: AuthDeps }): void` — 對有 `config.signed` 的路由掛 `preHandler`（在授權之後）。
  - `export function commitActionSignature(db: Db, req: FastifyRequest): void` — **必須在 handler 的寫入 `db.transaction` 內呼叫**；消耗 nonce（已消耗 → `ApiError(409,'ACTION_NONCE_USED')`）並寫入 `action_signature`。
  - `buildActionStatement(i: { entityId; action; target; bodySha256; nonce; expiresAt }): string`。
- 協定（請求標頭）：
  - 帶 `x-action-prepare: 1`、無簽名 → 不執行動作，回 200 `{ nonce, statement, expiresAt }`，並存一筆 `purpose 'action'` 的挑戰（綁 account、entity、action、target、`body_sha256 = sha256Hex(canonicalJson(req.body ?? {}))`）。
  - 無 prepare、無簽名 → 401 `ACTION_SIGNATURE_REQUIRED`。
  - 帶 `x-action-nonce`、`x-action-signature`、`x-action-address` → 取挑戰（不論是否已消耗）：找不到、已過期，或 account、entity、action、target、body 雜湊任一不符 → 400 `ACTION_CHALLENGE_MISMATCH`；已消耗 → 409 `ACTION_NONCE_USED`；`x-action-address` 不是此帳號的有效憑證 → 403 `CREDENTIAL_NOT_BOUND`；`isValid` 為 false → 401 `INVALID_SIGNATURE`；throw → 503 `SIGNATURE_VERIFY_UNAVAILABLE`；通過則把證明掛在 `req` 上交給 handler。
  - 一個 `onSend` hook：有 `config.signed`、status < 300、且 `commitActionSignature` 未被呼叫 → 改回 500 `ACTION_SIGNATURE_NOT_COMMITTED` 並記 error log。

資料表：`CREATE TABLE IF NOT EXISTS action_signature (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id), account_id TEXT NOT NULL REFERENCES account(id), credential_address TEXT NOT NULL, scheme TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, statement TEXT NOT NULL, signature TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, verified_at INTEGER NOT NULL);`

聲明全文：

```
Sui Agentic Subledger — action approval
version: 1
entity: <entityId>
action: <action>
target: <target>
body-sha256: <hex>
nonce: <nonce>
expires: <ISO8601>
```

九條路由的 `action` 與 `target`：

| 路由 | action | target |
|---|---|---|
| `POST /reviews/:eventId/decide` | `review.decide` | `event:<eventId>` |
| `POST /entities/:id/period/lock` | `period.lock` | `period:<body.periodId>` |
| `POST /entities/:id/period/reopen` | `period.reopen` | `period:<body.periodId>` |
| `POST /exceptions/:exceptionId/disposition` | `exception.dispose` | `exception:<exceptionId>` |
| `POST /entities/:id/recon-breaks/:breakId/disposition` | `recon.dispose` | `recon:<breakId>` |
| `POST /triage/proposals/:id/accept` | `triage.accept` | `proposal:<id>` |
| `POST /triage/proposals/:id/reject` | `triage.reject` | `proposal:<id>` |
| `PATCH /policy/policy-set` | `policy.patch` | `policy-set` |
| `PUT /policy/coa-mapping` | `coa.put` | `coa-mapping` |

- [ ] **Step 1: 寫失敗測試** `test/actionSignature.test.ts`（對九個動作 `describe.each`，全用 `rawInject` 手動走兩段）

```ts
it('applies the action and records exactly one signature row when correctly signed', ...)
  // 2xx；action_signature 一列：account_id、credential_address、action、target、statement 與回傳的 statement 相同
it('401 ACTION_SIGNATURE_REQUIRED with no headers; the action is not applied', ...)
it('401 INVALID_SIGNATURE when one byte of the signature is flipped; not applied', ...)
it('403 CREDENTIAL_NOT_BOUND when signed by another account\'s credential; not applied', ...)
it('409 ACTION_NONCE_USED on replay of an applied request; applied exactly once', ...)
it('400 ACTION_CHALLENGE_MISMATCH when the nonce was prepared for a different target', ...)   // 同動作、另一個 eventId／periodId
it('400 ACTION_CHALLENGE_MISMATCH when the body changed after prepare', ...)
it('400 ACTION_CHALLENGE_MISMATCH when the challenge is older than 5 minutes', ...)
```

  另外，不分動作：

```ts
it('same body with different key order and a unicode note still matches', ...)   // prepare {a:1,note:'對帳 🧾'}，submit {note:'對帳 🧾',a:1} → 2xx（Review Focus 4）
it('if the handler\'s write fails, no signature row is written and the nonce is not consumed', ...) // 例如鎖一個不可鎖的期間 → 4xx；action_signature 0 列；auth_challenge 該列 consumed_at IS NULL
it('503 SIGNATURE_VERIFY_UNAVAILABLE when the verifier throws; not applied, nonce unconsumed', ...)
it('a prepare request never applies the action', ...)
```

- [ ] **Step 2:** Run。Expected: FAIL。
- [ ] **Step 3:** 實作 `actionSignature.ts`、store、表、`buildActionStatement`；九條路由加 `config.signed`。逐條讀 handler：把 `commitActionSignature(db, req)` 放進該 handler 既有的寫入 `db.transaction` 內；handler 沒有交易的，把它的同步寫入包進一個；非同步工作（AI、memory）留在交易之外。
- [ ] **Step 4:** 更新 `test/helpers/app.ts` 的包裝 `inject`：回應為 401 `ACTION_SIGNATURE_REQUIRED` 時，自動以預設 session 的 `signer` 走 prepare → sign → 重送，回傳第二次的回應。
- [ ] **Step 5:** Run `test/actionSignature.test.ts` 與九條路由各自既有的測試檔。Expected: PASS。
- [ ] **Step 6:** 守衛紅燈檢查：(a) 拿掉 body 雜湊比對 → 「body changed」轉紅；(b) 拿掉 target 比對 → 「different target」轉紅；(c) 把 `commitActionSignature` 移到交易外 → 「handler's write fails」轉紅；(d) 拿掉 `hasActiveCredential` 檢查 → 「another account's credential」轉紅。每項還原後重跑綠。
- [ ] **Step 7:** Commit：`git commit -m "feat(api): two-phase signed approvals for decide/lock/reopen/dispositions/triage/policy, recorded atomically with the action"`

---

### Task 7: 建立公司、成員與邀請

**Files:**
- Create: `services/api/src/http/tenancyRoutes.ts`、`test/tenancy.entities.test.ts`、`test/tenancy.members.test.ts`、`test/db.entitiesChainNullable.test.ts`
- Modify: `services/api/src/store/schema.sql:1-7`、`store/db.ts`（新增 `ensureEntitiesChainNullable`）、`store/entityStore.ts`、`store/tenancyStore.ts`、`http/authRoutes.ts`（登入後接受邀請）、`http/anchorService.ts:40-110`、`http/routes.ts`（anchor 與 snapshot 路由處理無鏈的公司）、`server.ts`（示範公司成員）

**Interfaces:**
- Produces（HTTP）：
  - `POST /entities` body `{ displayName }`（去空白後 1–80 字）→ 201 `{ entity: EntityDTO }`；代號 `ent_<16 hex>`；建立者成為成員。
  - `GET /entities/:id/members` → `{ members: [{ accountId, email, joinedAt }], invitations: [{ id, email, invitedBy, createdAt }] }`
  - `POST /entities/:id/invitations` body `{ email }` → 201 `{ status: 'invited' }`（一律建立邀請，不論該 email 有沒有帳號；已有帳號者於下次登入或下次 `GET /entities` 時生效）；已是成員或已有未結案邀請 → 409 `ALREADY_INVITED`；email 格式不合 → 400 `VALIDATION`。
  - `DELETE /entities/:id/invitations/:invitationId` → 204
  - `DELETE /entities/:id/members/:accountId` → 204；最後一位 → 409 `LAST_MEMBER`。
- Produces（store）：`createEntity(db, displayName, creator: { accountId; email }, now): EntityRow`；`removeMember(db, entityId, accountId, actorEmail, now): void`；`createInvitation`、`revokeInvitation`、`listMembers`、`listOpenInvitations`；`acceptInvitationsForEmail(db, accountId, email, now): number`；`normalizeEmail(s: string): string`（去空白、轉小寫）；`seedDemoMembers(db, entityId, emails: string[], now): void`。
- `EntityRow.chainObjectId`、`capObjectId`、`originalPackageId` 型別改為 `string | null`。無鏈的公司打 `anchor/prepare`、`anchor/confirm` → 409 `CHAIN_NOT_PROVISIONED`。

資料表：

```sql
CREATE TABLE IF NOT EXISTS invitation (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id), email TEXT NOT NULL,
  invited_by TEXT NOT NULL, created_at TEXT NOT NULL, accepted_at TEXT, revoked_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS invitation_open ON invitation(entity_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS membership_log (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create','invite','accept','revoke_invite','remove','leave')),
  actor TEXT NOT NULL, subject_email TEXT NOT NULL, at TEXT NOT NULL);
```

- [ ] **Step 1: 寫失敗測試** `test/db.entitiesChainNullable.test.ts`

```ts
it('migrates a legacy DB: existing entity rows and every child row survive, chain columns become nullable', ...)
  // 用舊版 CREATE TABLE（NOT NULL）手建 DB 並塞 entity、event、journal 各一列 → openDb → PRAGMA table_info(entities) 的 notnull 為 0；
  // 各表列數不變；PRAGMA foreign_key_check 回 0 列
it('is idempotent on a second openDb', ...)
```

- [ ] **Step 2:** Run FAIL → 在 `db.ts` 實作 `ensureEntitiesChainNullable(db)`（比照 `ensureSnapshotSeqUnique` 的守衛式寫法；重建表時先 `PRAGMA foreign_keys=OFF`，在單一交易內建新表、複製、drop、rename，結束後還原 pragma 並執行 `PRAGMA foreign_key_check`，有列即 throw）；`schema.sql:1-7` 三欄去掉 `NOT NULL`。Run PASS。
- [ ] **Step 3: 寫失敗測試** `test/tenancy.entities.test.ts`

```ts
it('creates a company with the caller as its only member and default policy/CoA/accounts', ...)
  // 201；GET /entities 含它；policy_sets、coa_mapping_sets 各 1 列；membership_log 有 'create'
it.each([[''], ['   '], ['x'.repeat(81)]])('400 for display name %j', ...)
it('every read route answers 2xx with empty data for a company with no events', ...)   // C14：對所有 GET /entities/:id/* 逐條斷言 status < 300
it('anchor prepare on a company with no chain is 409 CHAIN_NOT_PROVISIONED, not 500', ...)   // C10
```

- [ ] **Step 4:** Run FAIL → 實作 `createEntity`、`POST /entities`、無鏈公司的處理，並修掉任何讓空公司回 5xx 的讀取路由。Run PASS。
- [ ] **Step 5: 寫失敗測試** `test/tenancy.members.test.ts`

```ts
it('an invited email becomes a member on first login, matched case- and whitespace-insensitively', ...) // 邀請 ' Alice@Corp.com '，以 'alice@corp.com' 登入（Review Focus 1）
it('inviting an email that already has an account answers the same as any other invite and takes effect on that account\'s next GET /entities', ...)
it('409 ALREADY_INVITED for a member or an open invitation', ...)
it('a revoked invitation does not grant membership on login', ...)
it('any member can remove another; the removed member gets 404 on the next request', ...)
it('409 LAST_MEMBER when the only member leaves', ...)
it('removing both of two members in sequence: the second is refused and one member remains', ...)   // better-sqlite3 的 handler 為同步，不宣稱測到並行；斷言的是交易內的下限檢查
it('every invite, accept, revoke, remove and leave writes a membership_log row with the acting email', ...)
it('demo members: seedDemoMembers creates open invitations once and is idempotent', ...)
```

- [ ] **Step 6:** Run FAIL → 實作其餘 store 與路由；`POST /auth/login` 的交易內加 `acceptInvitationsForEmail`；`server.ts` 在 seed 後呼叫 `seedDemoMembers(db, cfg.entityId, authCfg.demoMemberEmails, now)`。Run PASS。
- [ ] **Step 7:** 守衛紅燈檢查：拿掉 `removeMember` 的成員數下限檢查 → 「only member leaves」與「second is refused」轉紅；拿掉 `normalizeEmail` → 大小寫測試轉紅；讓撤銷的邀請仍被 `acceptInvitationsForEmail` 接受 → 「revoked invitation」轉紅。還原後重跑綠。
- [ ] **Step 8:** Commit：`git commit -m "feat(api): create company, members and email invitations; entities may exist without an on-chain anchor chain"`

---

### Task 8: 記帳地址

**Files:**
- Create: `services/api/src/store/addressStore.ts`、`services/api/src/http/addressRoutes.ts`、`test/addresses.test.ts`
- Modify: `services/api/src/store/schema.sql`、`store/db.ts`（回填）、`onboarding/sources.ts:13-21`、`http/routes.ts:480-528`

**Interfaces:**
- Produces（HTTP）：
  - `GET /entities/:id/addresses` → `{ addresses: [{ id, chain: 'sui', address, label, addedBy, addedAt, ownership: { verified: boolean, verifiedAt: string | null } }] }`
  - `POST /entities/:id/addresses` body `{ address, label? }` → 201；格式不合 → 400 `INVALID_ADDRESS`；已登記 → 409 `ADDRESS_ALREADY_BOUND`；`label` 上限 60 字。
  - `DELETE /entities/:id/addresses/:addressId` → 204
- Produces（store）：`parseSuiAddress(input: string): string | null`（去空白；須符合 `/^0x[0-9a-fA-F]{1,64}$/`，否則 null；通過後 `normalizeSuiAddress` 並轉小寫）；`bindAddress`、`unbindAddress`、`listAddresses(db, entityId)`；`backfillEntityAddresses(db): void`。
- `onboarding/sources.ts` 改為只讀 `entity_address`；`DEMO_OWNED_WALLET` 的硬塞移除（由回填處理）。

資料表：

```sql
CREATE TABLE IF NOT EXISTS entity_address (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entities(id),
  chain TEXT NOT NULL CHECK (chain IN ('sui')), address TEXT NOT NULL, label TEXT,
  added_by TEXT NOT NULL, added_at TEXT NOT NULL, removed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS entity_address_active ON entity_address(entity_id, chain, address) WHERE removed_at IS NULL;
```

- [ ] **Step 1: 寫失敗測試** `test/addresses.test.ts`

```ts
it.each([
  ['0x2', true], ['  0xABCdef  ', true], ['0x' + 'a'.repeat(64), true],
  ['abcdef', false], ['0x', false], ['0xzz', false], ['0x' + 'a'.repeat(65), false], ['', false],
])('parseSuiAddress(%j) accepted=%s', ...)                                       // Review Focus 5
it('binding the short and the padded form of one address is a duplicate', ...)   // '0x2' 後再登記 64 位補零版 → 409
it('lists a bound address as unverified until an attestation exists, then verified', ...)
it('the list comes only from entity_address: an address seen in events but not bound is absent', ...)   // C9
it('an unbound address disappears from the list; its past events remain', ...)
it('two companies can bind the same address and neither can read the other', ...)   // C4：A 登記 B 的地址後，A 對 EB 的讀取仍 404
it('backfill binds every wallet seen in an existing entity\'s events plus the demo wallet, once', ...)
it('ownership challenge and verify use the company in the path and record the acting account', ...)
```

- [ ] **Step 2:** Run。Expected: FAIL。
- [ ] **Step 3:** 實作表、store、路由、`sources.ts` 改讀表、`backfillEntityAddresses`（`openDb` 尾端呼叫；`added_by` 為 `'migration'`）、attestation 的 `initiated_by` 改記 `req.auth.email`。
- [ ] **Step 4:** Run `test/addresses.test.ts` 與 `test/onboarding*.test.ts`。Expected: PASS。
- [ ] **Step 5:** 守衛紅燈檢查：把 `parseSuiAddress` 的正則拿掉只留 `normalizeSuiAddress` → `'abcdef'`、`'0xzz'` 兩案例轉紅。還原後重跑綠。
- [ ] **Step 6:** Commit：`git commit -m "feat(api): read-only bookkeeping addresses as the single source of the address list; ownership stays optional"`

---

### Task 9: 前端——session、Google 登入、帳號選單

**Files:**
- Create: `web/src/auth/AuthContext.tsx`、`auth/loginWithGoogle.ts`、`auth/RequireAuth.tsx`、`auth/LoginPage.tsx`、`auth/AuthCallback.tsx`、`components/chrome/AccountMenu.tsx`，及各自的 `.test.tsx`
- Modify: `web/src/api/client.ts:25-45`、`api/endpoints.ts`、`api/types.ts`、`wallet/dapp-kit.ts:4-9`、`AppRoutes.tsx:7-11`、`providers/AppProviders.tsx:7-12`、`components/chrome/TopBar.tsx:23-25`、`components/chrome/NavDrawer.tsx:126`、`web/.env.example`、`web/package.json`

**Interfaces:**
- Consumes: Task 2 的 `/auth/*` 端點；Task 0 的結果（V2、V6 失敗則本 task 改走設計 §3 做法 2）。
- Produces:
  - `fetchJson` 一律 `credentials: 'include'`；回應為 401 `UNAUTHENTICATED` 時呼叫已註冊的處理函式後照常 throw。`export function setUnauthenticatedHandler(fn: (() => void) | null): void`。
  - `useAuth(): { status: 'loading' | 'anonymous' | 'authenticated'; account: { id: string; email: string } | null; login(): Promise<void>; logout(): Promise<void> }`；`<AuthProvider>` 掛在 `AppProviders` 內、`DAppKitProvider` 之下。
  - `loginWithGoogle(dAppKit): Promise<{ id: string; email: string }>`：找出 `isEnokiWallet(w) && isGoogleWallet(w)` 的錢包 → `connectWallet` → `getSession(wallet)` 取 `jwt`（沒有 → throw `ApiClientError('NO_ID_TOKEN', ...)`）→ `POST /auth/login-challenge` → `signPersonalMessage` → `POST /auth/login`。
  - 路由：`/login` → `LoginPage`；`/auth/callback` → `AuthCallback`；`/app/*` → `<RequireAuth><App/></RequireAuth>`（anonymous → `<Navigate to="/login" replace>`；loading → 不渲染 App）。
  - Enoki 註冊：`redirectUrl: \`${window.location.origin}/auth/callback\``、`extraParams: { scope: 'email' }`；環境變數 `VITE_ENOKI_API_KEY`、`VITE_GOOGLE_CLIENT_ID`。dApp Kit 的 autoConnect 不得讓 anonymous 狀態跳過 `/login`（登入與否只看 `useAuth().status`）。
  - `AccountMenu`：顯示 email 與「登出」；取代 `TopBar.tsx:24` 與 `NavDrawer.tsx:126` 的 `ConnectButton`（`OnboardingWorkspace.tsx:18` 的保留）。`NavDrawer.tsx:18-24` 的 `collectFocusable` 行為不得改變。

- [ ] **Step 1: 寫失敗測試** `web/src/api/client.test.ts`（新增案例）

```ts
it('sends credentials on every request', ...)                              // fetch mock 收到 credentials: 'include'
it('calls the unauthenticated handler on 401 UNAUTHENTICATED and still throws', ...)
it('does not call it on other 401 codes', ...)                             // 例如 ACTION_SIGNATURE_REQUIRED
```

- [ ] **Step 2:** Run `npm run test --workspace web -- src/api/client.test.ts`。Expected: FAIL → 實作 → PASS。
- [ ] **Step 3: 寫失敗測試** `auth/AuthContext.test.tsx`、`auth/RequireAuth.test.tsx`、`auth/loginWithGoogle.test.ts`

```ts
// AuthContext
it('is authenticated when GET /auth/me succeeds, anonymous when it is 401', ...)
it('becomes anonymous when any request reports UNAUTHENTICATED', ...)
it('logout calls POST /auth/logout, disconnects the wallet and becomes anonymous', ...)
// RequireAuth
it('redirects an anonymous visitor from /app to /login', ...)
it('renders nothing while loading and the app once authenticated', ...)
it('a connected wallet with no session still lands on /login', ...)        // autoConnect 不得繞過
// loginWithGoogle（dAppKit 與 enoki 的 getSession 以 vi.mock 取代）
it('posts the wallet\'s jwt, the challenge nonce and the signature over the returned statement', ...)
it('throws NO_ID_TOKEN when the wallet session has no jwt', ...)
it('throws when no Enoki Google wallet is registered', ...)
```

- [ ] **Step 4:** Run。Expected: FAIL → 實作上列檔案與路由 → PASS。
- [ ] **Step 5: 寫失敗測試** `components/chrome/AccountMenu.test.tsx`、更新 `TopBar.test.tsx`：顯示 email；點「登出」呼叫 `logout`；TopBar 不再渲染 `ConnectButton`。Run FAIL → 實作 → PASS。
- [ ] **Step 6:** 更新因 `AuthProvider` 與路由改動而需要 mock `useAuth` 的既有測試（`App.test.tsx`、`test/monkey.shell.test.tsx` 等）。Run `npm run test --workspace web`。Expected: 全綠，數量不少於基線。
- [ ] **Step 7:** Run `npm run build --workspace web`。Expected: exit 0。Commit：`git commit -m "feat(web): session-aware client, Google sign-in via Enoki wallet, account menu"`

---

### Task 10: 前端——簽核統一走 `signedFetchJson`

**Files:**
- Create: `web/src/auth/ActionSignerBridge.tsx`、`auth/ActionSignerBridge.test.tsx`
- Modify: `web/src/api/client.ts`、`api/endpoints.ts:45-52`、`:111-122`、`api/hooks.ts:165-215`、`workspaces/close/LockPanel.tsx:11-16`、`workspaces/close/ReopenDialog.tsx:19-24`、`workspaces/recon/ReconDetail.tsx:39-42`、`data/usePolicyData.ts:65-73`、`data/usePersonalWalletOwnership.ts:17-20`、`App.tsx:114-122`

**Interfaces:**
- Consumes: Task 6 的兩段式協定；Task 4 的路由變更。
- Produces:
  - `export type ActionSigner = (statement: string) => Promise<{ signature: string; address: string }>`；`export function setActionSigner(fn: ActionSigner | null): void`。
  - `export async function signedFetchJson<T>(path: string, init: RequestInit): Promise<T>`：先送帶 `x-action-prepare: 1` 的同一請求取得 `{ nonce, statement }` → 呼叫 signer（未註冊 → throw `ApiClientError('NO_SIGNER', '請重新用 Google 登入後再試', 0)`）→ 以 `x-action-nonce`、`x-action-signature`、`x-action-address` 重送，body 位元組與第一次完全相同。
  - `<ActionSignerBridge/>`（掛在 `App` 內）：有連線帳號時 `setActionSigner` 為 `dAppKit.signPersonalMessage({ message: new TextEncoder().encode(statement) })` 加上目前帳號地址；無連線帳號時設為 null。
  - 端點函式：`decide`、`lockPeriod(entityId, periodId)`、`reopenPeriod(entityId, body)`、`disposeException`、`disposeReconBreak(entityId, breakId, body)`、`acceptProposal`、`rejectProposal`、`patchPolicySet`、`putCoaMapping` 全部改用 `signedFetchJson`。`LockPanel`、`ReopenDialog`、`ReconDetail` 改呼叫這些端點函式，不再直接 `fetch`。政策兩個 body 不再送 `actor`。
  - `postOnboardingChallenge(entityId, wallet)`、`postOnboardingVerify(entityId, body)` 改打 `/entities/:id/onboarding/*`。

- [ ] **Step 1: 寫失敗測試** `web/src/api/client.test.ts`（新增）

```ts
it('prepares, signs the returned statement, then resends the identical body with the three headers', ...)
it('throws NO_SIGNER before sending the final request when no signer is registered', ...)       // 只發出 prepare，不發第二次
it('propagates the server error of the second request (e.g. CREDENTIAL_NOT_BOUND)', ...)
it('does not retry or re-sign automatically on failure', ...)
```

- [ ] **Step 2:** Run FAIL → 實作 `signedFetchJson`、`setActionSigner` → PASS。
- [ ] **Step 3: 寫失敗測試** `auth/ActionSignerBridge.test.tsx`、並在 `LockPanel.test.tsx`、`ReopenDialog.test.tsx`、`ReconDetail.test.tsx` 新增案例

```ts
// bridge
it('registers a signer that signs with the connected account and reports its address', ...)
it('clears the signer when the wallet disconnects', ...)
// 三個元件各一
it('shows "請重新用 Google 登入後再試" when the request fails with NO_SIGNER', ...)   // Review Focus 2
it('calls the endpoint function, not fetch directly', ...)                          // vi.spyOn(globalThis,'fetch') 未被元件直接呼叫
```

- [ ] **Step 4:** Run FAIL → 實作 bridge、九個端點函式的改寫、三個元件的改寫與錯誤訊息、onboarding 兩個端點的路徑。Run PASS。
- [ ] **Step 5:** Run `npm run test --workspace web` 與 `npm run build --workspace web`。Expected: 全綠、exit 0。Commit：`git commit -m "feat(web): signed approvals through one signedFetchJson path; raw fetch call sites removed"`

---

### Task 11: 前端——建立公司與設定頁

**Files:**
- Create: `web/src/app/CreateCompany.tsx`、`workspaces/settings/SettingsWorkspace.tsx`、`settings/MembersPanel.tsx`、`settings/AddressesPanel.tsx`、`settings/CredentialsPanel.tsx`、`settings/settings.css`，及各自的 `.test.tsx`
- Modify: `web/src/app/workspaces.ts:1-16`、`App.tsx:26-68`、`api/endpoints.ts`、`api/hooks.ts`、`api/types.ts`、`components/chrome/EntitySwitcher.tsx:4-27`、`workspaces/onboarding/SourceTable.tsx`

**Interfaces:**
- Consumes: Task 7、Task 8 的端點；Task 2 的 `/auth/credentials*`。
- Produces:
  - `WorkspaceId` 加 `'settings'`，`WORKSPACES` 加一筆 `{ id: 'settings', label: 'Settings', status: 'ready' }`（欄位名照既有項目）。
  - `App`：`useEntities()` 回空陣列且未選公司 → 渲染 `<CreateCompany/>` 取代 workspace；建立成功後 `setEntity` 為新公司。只有一家公司時自動選取。
  - 端點與 hook：`createEntity`、`listMembers`、`inviteMember`、`revokeInvitation`、`removeMember`、`listAddresses`、`bindAddress`、`unbindAddress`、`getMe`、`bindCredential`、`revokeCredential` 與對應的 `use*` hook（比照 `hooks.ts:99-116` 的 `useMutation` 加 `invalidateQueries` 寫法）。
  - `MembersPanel`：成員表、待接受邀請表、email 輸入加「邀請」、每列「移除」；提示文字「系統不會寄信，請自行通知對方用這個 email 的 Google 帳號登入」。
  - `AddressesPanel`：地址表（地址、標籤、`已驗證`／`未驗證` 的 `Badge`、移除）、貼上地址加標籤的表單；錯誤碼 `INVALID_ADDRESS`、`ADDRESS_ALREADY_BOUND` 顯示對應文字。
  - `CredentialsPanel`：列出憑證；「加入外部錢包」＝渲染 `ConnectButton`，連上後走 bind challenge → 簽 → 送出。
  - 版面沿用 `components/ui` 的 `Card`、`Table`、`Button`、`Badge` 與 `styles/base.css` 既有 class。自由文字一律以 React 文字節點輸出，不用 `dangerouslySetInnerHTML`。

- [ ] **Step 1: 寫失敗測試**（每個元件一檔，API hook 以 `vi.mock('../../api/hooks')` 取代）

```ts
// CreateCompany
it('creates a company and selects it', ...)
it('disables submit for an empty or whitespace-only name and for more than 80 characters', ...)
// MembersPanel
it('lists members and open invitations', ...)
it('invites the typed email and shows the "no email is sent" notice', ...)
it('shows the server message for ALREADY_INVITED and LAST_MEMBER', ...)
// AddressesPanel
it('renders 未驗證 for an address without attestation and 已驗證 with one', ...)
it('shows a specific message for INVALID_ADDRESS and for ADDRESS_ALREADY_BOUND', ...)
it('renders a label containing <script> as text', ...)                 // 斷言 document 內沒有 script 元素
// CredentialsPanel
it('lists credentials by kind and binds the connected wallet after signing the bind statement', ...)
// App
it('shows CreateCompany when the account has no company', ...)
it('auto-selects the only company', ...)
```

- [ ] **Step 2:** Run。Expected: FAIL。
- [ ] **Step 3:** 實作上列元件、端點、hook 與 `App` 的分支。
- [ ] **Step 4:** Run `npm run test --workspace web` 與 `npm run build --workspace web`。Expected: 全綠、exit 0。
- [ ] **Step 5:** Commit：`git commit -m "feat(web): create company, settings for members, bookkeeping addresses and signing credentials"`

---

### Task 12: E2E——測試進入點、假身分服務、實走流程

**Files:**
- Create: `services/api/test/e2e/server.ts`、`services/api/test/e2e/fakeIdp.ts`、`web/e2e/fixtures/auth.ts`、`web/e2e/s7-identity.spec.ts`、`services/api/test/noBypass.scan.test.ts`
- Modify: `web/e2e/fixtures/wallet.ts:30-140`、`web/playwright.config.ts:9-23`、`web/e2e/s1-close.spec.ts`、`s4-cockpit.spec.ts`、`s5-audit.spec.ts`、`s6-onboarding.spec.ts`、`stale-anchor.spec.ts`、`smoke.spec.ts`

**Interfaces:**
- Consumes: `buildApp`、`makeIdTokenVerifier`、`makeSuiSignatureVerifier`、`installMockWallet`。
- Produces:
  - `services/api/test/e2e/fakeIdp.ts`：`startFakeIdp(port: number): Promise<{ jwks: JWTVerifyGetKey; issuer: string; close(): Promise<void> }>`；`POST /token` body `{ sub, email, address }` → `{ jwt }`（RS256；claims `iss`、`aud: 'e2e-client'`、`email`、`email_verified: true`、`sui_address`、`exp` 一小時）。金鑰每次啟動時產生，不落檔。
  - `services/api/test/e2e/server.ts`：以記憶體資料庫與 seed 呼叫 `buildApp`，`AuthDeps` 為 `idToken: makeIdTokenVerifier({ issuers: [issuer], audience: 'e2e-client', jwks })`、`zkAddress`: 解出 JWT 的 `sui_address`、`signatures: makeSuiSignatureVerifier()`（不給 client；Ed25519 不需查鏈）、`webOrigins: ['http://localhost:5173']`；listen 8787，假身分服務 listen 8788。
  - `web/e2e/fixtures/auth.ts`：`loginAs(page, o: { email: string; sub: string }): Promise<void>`——向 8788 取 JWT、以 `installMockWallet` 注入一個帶 `enoki:getMetadata`（provider `google`）與 `enoki:getSession`（回 `{ jwt }`）的 Ed25519 假錢包、開 `/login`、點「用 Google 登入」、等到 `/app`。
  - `web/playwright.config.ts` 的 API webServer 指令改為 `npx tsx test/e2e/server.ts`（cwd `../services/api`）。

- [ ] **Step 1: 寫失敗測試** `services/api/test/noBypass.scan.test.ts`

```ts
it('production source has no env-gated auth bypass', () => {
  // 掃 services/api/src 與 web/src（排除 *.test.*）：不得出現同時含 process.env 或 import.meta.env
  // 且含 /skip|bypass|disable|mock|fake|insecure/i 與 /auth|login|signature|session/i 的行
});
it('production start/build scripts never reference the e2e entry point', () => {
  // services/api/package.json 的 start、dev、build 與根目錄 scripts 不含 'test/e2e'
});
it('the scan fails on a planted bypass', () => {
  // 對一段字串 'if (process.env.SKIP_AUTH) return next()' 套用同一個掃描函式 → 命中
});
```

- [ ] **Step 2:** Run。Expected: 第三個 FAIL（掃描函式不存在）→ 實作掃描函式 → 三個皆 PASS。
- [ ] **Step 3:** 實作 `fakeIdp.ts`、`test/e2e/server.ts`、擴充 `installMockWallet`、`fixtures/auth.ts`，改 `playwright.config.ts`。
- [ ] **Step 4: 寫** `web/e2e/s7-identity.spec.ts`

```ts
test('sign in, create a company, invite a colleague, bind an address, colleague sees the same company', ...)   // C1
  // A 登入 → 建立「Acme Treasury」→ 設定頁邀請 b@e2e.test → 貼上地址 → 清單出現該地址與「未驗證」
  // 新 context：B 登入 → 公司切換器只有「Acme Treasury」→ 設定頁看得到同一個地址與兩位成員
test('a stranger cannot see the company', ...)                 // C 登入 → 看到建立公司畫面；直接打 GET /entities/<A 的公司>/events → 404
test('every workspace of a brand-new company renders an empty state with no console error', ...)   // C14；逐一點八個 workspace 加 settings，收集 console error 斷言為空
test('lock with a session but no connected wallet shows the re-login prompt', ...)                 // 以 demo 公司成員登入後清掉錢包連線再按鎖帳
```

  不可達的狀態用 `test.skip(cond, reason)`；可達但缺失一律 `expect(...).toBe(true)`，不得用 `if (await el.isVisible())` 包斷言。

- [ ] **Step 5:** Run `npm run e2e --workspace web -- s7-identity.spec.ts`。Expected: 4 passed。
- [ ] **Step 6:** 既有六個 spec 在開頭加 `loginAs(page, { email: <DEMO_MEMBER>, sub: ... })`（e2e 進入點以 `seedDemoMembers` 把該 email 設為示範公司成員）。Run `npm run e2e --workspace web`。Expected: 全部 passed，spec 數 7、無 skipped 增加。
- [ ] **Step 7:** Commit：`git commit -m "test(e2e): injected identity provider and test wallet; identity and tenancy walkthrough; no-bypass source scan"`

---

### Task 13: 收尾全量驗證

**Files:**
- Modify: `docs/superpowers/specs/2026-12-05-identity-tenancy-1a-design.md`（修訂紀錄：若有刪除或 skip 的既有測試，逐條列出理由）

- [ ] **Step 1:** Run `npm run test --workspace services/api -- --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`。Expected: 0 failed；記下通過數，須 ≥ 開工基線加上本計畫新增的測試數。看輸出時確認沒有 `no tests`、Test Files 數沒有變少。
- [ ] **Step 2:** Run `npm run test --workspace services/rules-engine` 與 `npm run test --workspace web`。Expected: 0 failed；數量 ≥ 基線。
- [ ] **Step 3:** Run `npm run typecheck` 與 `npm run build --workspace web`。Expected: 0 errors、exit 0。
- [ ] **Step 4:** Run `git diff --stat <base>..HEAD -- '*.move'`。Expected: 空。
- [ ] **Step 5:** 以真的 Google 帳號與 Enoki key 在本機起前後端，手動走一次：登入 → 建立公司 → 貼地址 → 對示範公司的一筆事件按確認（觀察 `action_signature` 多一列、`scheme` 為 `ZkLogin`）。把結果（日期、通過與否）寫進設計 §8 的實測結果欄。此步需使用者在瀏覽器操作。
- [ ] **Step 6:** 把設計 §7 的 C1–C15 逐條對到測試檔名與結果，寫成一張表附在回報裡。Commit 設計文件的變更。

之後依專案規則進 dual-review（先跑 `security-review`，因為本計畫命中 auth）。
