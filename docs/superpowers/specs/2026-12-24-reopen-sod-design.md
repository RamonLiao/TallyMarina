# 重開期間的職責分離（Reopen SoD）設計

狀態：經使用者核可（方向 2026-12-24；本文件與實作計畫 2026-12-25）。
Branch：`feat/reopen-sod`（自 main `c6ddaa4`）。
出處標記：〔使〕使用者裁決；〔C〕助理所定，可推翻。

## 1. 為什麼

重開已鎖的期間，等於承認已結的帳要改。現況是 `services/api/src/http/routes.ts:1225` 的 `/period/reopen` 把同一個登入者寫成申請人與核准人，畫面上的兩步只是前端狀態。查帳的人看到兩個欄位都有名字，會以為有人覆核過，實際上沒有。

## 2. 目標、非目標、不可以變成的樣子

- G1〔使〕成員兩位以上的公司：申請人不能核准自己的申請，由後端強制。
- G2〔使〕只有一位成員的公司：可以核准自己的申請；紀錄與畫面標明「單人、未分離」。
- G3 申請與核准是兩個請求、兩個各自驗證的簽名，都留在 `action_signature`。
- G4 每次重開的申請都保留，下次重開不會蓋掉。
- G5〔使〕鎖帳後有成員被移除或離開時照樣放行，但核准紀錄與畫面要列出是誰。
- 非目標：鎖帳、處置、政策變更等其他動作的雙人核准（仍為單人簽核）；角色權限；通知信；申請逾期；鏈上紀錄。
- 不可以：留下任何不經申請單就能重開期間的路徑；單人公司被鎖死；把未分離的重開顯示成已分離。

已知限制（接受，不隱瞞）：同一個人用兩個 email 開兩個帳號、互相邀請，系統分辨不出來。沒有角色權限就擋不住。

已知限制二：兩人公司的乙失聯，而且乙是鏈上簽署人時，1b 的規則不准移除乙，甲又不能自己核准，期間就重開不了，直到乙從鏈上名單移除，或邀請第三人來核准。

## 3. 做法比較

| 做法 | 取捨 | 結果 |
|---|---|---|
| 新表 `reopen_request`＋申請、核准、結束三個端點 | 多一張表；歷史完整，規則集中在一處 | **採用**〔使〕 |
| 在 `period_lock` 加待核准欄位 | 改動最小；每期一列，歷史會被蓋掉，違反 G4 | 不採用 |
| 用 1b 的鏈上提案投票 | 證據最強；沒啟用鏈的公司不能重開，違反 G2 | 不採用 |

## 4. 規則

```
期間 LOCKED ──申請(簽名)──► 申請單 OPEN
                              ├─核准(簽名)─► APPROVED，同一 transaction 內期間轉 OPEN
                              ├─申請人結束─► WITHDRAWN，期間仍 LOCKED
                              └─他人結束───► DECLINED， 期間仍 LOCKED
```

核准時的判定（輸入都在寫入的 transaction 內重新讀）：

| 核准人與申請人（比 `account_id`） | 目前成員數 | 結果 |
|---|---|---|
| 不同 | 任意 | 放行，`SEPARATED` |
| 相同 | 1 | 放行，`SINGLE_MEMBER` |
| 相同 | ≥ 2 | 409 `REOPEN_NEEDS_OTHER_MEMBER` |

- 成員數只算 `membership`；未接受的邀請不算。
- 看的是**核准當下**：申請時單人、核准前有第二人加入 → 要由第二人核准。
- 申請人在核准前已離開公司，其他成員仍可核准，記 `SEPARATED`〔C〕。
- 核准人必須在 transaction 內仍是成員：簽名驗證是 await，期間可能被移除。
- 同一期間最多一張 OPEN 申請，由部分唯一索引保證。
- 申請內容建立後不可改；要改就撤回重送。核准簽的是申請單 id，所以簽不到被換掉的內容。
- 期間不是 LOCKED 就不能申請。

「鎖帳後移除的成員」：核准時從 `membership_log` 取 `action IN ('remove','leave')`、`at >= period_lock.locked_at` 的 `subject_email`，去重、依時間排序，存在申請單上。每次核准都存，不只單人的情況〔C〕，因為「移除同事、再邀自己的第二個帳號來核准」也該看得到。

## 5. 資料

- 新表 `reopen_request`：`id`、`entity_id`、`period_id`、`status`、`reason_code`、`restatement_reason`、`affected_amount_estimate`、申請人（帳號 id＋email）與時間、決定人（帳號 id＋email）與時間、`separation`、`members_removed_json`。
- `period_lock` 加 `reopen_separation`、`reopen_request_id`；`snapshots` 加 `restatement_separation`、`restatement_request_id`。名單不重複存，經 id 查申請單。
- 舊紀錄的新欄位留 NULL，不回填。本次改動前的重開沒有申請單；`reopenCount` 大於已核准申請數時，歷史區顯示「Earlier reopens were recorded before approvals were tracked.」，不宣稱分離與否。
- `members_removed_json` 只在核准時寫入；其他狀態為 NULL，API 回 `null`，不回空陣列，以免被讀成「沒有人被移除」。

