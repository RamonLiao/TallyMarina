# 子專案 1a — 帳號、登入、授權、公司與成員、記帳地址（2026-12-05）

狀態：**使用者 2026-12-05 核可（rev1，已過一輪 builder check）**。上層：`2026-12-05-product-reaim-stablecoin-design.md`（R6）、`tasks/spec.md`（G1、G2、S1–S3、A10）。
出處標記：〔使〕＝使用者在 2026-12-05 brainstorm 裁決；〔C〕＝助理所定，使用者未反對，可推翻。

## 1. 為什麼做

財務人員沒有 Sui 錢包，現在的入口（Connect Wallet）他們進不來。而且現況沒有任何身分概念：

- 寫入 API 不檢查身分，actor 寫死 `demo-controller`（`services/api/src/http/routes.ts:73`、`:1146`、`:1229`、`:1531`），政策路由的 actor 取自 client body（`:323`、`:343`、`:412`、`:419`）。
- GET 知道 entityId 就能讀；`requireEntity` 只檢查存在（`routes.ts:190`）。
- 沒有使用者表、session、auth middleware。唯一的簽名驗證是 onboarding 的地址所有權證明（`services/api/src/onboarding/verify.ts`）。
- 公司只有 seed 的一筆（`store/seed.ts:14-17`），沒有建立公司的 API。
- 沒有地址表；地址清單由事件的 `raw_json.wallet` 推導（`onboarding/sources.ts:13-21`）。

1a 把「誰在操作、他能碰哪家公司、他簽了什麼」這一層從零建起來。

## 2. 目標、非目標、反目標

**目標**

- T1〔使〕不裝錢包擴充功能，用 Google 帳號就能登入並操作。
- T2〔使〕帳號與簽名憑證是不同實體：一個帳號可掛多個簽名憑證。1a 交付兩種憑證：zkLogin（Google 登入自動取得）、既有錢包（選用）。
- T3〔使〕一家公司可有多位成員，權限相同；用 email 邀請。一個帳號可屬於多家公司。
- T4〔使〕登入後可建立公司。
- T5〔使〕記帳地址只要貼上就能登記，不需該地址的簽名；登記不代表擁有，預設標「所有權未驗證」。
- T6〔使〕確認分類與鎖帳缺有效簽名時回 4xx（G1）；〔C〕其餘「人的判斷或簽核」動作同樣要簽（清單見 §5.5）。
- T7 所有 API 需登入，且只能碰自己所屬公司的資料（S1、S3）。

**非目標**

- 角色與權限分級、多人核准流程（N2，下一期）。
- email 驗證碼登入、passkey 憑證、整批簽名（1d）。
- 期間切換與期間模型（1c）。
- 鏈上簽署人名單、代付 gas、用登入身分錨定（1b）。1a 期間錨定維持現有錢包路徑。
- 貼上地址後抓鏈上資料（子專案 2 第一段）。
- 寄信（邀請信、通知）。1a 的邀請不寄信。
- 視覺重做與多語（子專案 8）。1a 的新畫面沿用現有樣式。

**反目標**（做到了也算失敗）

- 任何靠環境變數或旗標開啟的免登入通道。測試與正式環境的差異只能透過測試程式注入的依賴產生。
- 我們自己把臨時金鑰或身分憑證寫進 `localStorage`（Enoki 錢包自己的儲存不在此限）。
- 登記地址被當成擁有該地址，或登記地址能讓人讀到別家公司的資料。
- 地址清單出現兩個來源並存（表與事件推導）。

## 3. 考慮過的做法

三者共通：後端 httpOnly cookie session、帳號表加憑證表、所有路由過一層授權。差別在 zkLogin 這段誰做。

| 做法 | 內容 | 取捨 |
|---|---|---|
| 1. Enoki 錢包整合（選定） | `@mysten/enoki` 把 Google 登入註冊成一個 wallet-standard 錢包，掛進現有 dApp Kit；我們用 `enoki:getSession` 取出 JWT 送後端 | 程式最少；使用者六個其他專案已跑通；簽名介面與既有錢包一致。登入視窗由 Enoki 控制 |
| 2. 自己掌握 OAuth，Enoki 當後端 | 自己導去 Google、自己管臨時金鑰，用 `EnokiClient.createZkLoginNonce`／`createZkLoginZkp` | 流程完全自控；但臨時金鑰要自己保管（XSS 面），且使用者專案中無此路徑的實例 |
| 3. 全部自管 | 自己的 salt、自己的證明服務 | testnet 的證明服務只收白名單上的用戶端 ID（使用者 BUSHIDO 專案 lessons 的實證），等於要自架證明服務 |

