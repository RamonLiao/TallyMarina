# Notes — 決策紀錄（含 why）

> 重要決策／結論寫這，含「為什麼」與「被否決的替代方案」，方便日後查問。
> 對應 spec 在 `docs/superpowers/specs/`，這裡保留 brainstorm 的取捨理由。

---

## 2026-06-24 — Phase 1 C：先做 Export，及 Export workspace 設計決策

### 為什麼三槽先挑 Export（policy / export / onboarding 三選一）
- **Export 脊椎契合度最高**：匯出的數字 client 端可重算驗證、anchored snapshot 當防偽憑證，demo 故事完整（鏈上證據 → 可信匯出）。
- Policy 多為 CRUD/設定、會牽動既有 rules-engine 行為（風險高、脊椎弱）；Onboarding 偏一次性流程、已有 buildRegistry/bootstrap 後端基礎、控制面深度低。三者獨立，各自一輪 spec→plan→SDD。

### Export 範圍與格式決策
- **Q1 消費者/目的 → C（兩者都要）**：① ERP-import CSV ＋ ② verifiable audit bundle。C = A(餵 ERP) + B(可驗證帳冊包) 的聯集，同一次匯出兩種產物。
  - 否決理由：單做 A 脊椎弱（人家系統不驗 merkleRoot）；單做 B 少了「能接進現有 ERP」的會計實務說服力。
- **Q2 ERP CSV 格式數 → A（單一通用 General Journal CSV）**：date/account/debit/credit/memo/reference 標準欄位，多數 ERP 吃得進。
  - 否決多家具名格式（QuickBooks IIF/Xero/NetSuite）：每家 schema 都是坑、demo overkill，力氣留給 bundle 脊椎（YAGNI，呼應「別過早抽象/堆格式」）。
- **Q3 bundle 內容**：journal.csv ＋ trial-balance.csv ＋ manifest.json（entityId/periodId/產出時間/各檔 sha256/anchored merkleRoot/snapshotId/鏈上 tx digest/explorer link）＋ VERIFY.md（收件人自驗教學）。
  - **驗證兩層**：L1 內部一致（trial balance 由 journal 重算，drift fail-loud 不出包）；L2 鏈上防偽（manifest.merkleRoot 必須 == 該 period 已 anchored snapshot 的 merkleRoot）。
- **Q3(a) inclusion proof → 含**：收件人能驗「某 JE 確實在此 merkleRoot 下」，複用 Audit workspace 既有 `web/src/lib/proofVerify.ts`。
- **Q3(b) 未 anchored period → 出 draft 但浮水印 UNVERIFIED**（不擋下、不假裝有鏈上背書；fail-loud 明標）。
- **Q4 組裝位置 → A（純前端組裝、零新後端 endpoint）**：瀏覽器 fetch 既有 `/journal` + `/anchors` → client 算 trial balance / 各檔 sha256 / 組 manifest / 打包下載。脊椎最純（瀏覽器獨立產出且自驗，後端不碰 bundle）。
- **Q4(a) 打包 → 單一 .zip 下載**（一個 .zip 才像可寄出的帳冊包，manifest 內 hash 對應同包檔案才合理）。
- **Q4(b) trial balance 是否加後端 parity test → 否，純前端算**。
  - **Why**：parity test（如 recon 的 netByCoinType vs origMemo byte-identical）值得，是因為**後端那個數字 enforce gate**（擋 freeze），前後端分歧會造成「看到一個數、gate 用另一個數」的信任崩。但 export trial balance **不 enforce 任何 gate**，完整性由①借貸恆等自檢（不平 fail-loud）②收件人可重算 兩層保證，後端 parity 對收件人驗證能力零貢獻。為「不 enforce 任何事」的衍生物蓋 enforcement 級機制 = 過度工程（Rule 2）。純前端算反而天然保住 single source（trial balance 與 ERP CSV 同源 journal）。哪天 trial balance 變成某 gate 輸入，再補不遲。

### 已定（present design 後）
- UNVERIFIED draft 浮水印：bundle 本體烙印（檔名 / manifest.verified=false+anchor:null / VERIFY.md 警語）+ UI 全卡面處理（非只 badge）。
- zip lib：**fflate**（zipSync）；BCS 用既有 @mysten/bcs。
- 不限定 LOCKED：read-only、用 verified/draft 旗標區分（verified-onchain 才算 verified，verified-pending 併入 draft）。

### 2026-06-24（同日稍後）— 三角度 review 整合 + 決策 A（全閉環）
三份並行 review（sui-architect / 資深會計師 / frontend-design）全回，整合進 spec v2。重大發現：

- **命門（兩份 review 同源交會）**：bundle「可驗證」原本沒閉環。
  - sui-architect C1：`proofVerify` 從**後端給的 leafHash** 開始摺 root，收件人無法從 journal 內容自算 leafHash → CSV↔leaf 只靠後端斷言，後端可塞對不上的 CSV 而每關照過。
  - 會計師 I5：inclusion proof 只證 **existence+integrity，不證 completeness**——可給每筆 proof 都過、卻故意漏幾筆的 bundle。
- **決策 A（使用者拍板）= 全閉環**：
  - **L2 leaf binding（新增層）**：web 鏡像 `rules-engine/core/leafCodec.ts`（`leafEncode.ts`），client 重算 leafHash 並斷言 == 後端值；**byte-identical + parity test 釘死（merge gate），比照 recon netByCoinType parity**。leaf preimage 全欄位（idempotencyKey/reversalOf/lines[account,side,amountMinor,origCoinType,origQtyMinor,priceRef,fxRef,leg]）→ bundle 加 canonical `journal.json` 當重算來源。
  - **completeness 斷言**：manifest 加 `bundledJeCount` == snapshot `anchoredLeafCount`。
  - 注意 D1 例外：activity totals 不加後端 parity（不 enforce gate），但 **leafEncode 要 parity**（它是 byte-identical 正確性邊界，性質不同）。
- **會計師其他真缺口（已補 spec）**：
  - C1 命名：`trial-balance.csv` → `account-activity.csv`，明標「period activity 非 balance trial balance，opening balance deferred」（會計用詞錯誤，懂行一問就破功）。
  - I3：`amountMinor ≥ 0` invariant + fail-loud（方向只由 side 帶，負額炸 ERP import）。
  - I6/I7：journal.csv 加 `reversalOf` + `priceRef`/`fxRef` 欄（正好與 leaf preimage 欄位重疊）。
  - I4：加 `quantity-recon.csv`（by coinType acquired/disposed/net）——crypto 子帳核心，數量對帳才是審計驗 existence 起點。
  - I1：CSV 加 book-header 區塊（CSV 脫離 ZIP 仍有 context）。
- **sui-architect API-shape 修正（避免 plan 踩雷）**：真 `InclusionProof` = `{idempotencyKey, leafIndex, siblings:[{hash,position}], merkleRoot}`；proof 是 **per-JE N 次 fetch**（無 bulk endpoint）；`AnchorDTO` 無 periodId → join `snapshot.periodId` 取 latest non-superseded FROZEN，ambiguous/superseded fail-loud；manifest 不可 hash 自己；hash over final bytes（UTF-8/`\n`）；欄位真名 `digest`/`explorerUrl`。
- **frontend-design（已補 spec UX 決策）**：verified/draft **全卡面非顏色處理**（austere navy vs dashed cream + glyph，非 button-side badge）；**下載前自驗摘要為必要 §**（改變 buildBundle contract：回傳 summary 顯示值，不只 throw）；借貸不平錯誤態顯示實際數字+delta；空 period = nil return 用吉祥物（非 error）；hash UI 永不截斷。

spec v2 path 同上；待使用者 review 後進 writing-plans。