## 6. API

| 端點 | 簽名 action／target | 成功 | 專屬錯誤 |
|---|---|---|---|
| `GET /entities/:id/period/reopen-requests?periodId=` | 無 | 200 | 400 `PERIOD_ID_REQUIRED` |
| `POST /entities/:id/period/reopen-requests` | `period.reopen.request`／`period:<periodId>` | 201 | 400 `VALIDATION`、409 `ILLEGAL_TRANSITION`、409 `REOPEN_REQUEST_EXISTS` |
| `POST /entities/:id/period/reopen-requests/:requestId/approve` | `period.reopen.approve`／`reopen_request:<id>` | 200 | 404 `REOPEN_REQUEST_NOT_FOUND`、409 `REOPEN_REQUEST_CLOSED`、409 `REOPEN_NEEDS_OTHER_MEMBER` |
| `POST /entities/:id/period/reopen-requests/:requestId/close` | `period.reopen.close`／`reopen_request:<id>` | 200 | 404、409 `REOPEN_REQUEST_CLOSED` |

- 舊的 `POST /entities/:id/period/reopen` 移除，回 404。
- `periodId` 必填且為非空字串，不落到預設期間；缺值時連待簽聲明都不發。
- `affectedAmountEstimate` 上限 64 字〔C〕：它現在會永久保存並顯示給另一位成員。
- 別家公司的申請單 id 與不存在的 id 回應完全相同。
- GET 回 `viewer.approvalWouldBe`（`SEPARATED`／`SINGLE_MEMBER`／null＝不能核准），前端不自己推規則；按下核准時後端仍重新判定。單人警語只在值為 `SINGLE_MEMBER` 時出現，所以申請人已離開、只剩一人時不會誤標。

## 7. 畫面（Close 工作區）

對話框名稱（`Reopen period`）與觸發按鈕（`Reopen…`）不變。介面文字為英文。

```
LOCKED、沒有申請：  [Reopen…] → 原因代碼、說明、金額估計(可空)  [Request reopen] [Cancel]

LOCKED、有申請：
┌ Reopen requested ────────────────────────────────────┐
│ a@x.test · 2026-12-24 14:02 · ERROR_CORRECTION        │
│ "misposted lot" · Affected amount estimate: 150000    │
│ 申請人（≥2 位）：Waiting for another member to approve. │
│                  [Withdraw request]                   │
│ 其他成員：        [Approve & reopen] [Decline]         │
│ 單人公司：⚠ This company has one member. The approval  │
│           will be recorded as "Single member, not     │
│           separated".  [Approve & reopen] [Withdraw]  │
└───────────────────────────────────────────────────────┘

有歷史時（期間 OPEN 或 LOCKED）：
Reopen history
 2026-12-24  Approved · a@x.test → b@x.test · Separated
 2026-11-02  Approved · a@x.test → a@x.test · Single member, not separated
             Members removed since the lock: b@x.test
 2026-10-30  Declined · a@x.test → b@x.test
```

- 「申請」與「核准」之後都重讀申請與 cockpit；視窗重新取得焦點時也重讀，因為另一人在別台電腦上操作。
- 申請讀不到時顯示錯誤，載入中不顯示 `Reopen…`；兩者都不可看起來像「沒有申請」。
- 對話框開著或送出中時，不因取得焦點而重讀，以免清掉打到一半的內容。
- 對使用者輸入的說明只當文字顯示。
- 樣式沿用現有卡片樣式與設計 token。
- 核准、退回、撤回都先跳出既有的 `SignConfirm` 確認：Google 登入憑證是靜默簽名，沒有這步，點一下就會重開期間。
- 原因代碼在畫面上顯示成文字（`Error correction`），送出的值仍是代碼。
- 有申請待核准時，期間狀態列顯示 `Reopen requested`，點了跳到該區塊；區塊在頁面很下面，另一位成員才不會漏看。

## 8. 攻擊向量與防禦（Red Team，實作前）

1. **打舊端點自己核准** → 端點移除，加測試確認 404；`reopenPeriod` 只剩核准流程一個呼叫端，加掃描測試。
2. **先查再寫的空檔**：讀到單人後第二人加入，或核准人在驗簽時被移除 → 成員數與成員資格在寫入的同一個同步 transaction 內讀。
3. **跨公司 id**：拿 B 公司的申請單 id 打 A 公司的路徑 → 查詢同時帶 `entity_id`，回同一個 404。
4. **重放或換目標**：拿申請的簽名去核准、拿甲單的簽名核准乙單、同一簽名送兩次 → action 與 target 都不同，nonce 一次性，狀態用條件式 UPDATE。
5. **兩人同時核准／一人核准一人退回** → 只有一個成功，另一個 409，`reopen_count` 只加 1。

## 9. 驗收準則