**選定做法 1**〔C；使用者未直接點選，但表示其他專案用 Enoki 無問題〕。原先推薦做法 2 的理由是「拿不到 JWT」，查 `@mysten/enoki` 1.1.1 型別後不成立：`ZkLoginSession` 含 `jwt?: string`。

做法 2 保留為退路（見 §8 V2）。搬離 Enoki 的成本低：`EnokiClient.getZkLogin({ jwt })` 回傳 `salt`，地址由 Google 身分加 salt 決定。

## 4. 使用者看到的流程

```
開啟網站 ──▶ 登入頁（用 Google 登入）
                │
                ├─ 這個 email 已被邀請 ──▶ 直接進那家公司
                └─ 沒有任何公司 ──▶ 建立公司（只填名稱）──▶ 進入
進入後 ──▶ 設定：成員（加 email、移除）｜記帳地址（貼上、移除、選用的所有權驗證）
       ──▶ 頂列：公司切換、帳號（email、登出）
```

- 未登入時任何頁面都導到登入頁。
- 確認分類、鎖帳等要簽的動作：Google 使用者無感（Enoki 錢包直接簽）；若證明已過期，提示重新用 Google 登入後再試。
- 既有錢包使用者：先用 Google 登入，再到帳號設定把錢包加為憑證（簽一次綁定聲明）。錨定步驟仍要求連上持有 cap 的錢包（現況行為）。

## 5. 設計

### 5.1 資料模型（新表，欄位名由實作者定）

| 表 | 內容 | 唯一性 |
|---|---|---|
| 帳號 | id、已驗證 email（小寫）、建立時間 | email 唯一 |
| 登入身分 | 帳號、提供者（1a 只有 google）、提供者的使用者代號（`sub`） | (提供者, sub) 唯一 |
| 簽名憑證 | 帳號、Sui 地址、種類（zklogin／wallet）、加入時間、撤銷時間 | 地址在未撤銷者中唯一 |
| session | 不透明代號、帳號、建立與到期時間 | — |
| 成員 | 公司、帳號、加入時間 | (公司, 帳號) 唯一 |
| 邀請 | 公司、email、邀請人、建立／接受／撤銷時間 | (公司, email) 在未結案者中唯一 |
| 記帳地址 | 公司、鏈（1a 只收 `sui`）、地址、標籤、登記人、登記與移除時間 | (公司, 鏈, 地址) 在未移除者中唯一 |
| 簽核紀錄 | 公司、帳號、憑證地址、簽名種類、動作、對象、聲明全文、簽名、nonce、驗證時間 | — |
| 成員異動紀錄 | 公司、動作（邀請／接受／移除／撤銷邀請）、操作人、對象、時間 | — |

- 帳號以 (提供者, sub) 找；找不到再以已驗證 email 找既有帳號。該帳號**尚無同一提供者的登入身分**時才掛上（為 1d 的 email 登入預留）；已有同一提供者的另一個 sub 時拒絕登入（409 `IDENTITY_CONFLICT`），不得把第二個 Google 身分併進既有帳號。
- 同一個地址可被多家公司登記（S2：登記不代表擁有）。
- `entities.chain_object_id`、`cap_object_id`、`original_package_id` 現為 NOT NULL（`store/schema.sql:1-7`）。新建的公司沒有鏈上錨定鏈，這三欄要能為空；做法（重建表或另開一張鏈資訊表）由實作者定。
- 所有權狀態不另存欄位：某 (公司, 地址) 有 `wallet_ownership_attestation` 即「已驗證」，否則「未驗證」。

### 5.2 登入