## 2026-07-03 四視角架構審查（會計/SUI/全端/AI）

完整報告：`reviews/architecture-review-4lens-2026-07-03.md`。
核心結論：設計層（rules-engine、merkle、audit_anchor.move）達 spec 水準；所有 Critical 集中在 services/api 的 demo stub 層（period lock 鎖不住、Suspense fail-open、合成 lot、maker-checker 零 enforcement）；AI 成色 3/10——分類結果在 posting path 是裝飾性的（buildRuleInput 不讀 finalEventType），是 Agentic Web 賽道最大風險。
修復優先序：F2/F1（AI 接進 posting path + 自動化）→ C1/C3（lock guard、刪 Suspense fallback）→ F3（AUTO 改 deterministic allow-list）→ S2（Move version gate）→ SDK 版本統一+workspaces。C2/C4/H2 為 demo→production 分水嶺，賽後做。

## 2026-07-03 修復完成（審查 5 優先項全落地）

全部驗收（fresh-context verifier 實跑）+ 兩輪 review（獨立 subagent + sui-security-guard on Move diff）通過：
1. **F2+F1**：`buildRuleInput` 用 finalEventType/finalPurpose 覆蓋 raw（AI 維持 suggestion-only）；`POST /ingest` 自動 classify 全部 INGESTED events（含並發 StateError skip）；per-event classify 冪等化；decide 驗 eventTypeSchema enum。
2. **C1+C3**：run-rules/decide 加 PERIOD_LOCKED 409 guard + engine 層 periodOpen 動態解析（雙層防禦）；Suspense fallback 刪除、resolveCoa fail-closed 回 null；**附帶修掉審查沒抓到的死規則 bug**——舊 DEMO_COA_RULES 的 L1 leg 名與 rules engine 真實 leg 名（ACQUISITION/EXPENSE/DISPOSAL…）完全不匹配，之前所有 JE 都在走 fallback。web policy workspace 適配 defaultAccount:null。
3. **F3**：AUTO = raw type ∈ allow-list(RECEIPT,PAYMENT) ∧ LLM agreement ∧ confidence≥threshold。GAS_FEE/SWAP/INTERNAL_TRANSFER 永遠 NEEDS_REVIEW（demo 若加此類 event 需人工 decide 才會 post——runbook 注意）。測試 stub 改「誠實 mock」（從 prompt 抽真實 eventType，抽不到就 throw）。
4. **S2**：見 move-notes.md 2026-07-03 節。**重要：需 fresh publish**（struct layout change），部署時要重建 chain + 更新 env。
5. **Workspaces**：root package.json（6 workspaces）、@mysten/sui 統一 2.19.0（web 側 dapp-kit 解析 2.20.1 同 major）、ingestion CLI SuiClient→SuiJsonRpcClient（v2）；各包 package-lock/node_modules 已清，單一 root lock。

最終數字：anchor-svc 69/69、ingestion 35/35(+2 env-skip)、rules-engine 111/111、snapshot-svc 44/44、api 205/205、web 401/401、Move 20/20，tsc 全乾淨。
未 commit；未跑 web e2e（Playwright）——commit 前要跑（UI 有小改：policy workspace defaultAccount 顯示）。
賽後 backlog：C2（period 歸屬）、C4（lot store）、H2（snapshot 持久化）、exception-triage agent + memwal（AI ROI 項）。

## 2026-07-04 Exception-Triage Agent 關鍵決策（why）
- **accept guard = ANCHORED_READ_ONLY + PERIOD_LOCKED（比 manual disposition 嚴）**：spec B1 原判「與 manual 一致、lock 靠 sweep」，外部獨立 review 證明 sweep 推理不成立（假 periodId 繞過 + LLM await 間隙 TOCTOU）→ 改三層：run route 釘死 DEFAULT_PERIOD（單期 demo，C2 period 歸屬本來就 deferred）、runTriageOnce insert 前重驗 lock/anchored、accept 對 locked 409+stale。manual path 維持原語意（disposition 是 audit overlay 非 journal write）。
- **materiality gate 是 code 不是 LLM**（CPA F5）：`TRIAGE_MATERIALITY_THRESHOLD`（預設 1000），`Math.abs(amt)`+嚴格 decimal pattern，null/空/非數字 amount 一律 fail-closed 拒絕 dismiss/IMMATERIAL_WAIVED。agent 對 RULES_FAILED 永遠禁提 dismissed（dismiss blocking 例外 = 交易不入帳卻解鎖關帳，留人工）。
- **假性 resolve 擋法**：accept `resolved`×RULES_FAILED 時 live projection 仍有該 exception = evaluate() 仍 fail（collectExceptions 內建）→ 409 STILL_FAILING，不需額外呼叫 evaluate。
- **AI provenance 進權威表**（CPA F1）：`exception_disposition(+log)` 加 `source`/`proposal_id`，審計師不用跨表 join 就能抽 AI-assisted population。accept 的 decided_by 記人（demo-controller），proposal id 進 log。
- **rejected cooldown = 永久跳過（簡化版）**：外部 review 指出實為 kill switch——有意的第一輪簡化，memwal 輪用 context-hash 比對 refine；reject 收 optional note 當訓練訊號。
- **accept 失敗一律 revert stale（非還原 proposed）**：審計誠實優先（accepted-無-disposition 是說謊）；transient 失敗犧牲該 proposal（stale 不觸發 cooldown，agent 可重提）。prod 前可再細分。
- **已知 deferred**：/triage/run 無 auth 可燒 LLM quota（全域 mock-until-auth 一致）；TRIAGE_INTERVAL_MS 無下限；mid-round lock 後剩餘迴圈仍呼叫 LLM（正確性無損，浪費 quota）；scheduler 無直接單元測試（default-OFF 由 config 測 + server.ts 才啟動保證）。

## 2026-07-04 Triage Memory 第二輪（memwal）關鍵決策（why）
- **記憶只進 prompt，不進 gate（核心不變式）**：recall 出的 precedent 只 render 成 few-shot 文字注入 prompt，`validateProposal` deterministic fail-closed gate **完全不碰記憶**。理由：記憶是 advisory（human 過往決策的 precedent），可被污染（memwal 是跨 session 可攜、外部可寫）；若讓它影響 gate，等於把 LLM+外部記憶接進金流放行路徑。被下毒的「always dismiss」precedent 仍過不了 `BLOCKING_DISMISS_FORBIDDEN`（非 vacuous 測試釘死）。
- **write-back 只在人工 accept/reject 之後（propose-only 保留）**：`remember()` 全 repo 僅 accept route(`routes.ts:584`)、reject route(616) 兩個 call site，且是 fire-and-forget（不擋 API 回應）。recall 路徑（產草稿時）不寫回 → agent 依舊只提案，記憶只從**已人工裁決**的樣本學。訓練訊號：accept=正例、reject(+optional note)=負例。
- **fail-open 且誠實 provenance**：memwal 逾時/掛掉 → fallback 到 local memory，但 `servedBy` 誠實記 `'local-fallback'` 不謊稱 memwal（`b98c40f`）。理由：記憶是加分項，絕不能因為記憶層故障就擋住 triage 或 API；但 audit 欄位不能說謊（跟第一輪 accept-非原子的審計誠實同原則）。`recall_context` persist 也在 fail-open 時據實記來源、escape/truncate few-shot、bound size 並從 list DTO 剝除（避免大 blob 進列表）。
- **預設 off**：`TRIAGE_MEMORY_MODE` 預設 `'off'`（OffMemory no-op），非法值才啟動期 fail-loud throw。demo 才設 local/memwal。理由：記憶未經長期驗證，預設不啟動；config 錯要在啟動炸不要 runtime 靜默降級。
- **Task 1 lock 意外**：`--legacy-peer-deps` 全樹 re-resolve 把 `@testing-library/dom` peer tree 從 root lock 剝掉（`npm ci` 會炸 web render 測試）→ 改 pin `@mysten/seal`+`walrus` 到 exact 1.2.1（peer 接受 ^2.19.0）、restore lock、plain `npm install`（零 ERESOLVE）。順帶消掉 seal/walrus 想要 ^2.20.1 vs 專案 pin 2.19.0 的潛在漂移，且**不需 bump sui**。
- **已知 deferred**：npm audit 11 vulns（memwal beta 依賴樹，4mod/6high/1crit）——beta SDK 現況，記錄待賽後評估。
- **⚠️ 流程誠實記**：SDD ledger（`.superpowers/sdd/progress.md`）對 triage-memory 只寫到 Task 1 complete，Task 2–9 逐 task review + 最終 whole-branch/dual-review **無留痕**。git 有全部 task commit + 3 個 review-caught fix commit（`b98c40f`/`1cffe9e`/`ea6f080`）+ monkey suite（`4c2e40e`），且 2026-07-04 於 merged main 補跑 fresh-context verifier PASS（api 311、web 415、tsc 0、build 0，read-back 證 propose-only+fail-open）——但 merge 前逐 task gate 無從追認。