- A1 兩位成員：甲申請、甲核准 → 409 `REOPEN_NEEDS_OTHER_MEMBER`，期間仍 LOCKED、不留核准簽名；乙核准 → 200，期間 OPEN，紀錄為甲、乙、`SEPARATED`。
- A2 單人公司：自己核准 → 200、`SINGLE_MEMBER`，畫面出現「Single member, not separated」。
- A3 單人申請後第二人加入：原申請人核准 → 409。
- A4 甲在鎖帳後移除乙、自己核准 → 200、`SINGLE_MEMBER`，紀錄與畫面列出乙的 email。
- A5 `POST /entities/:id/period/reopen` 回 404。
- A6 連續兩次重開後，兩張申請單都查得到；重編快照帶該次的 `restatement_separation` 與申請單 id。
- A7 §8 每個向量至少一個負向測試。
- A8 舊資料庫（沒有新欄位）啟動後既有列不變、新欄位為 NULL。
- A9 Playwright：兩個帳號實走申請 → 核准；單人實走並看到標示。
- A10 api、web、rules-engine 全量綠、typecheck 0；e2e 不多於已知的 4 條紅。

## 10. 對 `tasks/spec.md` 的修訂（2026-12-25 已寫入）

- rev6：N2「簽署人名單與錨定以外的多人核准流程排下一期」→ 期間重開的雙人核准提前到本子專案，其餘仍排下一期。新增 G18（重開期間的職責分離），內容為上方 G1、G2、G5。Why：使用者 2026-12-24 裁決。
- `docs/superpowers/specs/2026-06-25-e2e-scenarios-design.md` 第 37、43 行寫「S4 reopen SoD 已實作並已測」與事實不符，加註更正並指向本文件。

## 11. 留給實作者

元件內部拆分、SQL 寫法、CSS 細節、測試檔內的 helper 結構。

## 12. 增補：標出鎖帳後才加入的人（2026-12-25，方向經使用者核可）

Branch：`feat/joined-after-lock`（自 main `1febe2c`）。計畫：`docs/superpowers/plans/2026-12-25-joined-after-lock.md`。

**為什麼**：鎖帳後邀自己的第二個 email 進來，不論用它申請或用它核准，紀錄都是 `SEPARATED`，看不出來。

**做法**：核准時從 `membership_log` 取 `action = 'accept'`、`at >= period_lock.locked_at`、`subject_email` 為申請人或核准人的 email，去重、依時間排序，存進申請單的新欄位 `members_joined_json`。

| 做法 | 取捨 | 結果 |
|---|---|---|
| 核准時查 `membership_log` | 與 `members_removed_json` 同一套；申請人已離開也查得到 | **採用** |
| 查 `membership.joined_at` | 申請人已離開就沒有資料列 | 不採用 |
| 擋下鎖帳後才加入的核准人 | 剛到職的會計無法核准，兩人公司可能卡死 | 不採用 |

- 只揭露，不擋核准；`separation` 的判定不變。
- 只列這張單的申請人與核准人，不列其他新成員〔C〕：其他人沒有參與這次決定。
- 離開後又加回來的人也列〔C〕：紀錄只陳述事實。
- 欄位只在核准時寫入。NULL＝沒有記錄（非核准，或本次改動前的核准），API 回 `null`；空陣列＝查過，沒有。舊紀錄不回填。
- GET 的 `viewer` 加 `joinedSinceLock`：以目前觀看者當核准人算出的同一份名單；沒有 OPEN 申請時為 `[]`。核准時後端重新計算，不採用前端的值。
- 畫面：歷史列加一行 `Joined after the lock: <email>, <email>`；按 `Approve & reopen` 後的確認框加一句 `The record will show who joined after the lock: <email>.`。退回與撤回的確認框不加。

攻擊向量：
1. 用第二帳號申請、本人核准 → 申請人也查。
2. 申請後離開再核准 → 查異動紀錄，不查成員表。
3. 別家公司的加入紀錄混入 → 查詢帶 `entity_id`。
4. 上一次鎖帳期間的加入算到這次 → 以目前這次的 `locked_at` 為界。
5. 前端竄改名單 → 名單只由後端在寫入的 transaction 內計算。

已知限制（接受）：鎖帳前就備好第二個帳號的人，仍然看不出來。

驗收：
- B1 鎖帳後加入的人核准 → 200、`SEPARATED`、名單含核准人。
- B2 鎖帳後加入的人申請、原成員核准 → 名單含申請人；申請人在核准前離開也一樣。
- B3 鎖帳前加入的人不列；沒參與這張單的新成員不列。
- B4 已有 `reopen_request` 的舊資料庫啟動後列不變、新欄位為 NULL。
- B5 畫面：歷史列與核准確認框出現名單；`[]` 不顯示該行；已核准但值為 `null` 的舊紀錄顯示 `Joins after the lock were not recorded`（2026-12-25 修訂，使用者核可：原本兩者都不顯示，查帳的人分不出「沒查」和「查過沒有」）。
- B6 上列每個攻擊向量至少一個測試；api、web 全量綠、typecheck 0、build 0；e2e 不多於已知的 4 條紅。