```
瀏覽器                                   後端                              外部
 │ 連上 Enoki 的 Google 錢包（彈出視窗）──────────────────────────────▶ Google／Enoki
 │ getSession(wallet) 取得 jwt
 │── 要登入挑戰 ───────────────────────▶ 發一次性 nonce（5 分鐘）
 │ 用錢包簽挑戰聲明
 │── jwt + nonce + 簽名 ───────────────▶ ① 驗 JWT：Google 公鑰簽章、iss、aud＝我們的用戶端 ID、
 │                                         exp、email_verified 為真
 │                                       ② 驗簽名，還原地址
 │                                       ③ 以 JWT 向 Enoki 查該身分的地址，須等於 ② ──────▶ Enoki
 │                                       ④ 找或建帳號、登入身分、zkLogin 憑證
 │                                       ⑤ 把符合此 email 的未結案邀請轉為成員
 │◀─ 設 session cookie ───────────────  ⑥ 換發新的 session 代號
```

- 只有 JWT 不能登入：必須同時持有與該 JWT 綁定的臨時金鑰（② 加 ③）。
- 登出刪除 session。session 效期與閒置逾時由實作者定，須有上限。
- `registerEnokiWallets`（或 dApp Kit v2 的 `enokiWalletsInitializer`）的 `redirectUrl` 必須釘死固定路徑，不可用預設值（使用者 redpacket、DOHYO 專案 lessons：預設是當前頁網址，深層頁登入會 `redirect_uri_mismatch`）。
- autoConnect 不得讓未登入者跳過登入頁（redpacket lessons）。
- Enoki 錢包預設只向 Google 要 `openid` 範圍（`@mysten/enoki` 1.1.1 `wallet/wallet.mjs:271`），這樣 JWT 不含 `email` 與 `email_verified`。註冊錢包時必須用 `extraParams` 加上 `scope: 'email'`。JWT 缺這兩個欄位時登入失敗（401），不得退而用其他欄位識別帳號。

### 5.3 授權

- 每個路由在註冊時必須宣告它屬於哪一類，沒有宣告就拒絕（allow-list）：
  - 公開：登入挑戰、登入、健康檢查。
  - 需登入、不屬於單一公司：列出我的公司、建立公司、登出、我的帳號與憑證。
  - 需登入且屬於某家公司：其餘全部。公司由後端解析——路徑上有公司代號就用它；只有事件、例外、提案、對帳差異等代號的路由（如 `/events/:id/classify`、`/exceptions/:exceptionId/disposition`、`/triage/proposals/:id/accept`、`/recon-breaks/:breakId/disposition`、`/reviews/:eventId/...`），先由該代號查出所屬公司，再檢查成員資格。
- 成員資格每次請求都查，不快取在 session 裡。被移除者下一個請求就失效。
- 非成員一律回 404（不洩漏公司是否存在），未登入回 401。
- `GET /entities` 只回自己所屬的公司。
- 移除環境變數指定的預設公司在請求路徑上的作用：`routes.ts:307`（`/policy/active` 的 fallback）、`:507`、`:522`（onboarding 挑戰與驗證無視路徑上的公司）。這些改為必須明確指定公司並通過成員檢查。seed 與 triage 排程仍可用 `cfg.entityId`（它們不是請求路徑）。
- actor 欄位一律取自 session 的帳號：`ASSET_ACTOR`、`LOCKED_BY`、`decidedBy`、reopen 的 `requestedBy`／`approvedBy`、政策與科目對照的 actor。client 傳入的 actor 值忽略。既有資料列的 `demo-controller` 不回填。

### 5.4 公司與成員