## 2026-12-05 產品方向重對準 v2 關鍵決策（why）
權威：`docs/superpowers/specs/2026-12-05-product-reaim-stablecoin-design.md`；可判定摘要：`tasks/spec.md`。
- **觸發**：使用者點名對標 StableBook（橙星，https://orgstar.tech/zh/）。查證後修正前提：法規不是空白而是成形中（台灣 2026-05-29「穩定幣交易會計處理之指引」+「持有加密貨幣內部控制制度指引」已讀證交所新聞稿、指引全文未讀；FASB 約當現金 ED 2026-08-18 未定案）。
- **定位 = 穩定幣收付主打、全資產引擎為底**（使用者）：切入點跟市場正在發生的事，已建的 FIFO/重估/TB 當 StableBook 沒有的延伸；不拆任何已建功能。
- **全球而非台灣優先**（使用者的鏈/幣別/ERP 答案推得，已唸回確認）：鏈 Sui → EVM → Tron；本位幣每家公司可選、USD 先做再 TWD/JPY/EUR/GBP/CNY；ERP 可選清單 + CSV。台灣指引四案例只當第一組 golden test。
- **本位幣可選（非固定 USD）的 why**：USD 本位下 USDC ≈ USD、無兌換損益，穩定幣會計價值很薄；非美國公司持有 USDC 時「外幣金融資產 vs 無形資產」的差別才顯現在帳上。
- **證據層先輕量（對象/事由/附件 + 現有 Review 單人確認）**：多人核准需要帳號/角色/權限 = 把 RBAC 拉進主線，排下一期。付款前核准其實發生在託管/多簽系統，之後可匯入多簽簽署人當核准證據。
- **入口改 Google/email + zkLogin、記帳地址唯讀綁定**：財務人員沒有 Sui 錢包；簽名機制與錨定故事不變；登入身分與記帳地址分開後 EVM/Tron 地址可直接加。
- **路線 = 先做完整產品（十個子專案，含 DeFi、EVM、Tron）再去談**（使用者，推翻助理建議的「影子月結先行」）：Bucket/Scallop/LiquidLink 是早期對象與投資合作對象，主客戶是較大團隊與一般公司。「真實公司跑完一次月結」降為合作階段目標。
- **三大表 = 只加「報表影響」頁**（數位資產相關報表列；現金流量表只做現金及約當現金調節）：回應使用者原始痛點（入三大表、科目比對），又不變成 ERP。
- **未決**：時程與人手；是否先做一次不展示產品的需求訪談（助理建議做）；LiquidLink 持倉資料能否當子專案 2 的資料來源。
- **未同步**：`docs/specs/business-spec-v1.md`、`accounting-spec-v1.md` 正文尚未依 rev4 改寫，只加了開頭註記。
- **spec 挑戰審閱（fresh-context，一輪）= REVISE**：主要發現已併入 `tasks/spec.md` rev2——助理提議被掛在「使用者已確認」下（改加出處標記）、N4 與 G2/G4 衝突（改為「綁定地址持有的資產與部位」+ 所有權未驗證標示）、S3 與未登入驗證頁矛盾（驗證頁只驗貼上的分錄與 proof）、五條 goal 無驗收覆蓋（補 A9/A10）、grep 型驗收太粗（改行為測試）。rev2 未再送第二輪審閱；使用者 2026-12-05 確認 rev2。

## 2026-12-05 子專案 1 brainstorm 裁決（進行中，設計文件未寫）
- **現況盤點（scout ×3）**：寫入 API 零身分檢查、actor 寫死 `demo-controller`、GET 知道 entityId 就能讀；無使用者表、無建立公司 API、無地址表（地址清單由事件推導）；期間只有季、無期間表。上方 12-05 節「簽名機制不變」對不上 code——確認與鎖帳現在沒有簽名，G1/S1/S3 是新建一層。
- **成員模型 = 多人、權限相同、email 邀請**（使用者選 B）。助理自定可推翻：受邀者以已驗證 email 比對入會；任一成員可邀請與移除，最後一位不可移除；成員異動留紀錄。
- **錨定權 = 根治版：鏈上簽署人名單取代單人 AnchorCap**（使用者問根治後核可）。Why：病根是合約把錨定權做成單人持有的憑證，但權力屬於一群會變動的人；「服務代簽」把權力交給我們、「指定簽署人」假裝公司只有一人，都是繞路。含：名單與異動上鏈、錨定事件記簽署者、帳號遺失可由其他簽署人救、gas 代付。成員地址要首次登入後才算得出 → 入會與鏈上授權是兩段。
- **拆成 1a／1b**（使用者核可）：1a 登入、授權、公司與成員、貼地址、期間切換；1b 合約改動、代付 gas、登入身分錨定。1b 完成前錨定保留現有錢包路徑。
- 未驗證、已排除：1-of-n 多簽地址持 cap 的不改合約變體（zkLogin 能否當多簽成員、代付是否支援未查；成員異動地址就變、上限 10 人）。
- **1a 貼地址 = 只登記**（使用者選 A）；一般代幣收付的自動抓取明寫為子專案 2 的第一段（使用者確認）。現況：ingestion 寫 Postgres、API 事件表在 SQLite，兩者沒接上；API 資料只來自 seed fixture 與 `POST /entities/:id/events`。節點歷史約 25 天，更早的來源留給子專案 2 定案。G13 所稱「通用 CSV import」在 API 路由裡沒找到入口（只粗查，未確認不存在）。
- **期間 = 根治版**（使用者「選根治」）。病根：期間不是資料而是散在各處的公式（季別由時間戳即時算 `rules-engine/src/core/period.ts:17`、重估截止寫死四個季末 `pricePointStore.ts:30`、`DEFAULT_PERIOD` 靜默 fallback `routes.ts:1181/1216/1516`）。根治：期間表為唯一權威，事件歸期、重估截止、鎖帳、快照、報表全部查表；月為基本粒度，季與年是彙總。助理所定可推翻：獨立成 1c、期間切換（G3）自 1a 移入 1c（避免 1a 先蓋一個季切換器之後重做、也避免「表」與「公式」兩個來源並存）、順序 1a → 1c → 1b；會計年度起始月與公司時區留到 1c 的 brainstorm。
- **登入與簽名分離 = 根治版**（使用者核可）。病根：zkLogin 把「你是誰」與「用什麼金鑰簽」綁成一件事，而可用的登入方式由 Sui 協議層白名單決定（官方文件 2026-12-05 查：testnet 與 mainnet 可用 Google、Apple、Facebook、Twitch、AWS 租戶〔逐租戶開通〕；Microsoft、Slack、Kakao 僅 devnet；Auth0、Okta 審核中；無原生 email）。根治：帳號（以已驗證 email 識別）對多個登入方式、對多個簽名憑證（zkLogin／passkey／錢包，皆為 Sui 原生地址）。已驗證：已安裝的 `@mysten/sui` 2.19.0 `verifyPersonalMessageSignature` 單一函式涵蓋 ED25519、Secp256k1、Secp256r1、MultiSig、ZkLogin、Passkey，後端驗證只有一條路。附帶好處：帳號遺失可由第二憑證救、1b 的鏈上名單只存地址不受憑證種類影響、Playwright 可用虛擬驗證器跑真的 passkey 簽名驗證。助理所定可推翻：1a 交付 Google 加 zkLogin 與既有錢包憑證，email 驗證碼加 passkey 獨立成 1d。已否決的反向想法：全員一律 passkey 簽名（更簡單，但 R6 定了 zkLogin，且 Google 使用者無感簽名是實際好處）。
- **1a 做法 = Enoki 錢包整合**（助理所定；使用者表示其他專案用 Enoki 無問題，未直接點選）。原推薦「自己掌握 OAuth、Enoki 當後端」的理由是拿不到 JWT，查 `@mysten/enoki` 1.1.1 型別後不成立：錢包有 `enoki:getSession`，`ZkLoginSession` 含 `jwt?`；`EnokiClient.getZkLogin({jwt})` 回傳 `salt`（可搬離）。全自管在 testnet 不可行：證明服務只收白名單用戶端 ID（使用者 BUSHIDO 專案 lessons）。使用者其他七個 Enoki 專案皆走 `registerEnokiWallets`／`enokiWalletsInitializer`，**無一在後端驗 zkLogin 簽名、無一有繞過 Google 的測試** → 列為 1a 實作第一步的待驗證項（設計文件 §8 V1–V5）。沿用的坑：`redirectUrl` 要釘死、autoConnect 會跳過登入頁、埠號漂移造成 redirect 不符。
- 1a 設計文件：`docs/superpowers/specs/2026-12-05-identity-tenancy-1a-design.md`（草案，待 builder check 與使用者核可）。助理修正自己的兩個提案：示範公司不做私有複本（`events.id` 全域唯一會撞號、複本無鏈上錨定鏈），改由環境設定的 email 清單當成員；整批簽名延到 1d。
- **示範公司只有被邀請的人看得到**（使用者選 A）：不設公開唯讀的公司類別，授權規則無例外。builder check 一輪：抽查的程式碼引用全屬實；最重要的發現是 Enoki 錢包預設只要 `openid` 範圍，JWT 不含 email，須加 `extraParams.scope`。