- 建立公司：只填名稱；代號由後端產生（不透明字串）；建立者自動成為成員。
- 新公司的預設資料〔C〕：會計政策、科目對照、會計科目沿用現有機制——`insertEntity` 已會呼叫 `ensurePolicySeed`（`store/entityStore.ts:15`），新公司自動得到與示範公司相同的預設值。資產登錄表為空。本位幣固定 USD（子專案 3 之前沒有其他選項）。
- 1a 期間新公司唯一的入帳途徑是既有的 `POST /entities/:id/events`。新公司在沒有任何事件時，每條讀取路由都要回 2xx 與空資料，不是 5xx；各 workspace 顯示空狀態。
- 邀請：成員輸入 email → 建一筆邀請。對方用該 email 的 Google 帳號登入時自動成為成員（§5.2 ⑤）。若對方已有帳號，一律仍只建立邀請，於對方下次登入或下次列出自己的公司（`GET /entities`）時生效；邀請的回應不區分對方有沒有帳號。1a 不寄信，畫面提示邀請人自行通知。
- 任一成員可邀請、撤銷邀請、移除其他成員、自行退出。最後一位成員不可被移除或退出；此檢查與刪除在同一個交易內完成。
- 成員異動全部寫入成員異動紀錄。
- 示範公司（seed 的那一筆）〔使：只有被邀請的人看得到，不設公開唯讀的公司類別；C：初始成員的建立方式〕：成員由環境設定的 email 清單在啟動時建立為邀請，之後由成員用一般的邀請加人。陌生訪客看不到示範資料；對外的第一印象屬子專案 8 的 landing。不做「每人一份私有複本」，原因是 demo 事件的代號是全域唯一的（`events.id` 主鍵），複製會撞號，且複本沒有鏈上錨定鏈。

### 5.5 簽核

要簽的動作〔使：確認分類、鎖帳；C：其餘〕：

| 動作 | 現有路由 |
|---|---|
| 確認分類 | `POST /reviews/:eventId/…`（`routes.ts:799`） |
| 鎖帳 | `POST /entities/:id/period/lock`（`:1155`） |
| 重開期間 | `POST /entities/:id/period/reopen`（`:1178`） |
| 例外處置 | `POST /exceptions/:exceptionId/disposition`（`:1202`） |
| 對帳差異處置 | `POST /recon-breaks/:breakId/disposition`（`:1501`） |
| 接受／拒絕 triage 提案 | `POST /triage/proposals/:id/accept`、`/reject`（`:1279`、`:1338`） |
| 會計政策變更 | `PATCH /policy/policy-set`（`:340`） |
| 科目對照變更 | `PUT /policy/coa-mapping`（`:416`） |

其餘寫入只需 session 並記錄 actor。

流程沿用 onboarding 所有權證明的既有模式（`onboarding/challenge.ts`、`verify.ts`）：

1. 前端先要一個一次性 nonce（綁帳號、公司、動作種類；5 分鐘）。
2. 前端依固定格式組出聲明並用目前連上的錢包簽 personal message。
3. 請求帶上 nonce 與簽名。後端**依自己收到的請求內容重建聲明**，不信任 client 送來的聲明文字。
4. 後端驗簽名、確認還原出的地址是這個 session 帳號名下未撤銷的憑證、消耗 nonce、執行動作、寫簽核紀錄——全部在同一個資料庫交易內。任一步失敗則整筆不生效。

聲明內容：版本、公司代號、動作種類、對象代號、請求內容的雜湊、nonce、到期時間。格式為人可讀的多行文字（同 `onboarding/message.ts`），並帶上本服務的固定識別字串，避免與其他應用的簽名互通。

- 缺簽名、簽名驗不過、地址不屬於此帳號、nonce 過期或已用、聲明與請求內容不符：回 4xx，動作不生效。
- 驗證時連不上鏈（zkLogin 驗證需要查鏈上資料）：回 5xx，不得當成驗證通過，也不得當成簽名無效。
- 驗證用 `@mysten/sui/verify` 的 `verifyPersonalMessageSignature`。已確認 2.19.0 單一函式涵蓋 ED25519、Secp256k1、Secp256r1、MultiSig、ZkLogin、Passkey。
- 稽核證據以「後端當下驗過並留下的簽核紀錄」為準（見 §8 V4）。

### 5.6 記帳地址

- 登記：成員貼上地址（選填標籤）→ 寫入記帳地址表。格式檢查要明確做（`0x` 加 1–64 個十六進位字元後正規化）；`normalizeSuiAddress` 不會丟錯，不能當驗證用。
- 移除：標記移除時間，不刪列。已入帳的事件不受影響。
- 清單的唯一來源是記帳地址表。`onboarding/sources.ts` 改為讀表；既有公司在遷移時把事件裡出現過的地址與 `DEMO_OWNED_WALLET` 回填進表。事件裡有、表裡沒有的地址，1a 不擋（接入閘門屬子專案 2）。
- 每個地址顯示「所有權已驗證／未驗證」。未驗證不擋任何流程。
- 選用的所有權驗證：沿用現有的挑戰與簽名流程，改為使用路徑上的公司、要求登入與成員資格，attestation 記下操作的帳號。