## 2026-12-05 子專案 1a 實作期裁決（SDD，controller 所定；完整軌跡在 `.superpowers/sdd/2026-12-05-identity-tenancy-1a/progress.md`）
- **email 後備比對收緊**（Task 2 審閱）：只有帳號尚無同一提供者的登入身分時才掛上，否則 409 `IDENTITY_CONFLICT`。Why：不同 Google sub 帶同一已驗證 email 可接管帳號；挑戰簽名擋不住。設計 §5.1 已修訂。
- **錨定路由跨公司漏洞**（Task 4 審閱 Critical）：`anchor/prepare|confirm` 用 body 的 `snapshotId` 全域取快照、未比對公司 → EA 成員可把 EB 的快照標成已錨定。修法：別家公司的快照視同不存在。教訓：授權層只驗路徑上的公司，處理函式用到的每個次要代號都要在查詢裡用公司限定；跨公司測試要有「自己的路徑＋別人的物件代號」這一型。
- **邀請不再直接加入已有帳號的人**（Task 7 審閱）：一律建立邀請、回應不區分；於對方下次登入或下次 `GET /entities` 生效。Why：回應差異可探測帳號存在。設計 §5.4 已修訂。**未決（使用者）**：受邀即自動加入 vs 需明確接受。
- **示範公司 seed 只做一次**（Task 7、8）：成員邀請與地址登記對每個 email／地址一生只做一次，被移除後不因重啟復活。示範 fixture 的事件地址 `0xacmeTreasury` 非合法 Sui 地址，seed 原樣登記並於啟動警告；不改 fixture（會連動已錨定的 merkle root）。
- **每次登入都經過 Google**（Task 9 審閱 Critical）：Enoki 錢包留有帳號時 `connect` 會直接回傳、`getSession` 回舊 JWT → 共用瀏覽器第二人會以第一人身分登入。修法：登入前先用該錢包自己的 `standard:disconnect` 斷開、登出也斷開、加 `prompt=select_account`。
- **設定頁的錢包選擇不用 dApp Kit 的 `ConnectModal`**（Task 11 兩輪）：dapp-kit-react 2.1.5 的包裝元件沒有 `forwardRef`，React 18 下 ref 為 null，按鈕是空的；測試用 forwardRef 的替身遮住了。改用 `useWallets()` 自己列非 Enoki 錢包。
- **簽名失敗分三類**（Task 10）：使用者拒絕／沒有簽名者／其餘（附 cause，提示重新登入）。dApp Kit 的未連線錯誤是未匯出的匿名類別，正式打包後只能靠訊息比對。
- **UI 文字用英文**、不跑完整 frontend-design-rule 流程（視覺屬子專案 8）、Enoki 釘在 1.1.1 不升 `@mysten/sui`（前端 2.20.1、後端 2.19.0 並存）。
- **仍未驗證（要真金鑰）**：Google＋Enoki 真實登入、後端驗 zkLogin 簽名、真的錢包擴充功能、Safari 彈出視窗、鏈上錨定。E2E 用假身分服務＋Ed25519 測試錢包。

- **環境變數掃描改用語法樹**（Task 12，使用者 2026-12-06 裁決「C」）：文字比對版連續兩輪被複審找到漏網寫法（三元運算式、轉傳、別名），屬結構性問題；改用 TypeScript compiler API 以符號追蹤別名，範圍擴到 `services/*/src`、`web/src`、`vite.config.ts` 的 `define`。這是 1a 唯一超過「每 task 兩輪修復」上限的項目，第三輪由使用者授權。複審留 2 個擱置項（被排除目錄的檔案若被正式程式 import 不會被掃；白名單是名稱層級）。
- **教訓（流程）**：計畫漏掉設計 §5 的一句話（外部錢包入口要同時放在錨定步驟），十二個 task 的逐項審閱都沒發現，因為每個審閱者只拿到自己那個 task 的 brief；是外部輪審閱者從「畫面上那句提示指向一個已經不存在的按鈕」反推出來的。寫計畫時設計文件的每一句「改到哪裡」都要對到一個 task。

## 2026-12-06 子專案 1a dual-review verdict：Ship with B-nits
- **範圍**：branch `feat/identity-tenancy-1a`，base `dd2964f` → head `e83b82e`（29 commits）。未 push、未 merge。
- **計數**：int（SDD 逐 task 審閱）Critical 3（錨定路由跨公司、共用瀏覽器沿用前人登入、加外部錢包按鈕無作用）＋ Important 多項，全數修復，2 項擱置待使用者；security-review C0；ext（三位 fresh-context 審閱者，只給 diff 與規則）審閱者自評 C0／should-fix 22／nit 約 20，**controller 改判 C2**（缺 monkey 測試＝違反專案規則；錨定步驟缺外部錢包入口＝偏離已核可設計）；修復輪 1 後 scoped re-review：C0／B7。
- **外部輪的產出**：審閱者自己沒有評出 blocker，但兩個 C 都是從他們的 finding 來的；補做 monkey 測試後又打出 10 個真缺陷（後端 5、前端 5），其中兩個（`1e999` 與 `null` 同雜湊、空字串 `periodId` 讓簽名對象與實際作用的期間不同）正是外部審閱者標成 nit 的項目。Why 記下來：審閱者的嚴重度自評偏低，判 C/B 不能照抄；「規則說一定要做」的測試缺漏要當 C。
- **流程偏離（已向使用者揭露）**：外部輪用三個 general-purpose 審閱者而非 `/code-review`；實作時未先跑 `frontend-design-rule`／`taste-skill`；E2E 新增一個條件式 skip（`s5-audit.spec.ts:165`）。
- **未驗證**：真的 Google＋Enoki 登入、後端驗 zkLogin 簽名、真錢包擴充功能、Safari 彈出視窗、鏈上錨定、從鎖帳走到錨定的完整流程（E2E 伺服器裡鎖不了帳）。畫面最終驗收保留給使用者。
- **測試（controller 實跑，`e83b82e`）**：api 1616/1616（136 檔）、web 927/927（110 檔）、rules-engine 156/156、typecheck 0、web build 0、E2E `s7-identity` 8/8。
- **2026-12-06 使用者核可（「照你的建議吧」）**：(1) 子專案順序改為 1a → 1b → 1c → 1d。Why：1a 之後「用 Google 登入、不用裝錢包」只對了一半，錨定仍要外部錢包；1b 補上這一半，1d 只是多一種登入方式。(2) 「簽核用當下連著的錢包」的根治不在 1a 修，併入 1b 的設計（1b 本來就要重做錨定由誰簽，現在修一次之後又要改）。(3) 1a 先做 A 批（設定頁版面、切換器用詞、未選公司時的標題、掃描的兩個小洞），走 Light track；同時由使用者用真金鑰走查；兩件都過了再改寫兩個 commit 訊息、commit 文件、push、merge。
- **2026-12-06 A 批完成（Light track）**：`ed1b4d3`（設定頁表格、切換器用詞、未選公司時的標題）、`d77b58a`／`53b5a8c`／`95969ba`（掃描的兩個小洞）、`1a60daf`（舊式地址提示、標題位置）。計數：草案審閱 必改 7；`/code-review high` blocking 0、我判要修 3；scoped re-review C0／B2，其中 1 個 B 是我的規格造成的退步，已修。Why 記下來：(1) 表格要不要改成直排應該看「表格自己的寬度」而不是視窗寬度——視窗 769px 時側欄還在，表格只有約 415px，比 768px 時還窄；這是獨立審草案的人算出來的，我的第一版草案沒看到。(2) 用名稱樣式判斷「像不像模式旗標」時，方向要選「寧可多列管」：整詞比對看起來比較準，卻讓 `TESTMODE` 這種黏在一起的寫法漏掉。

## 2026-12-07 子專案 1b brainstorm 裁決（設計文件已核可）

- **名單異動 = 提案加他人核准**（使用者 12-06「以正式機構的執行方式」）。Why：錨定權屬於一群會變動的人，單一個人能改名單就等於那個人擁有全部權力。否決的做法：任一簽署人可加可移（一個帳號被盜就能把其他人全移掉）。
- **錨定也要第二人核准**（使用者 12-07 選 Y）。Why：編製與覆核分離是查核人員最先看的內控；提案機制既然為名單異動做了，多帶一種動作的增量不大；合約要重新發佈，現在一次做完比日後再發一版便宜。代價：前端多一個待核准清單，覆核人不動作就結不了帳。
- **N2 因此修訂**：簽署人名單與錨定的核准流程提前到 1b；其他動作的多人核准與 RBAC 仍排下一期。
- **做法 = 名單、門檻、提案都放在公司鏈物件裡**（助理所定）。Why：檢查與執行同一筆交易，名單變更後舊提案只要執行時重算。排除「鏈下收簽名、Move 內驗證」：框架的 `verify_zklogin_id` 已停用，驗不了 Google 登入的簽名。
- **按人算票**（助理所定）。Why：同一個人可有 Google 地址與錢包地址，按地址算等於一個人能自己核准自己。限制：鏈上證明不了兩個真人，成員代號對應哪個帳號是服務的紀錄。
- **簽署人不能被直接移出公司**（助理所定，獨立審閱發現）。Why：1a 允許任一成員單獨移除別人；被盜的帳號可以先把對方移出公司，對方進不了 app 就無法行使鏈上的否決。
- **延遲與否決只給兩人公司**（助理所定，獨立審閱發現）。Why：初稿的條件是「有資格的人數低於門檻」，三人公司門檻設 3 時，被盜的那個人可以永遠否決自己的移除案。
- **不留服務後門**（助理所定）。代價：唯一簽署人遺失帳號時鏈上救不回，只能另建新鏈。
- **待驗證的最大風險**：Enoki 錢包的 `signTransaction` 收 `Transaction` 物件並在內部重 build；代付交易要簽的是 Enoki 回傳的 bytes，重 build 後必須完全相同。與前端兩版 `@mysten/sui` 是同一處，列為實作第一個任務。
- 獨立審閱（以實作者角度）計數：9 題，全部由助理定案，無需使用者回答者 9。


## 2026-12-07 — 1b 執行中的裁決（細節與代價見 `.superpowers/sdd/2026-12-07-onchain-signers-1b/progress.md`）
- 全 repo `@mysten/sui` 釘 2.20.1（不是計畫的 2.19.0）。Why：`dapp-kit-core` 1.6.3 硬性要求 `^2.20.1`；把前端降版要連降三個套件並加 override；前端 2.20.1 是 12-06 真金鑰走查過的組合。助理所定。
- 合約延遲規則（設計 rev3）：名單異動後，仍需延遲的移除案重新起算 72 小時；新增事件 `RemovalDelayStarted`。Why：否則當事人可能零否決時間被移除；延遲起算無法從事件重建。助理所定。
- 合約迴避規則（設計 rev4）：別人提案移除你的任何一個地址時你迴避；自己提案換鑰匙照一般規則。核准綁定核准當時的成員代號。Why：紅隊證明多地址成員在兩人公司或門檻等於成員數時移不掉；三次審查都指出重新加入的地址舊核准會算成新成員的票。**使用者 2026-12-07 裁決**（兩題都選推薦項），並同意由助理把 V5 的丟棄式測試 package 發到 testnet。