### 5.7 前端

- 新增：登入頁、建立公司頁、設定頁（成員、記帳地址、我的憑證）、頂列帳號選單。
- 既有三處 `ConnectButton`（`OnboardingWorkspace.tsx:18`、`TopBar.tsx:24`、`NavDrawer.tsx:126`）：頂列與抽屜改為帳號選單；連接外部錢包的入口移到「我的憑證」與錨定步驟。
- API 呼叫帶上 session cookie；收到 401 導回登入頁。
- 要簽的動作統一經過一個簽核 helper：取 nonce → 組聲明 → 用目前錢包簽 → 送出。

## 6. 安全（Red Team Protocol）

| # | 攻擊 | 防禦 |
|---|---|---|
| 1 | 跨公司讀寫：拿別家公司的事件、例外、提案代號打只有代號的路由 | 後端由代號查所屬公司再驗成員；路由註冊 allow-list；路由全表掃描測試 |
| 2 | 冒名登入：偽造或重放 JWT、錯的 aud、未驗證的 email、只有 JWT 沒有金鑰 | 驗 Google 公鑰簽章與 iss、aud、exp、email_verified；挑戰簽名加 Enoki 地址比對 |
| 3 | 簽名挪用：把對 A 動作的簽名拿去做 B 動作、換公司、換對象、重放 | 聲明由後端重建並綁公司、動作、對象、內容雜湊；nonce 單次使用且與寫入同交易；地址須為 session 帳號的有效憑證 |
| 4 | 成員競態：兩人同時互相移除變成零成員；被移除者用舊 session 繼續操作 | 「不可移除最後一位」與刪除同交易；成員資格每次請求都查 |
| 5 | session 攻擊：CSRF、session 固定、跨來源帶 cookie | cookie 設 httpOnly 與 SameSite；寫入檢查 Origin；登入後換發代號；CORS 改為設定檔列出的來源，不再是 localhost 正則 |

另：自由文字（公司名稱、地址標籤）輸出到頁面時防 XSS；長度設上限。

## 7. 驗收準則（可判定）

- C1 未裝錢包擴充功能的瀏覽器，Playwright 實走：登入 → 建立公司 → 邀請第二個 email → 貼地址 → 第二個身分登入後看得到同一家公司。登入使用測試注入的身分簽發者與測試錢包，不經真的 Google。
- C2 路由全表掃描測試：除公開清單外，每一條已註冊路由在未登入時回 401。新增路由若未宣告類別，測試轉紅。
- C3 跨公司負向測試：帳號 A 用自己的 session 打帳號 B 公司的每一類路由（含只有事件、例外、提案、對帳差異代號者），全部 404，且 B 的資料未變。
- C4（A10 的 S2）A 把 B 公司登記的地址登記到自己公司後，讀不到 B 公司的任何資料。
- C5 §5.5 表列的每個動作：缺簽名、簽名被改一個位元、用別的帳號的憑證簽、重放已用過的 nonce、聲明對象與請求不符——各回 4xx 且動作未生效；正確簽名回 2xx 並產生一筆簽核紀錄。
- C6（S1）每個 actor 欄位：請求 body 帶入偽造的 actor 值，落庫的是 session 的帳號。
- C7 登入負向測試：錯的 aud、過期、`email_verified` 為假、簽章不符、地址與 Enoki 查得者不同——皆 401，無 session。
- C8 成員：移除最後一位回 4xx；兩個並行的移除請求之後仍至少一位成員；被移除者的既有 session 下一個請求回 404。
- C9 地址：不合法格式回 4xx；重複登記回 4xx；清單只來自記帳地址表（刪掉表列後清單不含該地址，即使事件裡有）。
- C10 新建的公司（無鏈上錨定鏈）走到錨定步驟時回明確的錯誤碼，不是 500。
- C11 `npm run typecheck` 為 0；api、rules-engine、web 全量測試全綠並報數量，數量不低於開工時實跑基線（上次紀錄 api 756、rules-engine 156、web 545）。既有測試因加上授權而需調整者，改為帶 session 執行，不刪不 skip；確需刪除者在本文件修訂紀錄留痕。
- C12 每一條新守衛（授權、簽名、nonce、成員下限）都先在拿掉該守衛時紅過一次；測試輸入必須是只有該守衛擋得住的輸入。
- C13 原始碼掃描測試：正式程式碼中沒有任何讀環境變數以略過登入或簽名驗證的分支；正式的建置與啟動腳本不引用測試進入點（§9a）。
- C14 剛建立、沒有任何事件的公司：每條讀取路由回 2xx 與空資料；Playwright 逐一打開各 workspace，沒有錯誤畫面與 console error。
- C15 登入用的 JWT 缺 `email` 或 `email_verified` 時回 401。

## 8. 待驗證事項（實作的第一個任務，先驗再往下做）

| # | 待驗 | 驗不過的退路 |
|---|---|---|
| V1 | 後端用 `verifyPersonalMessageSignature` 加專案現有的 gRPC client 能驗 zkLogin 的 personal message 簽名 | 改用 Sui GraphQL 的 `verifyZkLoginSignature` |
| V2 | 本專案的 dApp Kit（`@mysten/dapp-kit-react` ^2.0.0、`@mysten/sui` 2.19.0）下，Enoki 錢包的 `getSession` 在 testnet 確實回傳 `jwt`（型別上是選填） | 改走 §3 做法 2（`EnokiClient` 的 nonce 與 zkp 端點，1.1.1 型別已確認存在） |
| V3 | 證明的有效期（`additionalEpochs`，0–30）設多少、過期時前端如何得知 | 取保守值並在簽核失敗時提示重新登入 |
| V4 | 過期後，先前存下的 zkLogin 簽名是否還能被第三方重新驗證 | 不影響 1a：證據以簽核紀錄為準。結果記入文件供子專案 9 使用 |
| V5 | Enoki 的價格與用量上限 | 記錄即可，不擋 1a |
| V6 | 加上 `scope: 'email'` 後，Enoki 錢包取得的 Google JWT 確實含 `email` 與 `email_verified`，且 Enoki 的證明服務接受這個 JWT | 改走 §3 做法 2，自己發 OAuth 請求並指定範圍 |

V1、V2、V6 需要使用者提供的 Google OAuth 用戶端 ID 與 Enoki API key，並由使用者在瀏覽器實際登入一次。金鑰只放本機環境檔，不進版本庫，不寫進任何筆記檔。

## 9. 留給實作者決定

- 表名、欄位名、遷移寫法（沿用 `schema.sql` 加 `db.ts` 的既有模式）。
- session 效期、cookie 細節、開發環境下前後端不同埠的處理（代理或跨來源憑證）。
- 既有約 756 個 API 測試與 545 個前端測試如何批次補上登入情境（共用 helper）。
- Enoki 套件版本（需與 `@mysten/sui` 2.19.0、`@mysten/dapp-kit-react` ^2 相容；使用者其他專案的組合是 enoki ^1.0.8–^1.1.1）。
- 登入頁與設定頁的版面，沿用現有樣式即可。

## 9a. 兩個結構性約束〔C〕

- **測試接縫**：後端的組裝（現在寫在 `server.ts` 頂層）改成一個接受依賴的工廠函式。正式進入點只組裝真的依賴（Google 公鑰驗證、Enoki 地址查詢、鏈上驗簽）。E2E 用一支放在測試目錄、不進正式建置與啟動腳本的測試進入點，注入假的身分簽發者、假的地址查詢與測試錢包的驗簽。這不算免登入通道：測試進入點同樣要走完整的登入與簽核流程，只是換掉外部依賴。C13 的原始碼掃描範圍是正式程式碼目錄（`services/api/src`、`web/src`），並另外斷言正式的建置與啟動腳本不引用測試進入點。
- **部署拓撲**：前端與 API 以同一個來源對外（API 掛在同站的路徑下，由反向代理或同一個伺服器提供）。session cookie 用 `SameSite=Lax`、httpOnly，寫入請求檢查 Origin。若日後要拆成不同網域，需改為 CSRF token 並重審 §6 第 5 項，屆時修訂本文件。

## 10. 與上層文件的差異（核可後同步）