## 2026-12-10 ~ 12-11 — 1b 執行中的裁決（Task 6 之後；細節與代價見 `.superpowers/sdd/2026-12-07-onchain-signers-1b/progress.md`）
- **真金鑰驗證 V1–V4、V6 沒跑就先實作**（**使用者 2026-12-10「繼續做完」**；當時 spike 沒有 `.env`）。做法：與 Enoki、錢包簽名相接的兩處走注入介面與替身，依 SDK 型別撰寫；V1–V4、V6 改列為 merge 前的關卡。代價：V1（錢包重 build 後 bytes 不同）或 V4（對非目前帳號的憑證簽名）不過時，要回頭改 `enokiSponsor.ts` 與前端簽名接縫。
- 待執行紀錄有效期用設定值 `CHAIN_TX_TTL_SECONDS`（預設 3600 秒），不是實測值。助理所定，V6 實測後替換。
- `anchors.package_id` 與 `legacy` 判斷改用「原始 package id」（覆寫計畫 Task 7 原文）。Why：合約相容升級後呼叫用的 id 會變，既有紀錄會全變 legacy、對帳重複寫入、下一次重編把錯的 `supersedes_seq` 寫上鏈。助理所定（review 提出）。
- `entities.chain_object_id` 不建唯一索引（設計 §5.2 已改文字）。Why：條件式更新加互斥鎖已保證一家公司一條鏈，寫入前核對 `entity_ref` 保證一條鏈不掛兩家公司。助理所定。
- 計畫外新增 Task 8b：鏈狀態多 `addCandidates`、`anchorVotesNeeded`；非簽署人只看得到自己的候選憑證。Why：前端列不出「可以加誰」，也不該自己猜錨定要幾票；不讓不能提案的人看到別人的憑證地址。助理所定。
- 成員有「加入他」的未結提案或進行中的加人申請時，不能被移出公司；加人交易執行前重查對象仍是成員。Why：否則已不在公司的人會被服務自己的代付加進名單（最終 review 的外部輪實際重現；Task 8 的 per-task review 當時只評 Minor）。助理所定。
- 導覽列待辦數量也算「我可以否決」的提案（計畫只寫「我可以核准」）。Why：否決是 72 小時的保護，只在設定頁看得到容易錯過。助理所定，可推翻。
- 前端走 `frontend-design-rule` 完整流程（1a 跳過，事後被認定偏離規則）：一份草案、獨立審閱、第 2 版後才實作；參考只用產品自己已驗收的畫面。
- Task 12 的測試基礎建設提前成 Task 12a。Why：Task 10 要在瀏覽器實點啟用與加人，但 E2E 伺服器原本到 Task 12 才有替身。
- 查證屬實：Sui 的相容升級會拒絕在已發佈的 enum 上新增變體，所以將來新增提案種類必須重新發佈，現有的鏈不會跟過去（合約註解已改正）。

## 2026-12-11 子專案 1b dual-review verdict：Ship with B-nits（只針對程式碼；尚未 merge）
- head `3876577`（分支 `feat/onchain-signers-1b`，自 `58c3d39`）。整合報告：`.superpowers/sdd/2026-12-07-onchain-signers-1b/final/dual-review.md`。
- findings 計數：int（per-task review，Tasks 6–12a）C 9（Task 6、7、11 各 2，Task 9 有 1 加修復輪帶進的 1，Task 12 有 1；全部在各 task 的修復輪修掉）／B 約 45；security review C 0；ext（三個 fresh-context opus，Move／後端／前端）C 7（後端 2、前端 3 加 1 條由 should-fix 升級、Move 1）／B 18／A 14。修復 1 輪（上限 2）：7 個 C 全部結案，三個 scoped re-review 皆 Approved，無新 C。security review 只在 `1efdb10` 跑過，三個修復 commit 之後沒有重跑（規則規定 scoped re-review 不重跑）。
- 外部輪抓到、per-task review 評低的兩條：前成員被加進名單（Task 8 評 Minor）、申請途中切換憑證會用另一個憑證簽（Task 10 評 Minor）。兩條都曾寫進 observations 沒修。
- 測試（助理在 `3876577` 實跑）：Move 142/142；anchor-svc 76/76；api 全量 1865/1865；web 全量 1193/1193；rules-engine 156/156；ingestion 54 過 2 skip；snapshot-svc 44/44；typecheck 0；web build 成功。E2E 全量（實作者在同一 commit 跑）：23 過、4 失敗、1 skip；4 個失敗（`smoke`、`s4-cockpit`、`stale-anchor`、`s6-onboarding`）在 1a 之前就存在。
- **未完成、merge 前必須做（都需要使用者）**：V1–V4、V6 真金鑰驗證；C9 在 testnet 實走；新畫面的視覺驗收（`.superpowers/sdd/2026-12-07-onchain-signers-1b/screens-1b/`，含 769–1023 寬的頂部列）；`tasks/observations.md` 的裁決。
- 使用者未親自跑 `/code-review ultra`（規則要求這類改動由使用者觸發）；外部輪改用備援做法。

## 2026-12-24 — 1b 真金鑰驗證（V1–V6）與 C9 testnet 實走

- **結果**：V1、V2、V3、V4、V6 以真金鑰通過（V5 已於 12-07 通過）；C9 由使用者用兩個 Google 帳號在 testnet 走完，四筆交易成功、gas 由 Enoki 代付地址支付。證據在設計 §8 各項與 §7 C9；結果檔在 `.superpowers/sdd/2026-12-07-onchain-signers-1b/v-results/`。
- **V6 實測：Enoki 只在申請代付後約 60 秒內接受執行**（59 秒過、73 秒回 400 `expired`、約 2 分鐘後回 404 `not_found`）。暫定值 3600 秒差 60 倍。處置：本機 `services/api/.env` 的 `CHAIN_TX_TTL_SECONDS` 改 60（C9 用這個值跑完）；程式預設（`services/api/src/config.ts:71`）與 `.env.example` 於 2026-12-24 經使用者裁決由 3600 改 60。Why：超過 Enoki 時間窗才簽完的交易，後端照樣交給 Enoki、被拒的錯誤刻意吞掉、鏈上查不到，紀錄停在 SUBMITTED 直到有效期過；有效期等於 Enoki 的時間窗才會在交出去之前就回「已過期」。
- **同一把 Enoki private key 可同時用於 zkLogin 與代付**（`ENOKI_SECRET_KEY` 與 `ENOKI_SPONSOR_KEY` 同值，登入與四筆代付都成功）。
- **請求裡的 `allowedMoveCallTargets` 確實生效**（Portal 清單內的函式，請求清單沒列也會被拒），產品每次只放行一個函式的做法成立。
- **Sui 公共節點的 JSON-RPC 已停用**（每個方法回 `Method not found`，無 CORS 標頭）。影響：前端 `web/src/wallet/dapp-kit.ts:34` 的 client 連不上，餘額顯示 unavailable；Enoki 登入與代付簽名不經過它。後端與 anchor-svc 用 gRPC 不受影響。未修，在 observations。
- **驗證腳手架第二次遺失的教訓**：放在 `/private/tmp` 的 spike 在 12-19 重開機後消失，12-23 照 `task-1-scaffold-report.md` 重建。這次把結果檔複製進 SDD ledger；spike 本身仍在暫存目錄，重開機會再消失，但結論已不依賴它。
- **C9 的資料準備**：新公司要先有鎖帳的期間才能錨定；帳務資料照 e2e 的 `lockPeriod` 由使用者在瀏覽器 Console 呼叫 API 灌入。C9 用全新資料庫 `services/api/data/c9-testnet.db`，沒有動 7 月的 `tallymarina.db`（它沒有 1a 之後的表）。
- 實走另外撞到五個產品問題（Classify 版面、Freeze 失敗無訊息、鎖帳不檢查未過帳事件、事件重送不去重、Reopen 區塊未套樣式），都記在 `tasks/observations.md` 2026-12-24，未修，等使用者排序。

## 2026-12-24 下午：C9 觀察五條的修法（使用者裁決「修」）

- **鎖帳把關（A）**：分類燈加算「本期 AUTO／APPROVED、且 RULES_FAILED 處置未放行」的事件。Why：這類事件鎖帳前試算可過帳所以不是例外，鎖帳後必成 RULES_FAILED 而擋快照；用跟快照關卡同一個判準（`blocksClose`），「可鎖帳」才等於「鎖後可凍結」。不能照字面算全部 AUTO，否則被駁回的重複事件會讓期間永遠鎖不了。
- **入口去重（D）**：鍵 =（公司、`bookId`、`rawPayloadHash`、`txDigest`、`eventIndex`），與 rules-engine 分錄 idempotency key 的事件識別一致；四欄不齊不去重；呼叫端自帶 id（seeder）不去重、維持主鍵衝突。重送回 200＋原 id＋`duplicate: true`。Why：規格 §13.5 與 `tasks/spec.md` S5／A6 本來就要求入口去重；鍵比 §13.5 寫的（來源、交易、序號）多一個 `rawPayloadHash`，是刻意取嚴——誤判成重複會靜默丟掉真實事件，比留一筆重複（會在分錄層浮出）糟。沒有加索引或欄位，查詢用 `json_extract`，資料量大時要再看。
- **前端 client 改 gRPC（C）**：公共節點 gRPC-web 對瀏覽器開放 CORS（實測預檢與 POST 都回 `access-control-allow-origin: *`）；餘額改走 `client.core.getBalance`。無 SuiNS 名稱的地址在 gRPC 下回 `grpc-status: 5`，dApp Kit 自己接住回 null；e2e 的假節點改成照真節點的回法。
- **Freeze 失敗訊息（B）**：只顯示原因，不擋步驟列。Why：擋導覽可能影響 1b 的 Anchor 導覽流程，使用者沒指示。
- **Reopen（F）**：只改樣式與橫幅文字。職責分離後端沒有強制（同一人寫進申請與核准），真的要做是 auth 新功能，另案。
- **送出後的落地寬限（code review 的 C，由有效期改 60 引出）**：`LANDING_GRACE_MS = 60_000`（`services/api/src/chain/chainService.ts`）。SUBMITTED 紀錄在「有效期＋寬限」之前不記成 NOT_LANDED，也仍算「加人進行中」而擋移除成員；AWAITING_SIGNATURE 照舊在有效期就作廢。Why：有效期等於 Enoki 的接受時間窗後，第 59 秒交出的交易會在有效期之後才上鏈；原本一過有效期就當它結束，成員可在這個空檔被移除，交易落地後非成員就上了簽署人名單。3600 時這個空檔不存在（Enoki 60 秒後就不收）。寬限 60 秒是我定的，沒有實測依據，只是遠大於上鏈所需的幾秒。
- **1b 既有的三個簽名／把關缺陷（使用者 12-24 裁決「都修」）**：(1) `web/src/steps/AnchorStep.tsx` 確認框開框時把 intent 存起來，按確認送的是存下的那個；畫面上的目標變了就關框並說明，動作進行中不關（照確認時的送出，由後端拒絕）。(2) `executeChainTx` 在公司 mutex 內重讀紀錄，已被取代（NOT_LANDED）回 409、已終結的不再交給代付。(3) `signerGuard`：該成員的加人紀錄剛 SUCCEEDED、仍在「有效期＋落地寬限」內時，鏈上讀到「沒有」也拒絕移除。Why (3) 用時間窗而不是多讀幾次：讀幾次都可能落後，時間窗才有界；代價是加人後立刻撤回的情況最多多擋約 2 分鐘。
- **Reopen 職責分離（未動工）**：要新資料表、申請與核准兩支 endpoint、前端兩段式流程，屬 auth 新功能，照規則要先確認設計；且不屬於 1b（鏈上簽署人）範圍，建議 1b merge 後另開 branch、新 chat 做。
- **Reopen 職責分離：使用者 2026-12-24 裁決**：(1) 只有一位成員的公司允許自己核准，紀錄與畫面標明「單人、未分離」；兩位以上強制申請人≠核准人。(2) 先 commit 這批、merge 1b，再另開 branch、新 chat 做。Why：嚴格擋會讓單人公司永遠無法重開期間；這條不屬於 1b 範圍。

## 2026-12-25 — 重開期間的職責分離（設計 `docs/superpowers/specs/2026-12-24-reopen-sod-design.md`）

- **鎖帳後移除成員採「放行但揭露」（使用者 2026-12-24）**：單人核准照樣放行，紀錄與畫面列出鎖帳後被移除或離開的人。Why：沒有角色權限時，任何人都能邀自己的第二個 email 來核准，硬擋只堵一條路，卻會讓成員真的離職的公司重開不了。
- **比 `account_id`、看核准當下的成員數，且在寫入的 transaction 內重讀**。Why：驗簽是 await，期間成員可能加入或被移除；在 transaction 外判定就有空檔。
- **舊端點直接刪，不留相容**。Why：留著就是不經核准的後門；前端是唯一的呼叫端。
- **移除名單每次核准都存，不只單人的情況（助理所定）**。Why：「移除同事、再邀自己的第二個帳號來核准」會記成已分離，名單是唯一看得出來的線索。
- **核准、退回、撤回都先跳 `SignConfirm`**。Why：Google 登入憑證是靜默簽名，沒有這步，點一下就重開期間（畫面設計審核發現）。
- **已知限制**：同一人兩個帳號分辨不出來；兩人公司的另一位失聯又是鏈上簽署人時，期間重開不了，要先把該人從鏈上名單移除或邀第三人。
- **review 結果（2026-12-25，`c6ddaa4..a2ee690`）**：Ship with B-nits。內部（逐 task 審查）C0／必修 1（Task 4，已修並複審）；security-review 0；外部（獨立 opus，只給程式碼）C0/B1/A6；全量測試另抓到 1 條（新 GET 沒登記進空公司清單，已修並複審）；Round 2 專案規範 0。

## 2026-12-25 — 地址與幣種縮寫（`feat/short-addresses`，使用者參考 SuiVision 提出）

- 地址、物件 id 一律 `0x9a52…d74b` 加複製；幣種是代號加 `<縮寫 package>::<module>::<Type>`，泛型參數遞迴保留。Why：第一版規格省略了 module 與參數，同一 package 的兩種 LP 幣會顯示相同，可能把價格填到錯的資產（code review 抓到）。
- 縮寫地址不可拿掉、只留代號。Why：同名的假代幣只能靠它分辨；頭尾 4 碼相同的刻意偽造仍分不出，要看浮出的完整值。
- 簽名前核對的 manifest hash、匯出頁的 merkle root、所有輸入框維持完整。
- review：`/code-review high` C3，全修；scoped re-review C0。

## 2026-12-25 — 標出鎖帳後才加入的申請人與核准人（`feat/joined-after-lock`）

- 申請人和核准人都查，不只核准人。Why：用第二個 email 申請、本人核准，也會記成已分離。
- 查 `membership_log`，不查 `membership`。Why：申請人在核准前離開就沒有成員資料列。
- 只揭露，不擋核准。Why：剛到職的會計可能需要核准；兩人公司擋了會卡死。
- 已知限制：鎖帳前就備好第二個帳號的人看不出來。
- review（`1febe2c..7328afa`）：Ship with B-nits。逐 task 審查 C0；security-review 0；外部（獨立 opus，只給程式碼）C0/B1/A2；沒有 Move 改動，不需 Sui 合約審查。
- 外部 review B1 已修（`4a1a1fa`，使用者核可，設計 §12 B5 同步修訂）：改動前核准的舊紀錄顯示「Joins after the lock were not recorded」。Why：空白會被讀成「查過，沒有人」。scoped re-review C0。

## 2026-12-25 — 1c 期間模型（設計 `docs/superpowers/specs/2026-12-25-period-model-1c-design.md`）