- `tasks/spec.md` G1：「登入即 zkLogin」改為帳號與憑證分離（rev3 補三已記）。
- `tasks/spec.md` G3 移到 1c；錨定改動移到 1b；email 與 passkey 移到 1d（rev3 已記）。
- 總綱 §7「綁定不代表擁有」在本文件 §5.6 落實；查核包與錨定上的「所有權未驗證」標示屬子專案 9 與 1b。

## 修訂紀錄

- 2026-12-06 收尾 dual-review 修訂（controller 裁決）：(1) §5「連接外部錢包的入口移到我的憑證與錨定步驟」的後半句在計畫中漏掉、十二個 task 都沒做，由外部審閱者發現；已補做（commit `b4bca3c`）：錨定步驟在沒有連外部錢包時顯示說明與同一個錢包選擇器，連上後顯示正在用哪個錢包錨定；「Anchor on-chain」按鈕的可按條件不變。(2) 依專案規則補上後端與前端的 monkey 測試（`f68c398`、`e83b82e`），測試打出並修掉的行為：請求內容無法解析、型別錯誤或過大時一律回 4xx 而不是 500；長度錯誤的簽名回 401 而不是 503；鎖帳與重開的 `periodId` 必須是非空字串（原本空字串會讓實際重開的期間與簽名聲明的對象不同）；被簽的請求內容不得含 JSON 無法表示的數字或超過 64 層巢狀（原本 `1e999` 與 `null` 雜湊相同）。前端對身分與公司相關的回應加上形狀檢查，形狀不對時顯示錯誤而不是當掉。(3) 驗收準則 C8 的「並行移除」原本只有循序測試，已由 `monkey.tenancy.test.ts` 補上真正並行的案例。C1–C15 與測試的對照表在 `.superpowers/sdd/2026-12-05-identity-tenancy-1a/task-13-report.md`。
- 2026-12-05 實作期修訂（Task 7 審閱發現，controller 裁決）：§5.4 邀請已有帳號的 email 不再「直接轉為成員」。原因：回應的 `member`／`invited` 之分讓任何登入者都能探測某個 email 有沒有帳號，而且對方會在毫不知情下立刻出現在別人的公司裡。改為一律建立邀請、回應一律 `invited`，於對方下次登入或下次 `GET /entities` 時生效。**未解決、待使用者裁決**：受邀即自動加入是原設計（使用者核可），代表任何登入者都能建一家公司並把任意 email 拉進去，對方會在公司切換器看到它；要不要改成需要對方明確按「接受」，是產品決定。另：示範公司的 seed 邀請對每個設定的 email 一生只發一次，被移除或被撤銷後不因重啟而重新邀請。
- 2026-12-05 實作期註記（Task 5 審閱發現，未改行為）：重開期間的 `requested_by` 與 `approved_by` 現在都記同一個登入者的 email，稽核列看起來像「有人核准」，實際是自我核准。這是 N2（多人核准下一期）下的既定行為，職責分離**尚未解決**，不得解讀為已具備覆核。另：因請求而觸發的自動過期清掃（列出提案、接受提案時順帶把過期提案標記 stale）會把當下操作者的 email 記為 `decided_by`，語意上偏弱，留待使用者裁決是否改記系統身分。
- 2026-12-05 實作期修訂（Task 2 審閱發現，controller 裁決，收緊方向）：§5.1 的 email 後備比對改為「僅在該帳號尚無同一提供者的登入身分時才掛上」，否則 409 `IDENTITY_CONFLICT`。原因：不同的 Google sub 帶同一個已驗證 email（例如被回收的 Workspace 信箱）可藉此進入既有帳號並把自己的地址綁成憑證；挑戰簽名擋不住，因為驗的是攻擊者自己 JWT 解出的地址。代價：使用者刪除後重建同 email 的 Google 帳號會被擋，需人工處理。
- 2026-12-05 builder check（fresh-context，一輪）：補 Enoki 預設範圍只有 `openid`（§5.2、V6、C15）、新公司預設資料與空狀態（§5.4、C14）、測試接縫與部署拓撲（§9a）。抽查的程式碼引用全部屬實。
- 2026-12-05 初稿。brainstorm 期間助理修正自己先前的兩個提案：示範公司由「每人一份私有複本」改為「環境設定的成員清單」；「整批簽一次」延到 1d。