- **已鎖月份的漏帳：兩種處理都給**（使用者選 C）：平常補記到目前開著的月份並註明原屬月份；金額重大才依序重開、重編、重鎖、重新上鏈。Why：小額不必動已結的帳，重大錯誤才重編。
- **一次只有一個作用月**（最早未鎖的月份）能入帳、重估、鎖帳。Why：兩個月同時入帳，先進先出會拿錯批次，重估也會對不起來。比 SAP、NetSuite 嚴；它們能同時開兩個月是因為有成本重算，我們第二批才有。
- **下個月已有分錄就不能重開上個月**（第一批）。Why：現在的程式允許，但成本與重估會無提示地算錯。
- **Gas 退費按會計年度累計沖減**（使用者選甲）。Why：損益科目按年度累計；單月累計會讓全年費用與收入同時偏高。要會計師確認。
- **時區、起始月、會計年度起始月在入帳後都不能改**。Why：改時區會讓已入帳的交易換月；年度起始月決定 gas 退費的累計範圍。
- **舊的季資料庫拒絕啟動、不轉換**。Why：本機只有測試資料；期間 id 已寫進鏈上紀錄，改名就無法重算驗證。
- **設計複查（獨立 opus，對照程式碼並實跑）**：8 題、11 條矛盾或卡死情境，全部納入設計；其中減損跨期多記迴轉利益是既有錯誤，本批修正。
- **收尾修復輪的裁定（2026-12-25 晚，助理所定，待使用者確認；設計 §14）**：缺幣種不代表所有幣種（該筆拒絕，其餘照常入帳）；入帳會讓它動到的（錢包、幣種）當月對帳決定回到未決；公允價值採用月＝目前這段連續公允價值月份的第一個月，「是否已轉換」按幣種判斷。Why（採用月）：從成本回到公允價值又是一次衡量基礎變更；而且這樣定，審查沒提到的案例數字都不變。未採用的讀法與數字在 `.superpowers/sdd/2026-12-25-period-model-1c/final/fix-C-report.md`。
- **review 結果（2026-12-25，`6c2a2b1..60d5595`）**：四個已修的必修通過複審，但 **B2 未修、等使用者裁決，任務未完成**。內部（逐 task 審查，12 個 task）open C0，8 個 task 共 10 輪修復；security-review C0；外部（三個獨立 opus，只給程式碼）C5（修 4：A1、A2、B1、C2；保留 1：B2）／B15／nit 13；scoped re-review C0／B1；Round 2 專案規範 0（無 Move 改動）。整合報告：`.superpowers/sdd/2026-12-25-period-model-1c/final/dual-review.md`。
- **B2 在 merge 前修（使用者 2026-12-25 裁決「修」）**：gas、付款、自有錢包轉帳要能從已估值批次入帳，做完並 review 後才 merge 1c 第一批。Why（助理的理解，使用者未說明）：不修的話每家公司第二個月就關不了帳，或駁回後帳上少費用。走 Plan track，會計讀法（三種基礎下的處分損益、估值如何隨轉帳搬移）在設計時問使用者。
- **B2 的會計讀法（使用者 2026-12-25「照推薦」，三題皆採助理推薦）**：(1) gas、付款從已估值批次出帳＝以帳面金額處分，與 swap 同一條規則，三種基礎都一樣；公允價值法另做未實現轉已實現的重分類。(2) 自有錢包轉帳＝估值按數量比例跟著單位走、損益為零；公允價值法的「進損益／進保留盈餘」組成同比例帶走；捨入用 `takenShare`；兩錢包不同科目時分錄搬成本。(3) FIFO 順序不變；同一批次第二次轉進已估值的收款批次＝併入；轉入批次按轉入時間排隊（現況）。Why：一種處分一條規則，Unrealized 科目餘額才會等於仍持有單位的金額；「在來源處分、在收款以帳面重新取得」會丟掉原始成本，IFRS 迴轉上限算錯。設計：`docs/superpowers/specs/2026-12-25-valued-lot-disposals-1c-b2-design.md`（做法是助理所定：共用 swap 的算法；轉帳用鏡像列 `TRANSFER_IN`）。
- **B2 設計核可（使用者 2026-12-26「ok go」）**：含接受 Roll-forward 的呈現後果（月內重估 → 轉帳 → 以不同價格重跑時，利得與損失兩欄各自偏大、淨額正確；與部分賣出後重跑的現有呈現同類）。獨立複查改掉的三件事與 why：(1) 轉入列的數量記「收款批次轉入後的單位數」並像重估列一樣設定基準——照寫入先後加減會讓現有成本法賣出算成負數；(2) 分錄、批次移動、估值列必須出自同一次交易內讀到的批次——被拿掉的拒絕原本兼任交易內唯一的再確認；(3) 重分類的未實現科目找不到時用 swap 的同名對照——Policy 畫面不能加列，不改寫已存對照表才不動既有雜湊。`tasks/spec.md` rev9（G18）。
- **B2 收尾（2026-12-26）**：dual-review verdict＝Ship with B-nits。計數：int C0／Minor 14（五個 task 首審皆過）；ext C3（全修：轉入留有其他基礎估值列的批次、已估值來源併進非轉帳建立的同名批次、一筆轉帳多批次轉入的先後順序）／B6；scoped re-review C0；security-review 0（自動 commit 審查 1 HIGH＝Task 3、4 之間的已知缺口，Task 4 關閉）。助理所定、可推翻的三件事與 why：(1) 多批次轉入的先後順序雖是既有缺陷仍在本輪修——B2 之後「搬走整個餘額」會常走到，且系統自己的重播與儲存不一致只有一個正解；(2) 收款批次留有其他基礎的估值列時拒絕轉入而不是設法支援——寧可拒絕不記錯帳，已知限制是這種已清空的批次編號不再接受轉入；(3) 安全審查範圍限在 B2 差異。未重跑：修復輪之後的全量、e2e、security-review。整合報告：`.superpowers/sdd/2026-12-26-valued-lot-disposals-1c-b2/final/dual-review.md`。
- **1c 第一批連同 B2 merge（使用者 2026-12-26「ok merge & push」）**：merge 前在 `a2420c2` 重跑全量：api 170 檔 2586/2586（`--pool=forks`）、rules-engine 179/179、snapshot-svc 44/44、anchor-svc 76/76、web 132 檔 1415/1415、typecheck 0、web build 0、e2e 35 過／4 紅（既有：`s4-cockpit:12`、`s6-onboarding:210`、`smoke:4`、`stale-anchor:20`）／1 skip。使用者採納的後續順序（助理建議）：先小修「巢狀極深的事件讓 ingest 回 500」，再做「不到一分錢的金額怎麼入帳」（需會計讀法）；公允價值法搬移後重跑的毛額偏大先不修；其餘 B 不修。`tasks/spec.md` rev10 與 `/code-review ultra` 使用者未另行表示。
- **巢狀極深的事件讓 ingest 回 500（2026-12-26，Light track，`fix/ingest-deep-nesting`）**：根因＝去重查詢讓 SQLite 解析該公司每一筆已存事件，SQLite 的 JSON 解析到 1000 層為止、門口的 `JSON.parse` 沒有這個上限，一筆存進去之後每次查詢都丟 `malformed JSON`。做法（助理所定，可推翻）：門口用 `json_valid` 問 SQLite 自己讀不讀得了，讀不了回 400 `VALIDATION`、不存、不寫拒收紀錄（比照 `INVALID_EVENT_TIME`）。Why 不寫死層數：上限是 SQLite 編譯時常數，換版本會變（3.42 前是 2000）。Why 不改查詢容忍壞列：容忍＝該筆永遠比對不到，重送會入兩次帳。沒做：修正前已存的壞列仍會擋（本機兩個資料庫 0 筆）；約 6000 層以上單次請求仍回 500（不存、不影響後續），兩條都在 `tasks/observations.md`。B2 修復輪兩條靠「深巢狀能存進去」的測試改成直接改寫已存事件，守的仍是 `valuedLots.ts` 用 JS 讀內容（改回 SQLite 讀會紅）。數字：api 全量 170 檔 2589/2589（`--pool=forks`）、typecheck 0、`/code-review high` C0／B0。
