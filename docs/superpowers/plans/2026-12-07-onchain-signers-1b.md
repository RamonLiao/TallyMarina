# 子專案 1b：鏈上簽署人名單、雙人核准、代付 gas、用登入身分錨定 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把錨定權從單人持有的 `AnchorCap` 換成鏈上簽署人名單；名單異動與錨定都要他人核准；使用者用登入身分簽、由服務代付 gas。

**Architecture:** 合約重新發佈：名單、兩個門檻、未結提案都放在每家公司的共享鏈物件裡，權限來自交易 sender。後端不再讓前端送交易，只收「意圖」：服務檢查、組交易、向 Enoki 申請代付、記下待執行紀錄，前端簽回來後由服務執行並以鏈上結果為準更新資料庫；每次讀鏈都與資料庫對帳。前端新增一個與 dapp-kit current account 無關的「目前使用的簽名憑證」，簽核與鏈上動作都用它。

**Tech Stack:** Sui Move 2024（CLI 1.85.2）、Fastify、better-sqlite3、`@mysten/sui` 2.20.1（全 repo 單一版本；2026-12-07 執行時由 2.19.0 改，理由見 SDD ledger）、`@mysten/enoki` 1.1.1、React 18、`@mysten/dapp-kit-react` ^2、vitest、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-07-onchain-signers-1b-design.md`（以下稱「設計」）。上層：`tasks/spec.md` rev5。規則編號 R1–R17、驗收 C1–C12、待驗證 V1–V6 皆指設計內的編號。

## Global Constraints

- 服務從不替 client 送來的交易內容申請代付；代付只用服務自己組的交易，允許呼叫的函式為白名單。
- 不得有任何讓服務代替簽署人簽名、或繞過鏈上名單改動狀態的路徑（設計的反目標）。不得有讀環境變數或旗標以略過簽署人檢查的分支；測試與正式的差異只能來自注入的介面。
- 鏈上狀態以鏈為準。名單、門檻、未結提案不落資料庫。
- 送出代付之後的任何結果，以「用 digest 查鏈」為準，不以 Enoki 的回應為準。
- 錯誤回應維持既有信封 `{ error: { code, message } }`（`services/api/src/http/errors.ts`）。非成員的回應與「該 id 不存在」相同（1a 的規則）。
- Enoki 的私鑰只在伺服器端、只放本機 `.env`，不進版本庫、不寫進任何筆記或回報。
- Move 的改動一律先載入 `sui-dev-agents:sui-developer`（寫）與 `sui-dev-agents:sui-tester`（測）；Move 的 review 用 `sui-code-review`（move-code-quality → sui-security-guard → sui-red-team），**不得**用 generic code reviewer。動到 Enoki、dApp Kit 的 task 先載入 `sui-dev-agents:sui-enoki` 與 `sui-dev-agents:sui-frontend`。
- UI 的 task 走 `frontend-design-rule`：先出草案、獨立審閱、再實作；commit 前用 Playwright 實點受影響流程。
- 每條新守衛的測試要先在拿掉該守衛時紅一次，紅過的證據（指令與輸出摘要）寫進該 task 的回報。
- 既有測試不 skip。因 `AnchorCap` 移除而刪除或改寫的測試，逐檔列在該 task 的回報（C11）。
- 指令：型別檢查用根目錄 `npm run typecheck`。Move 測試 `cd move/audit_anchor && sui move test`。API 全量本機需 `npm run test --workspace services/api -- --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`。開發中只跑受影響的測試檔，全量只在 Task 13 跑。
- 開工先實跑記下基線（上次紀錄：api 1645、web 951、rules-engine 156；anchor-svc 與 Move 開工時實跑記下）。
- git 只准 `git add <明確檔名>`。commit 訊息不得有 `Co-Authored-By` 或任何提及 AI 工具的字樣。
- Task 6 完成到 Task 11 完成之間，前端的錨定步驟無法運作（舊路由已移除、新畫面未接上）。這是預期的中間狀態，全程在 `feat/onchain-signers-1b` 上進行。

## Review Focus

1. **兩位覆核人幾乎同時按核准**：第二筆交易在鏈上中止（提案已執行、不存在）。使用者應看到「已由他人核准完成」並看到已錨定，不是錯誤畫面。測試在 Task 7（後端把這種中止對應成已完成）與 Task 11。
2. **使用者簽到一半關掉分頁**：待執行紀錄停在待簽。再按一次同一個動作應能重新申請，不會被自己上一筆卡住，也不重複計入每人未結提案上限。測試在 Task 6。
3. **送出覆核之後又重新凍結了一版快照**：舊提案在畫面上標為「已被新版取代」，核准鈕停用；送出新版不需要先等舊的到期。測試在 Task 7、Task 11。
4. **目前使用的憑證不在鏈上名單**（例如在設定頁切到錢包憑證）：鏈上動作的按鈕停用並說明原因，簽核照常；後端對這個 sender 回 `NOT_A_SIGNER` 而不是泛用 4xx。測試在 Task 6、Task 9。
5. **地址大小寫與短寫**：憑證地址、鏈上名單地址、事件裡的地址以不同形式出現時（大寫十六進位、`0x2` 短寫），比對一律在正規化之後。測試在 Task 5（解析）與 Task 6（比對）。

---

### Task 0: 釘版本並記基線

**Files:**
- Modify: `web/package.json`、`services/anchor-svc/package.json`、`services/api/package.json`、`services/ingestion/package.json`（`@mysten/sui` 一律改為 `2.20.1`）、`package-lock.json`

- [ ] **Step 1:** 實跑五套測試記下基線數量：Move、anchor-svc、api、web、rules-engine。寫進回報。
- [ ] **Step 2:** 改 `web/package.json`，`npm install`。
- [ ] **Step 3:** 驗證 `npm ls @mysten/sui` 在整個 repo 只列出 `2.20.1` 一個版本。若仍裝出第二份，停下來回報，不要用 `overrides` 硬壓。
- [ ] **Step 4:** `npm run typecheck` 為 0；`npm run test --workspace web` 與基線同數全綠；`npm run build --workspace web` 成功。
- [ ] **Step 5:** Commit `chore: pin @mysten/sui to 2.20.1 in every workspace so the repo carries one version`。

### Task 1: 用真的金鑰驗證 V1–V6（丟棄式，需使用者配合）

**前置（使用者提供）：** 一把在 Enoki Portal 開啟 testnet 代付的私鑰；Portal 內允許呼叫的函式先加入舊 package 的 `0x6aa2a0404013d3ea7840ab510420b9a1cde98cd20ad8fb54e32b0bbc9e8eb12f::audit_anchor::create_chain`（無權限要求，拿來當試驗對象）。

**Files:** 全部寫在 session 的 scratchpad，不進 repo。可沿用 1a 的腳手架 `zklogin-spike`（若還在；本機路徑記在 `tasks/progress.md`）。

- [ ] **Step 1 (V1):** 後端腳本：組 `create_chain` 的 transaction kind → `EnokiClient.createSponsoredTransaction({ network: 'testnet', transactionKindBytes, sender, allowedMoveCallTargets })`。前端頁面：用 Enoki Google 錢包對回傳的 `bytes` 簽名（`Transaction.from(bytes)` 交給錢包的 `sui:signTransaction`）。比對錢包回傳的 `bytes` 與 Enoki 回傳的是否逐位元組相同。`executeSponsoredTransaction({ digest, signature })` 成功，鏈上交易的 gas owner 不是 sender。
- [ ] **Step 2 (V2):** 同一流程，sender 換成外部錢包（Slush）的地址。
- [ ] **Step 3 (V3):** `allowedMoveCallTargets` 只列 `create_chain`，交易改呼叫別的函式 → 申請代付被拒。記下錯誤回應的形狀。
- [ ] **Step 4 (V4):** 先用外部錢包連上 dapp-kit（current account 換成錢包），再對 Enoki 錢包直接呼叫 wallet-standard feature 簽 personal message 與交易，確認不需切換 current account。另測 Google 工作階段過期後的恢復方式（重新 `connect` 該錢包是否會跳出登入）。
- [ ] **Step 5 (V5):** 在 scratchpad 建一個最小 Move package：struct 內含 `VecMap<address, vector<u8>>` 與 `VecMap<u64, T>`、一個帶欄位的 `enum`、讀 `Clock`、`ctx.digest()`。`sui move test` 通過；發佈到 testnet 後用 `services/anchor-svc` 現有的 gRPC client 讀該物件，確認巢狀欄位讀得到。
- [ ] **Step 6 (V6):** 申請代付後不執行，記下 Enoki 回應或文件中的有效期限；每隔數分鐘嘗試執行一次直到被拒，記下實測值。
- [ ] **Step 7:** 回報逐項 PASS／FAIL 與證據（digest、錯誤訊息）。**任何一項 FAIL：停下來回報使用者，不繼續後面的 task。** 把結論（不含金鑰）寫進設計文件 §8 各項之後。

### Task 2: 合約——名單、門檻、提案與名單異動

載入 `sui-dev-agents:sui-developer` 與 `sui-dev-agents:sui-tester`。

**Files:**
- Modify: `move/audit_anchor/sources/audit_anchor.move`（移除 `AnchorCap`、`rotate_cap`、`CapRotated`、`migrate` 的 cap 參數）
- Test: `move/audit_anchor/tests/governance_tests.move`（新增；既有內嵌測試中用到 cap 的改寫或移除，逐一列在回報）

**Interfaces — Produces:**

```move
const MAX_SIGNERS: u64 = 32;
const MAX_OPEN_PER_MEMBER: u64 = 3;
const PROPOSAL_TTL_MS: u64 = 604_800_000;      // 7 天
const REMOVAL_DELAY_MS: u64 = 259_200_000;     // 72 小時
const MIN_ADMIN_THRESHOLD: u64 = 2;
// 預設：admin_threshold = 2、anchor_threshold = 2

public fun create_chain(entity_ref: vector<u8>, member_ref: vector<u8>, ctx: &mut TxContext);
public fun propose_add_signer(chain: &mut EntityAnchorChain, addr: address, member_ref: vector<u8>, clock: &Clock, ctx: &mut TxContext);
public fun propose_remove_signer(chain: &mut EntityAnchorChain, addr: address, clock: &Clock, ctx: &mut TxContext);
public fun propose_set_thresholds(chain: &mut EntityAnchorChain, admin: u64, anchor: u64, clock: &Clock, ctx: &mut TxContext);
public fun approve(chain: &mut EntityAnchorChain, proposal_id: u64, clock: &Clock, ctx: &mut TxContext);
public fun withdraw(chain: &mut EntityAnchorChain, proposal_id: u64, ctx: &mut TxContext);
public fun veto(chain: &mut EntityAnchorChain, proposal_id: u64, ctx: &mut TxContext);
public fun execute_matured(chain: &mut EntityAnchorChain, proposal_id: u64, clock: &Clock, ctx: &mut TxContext);
public fun prune(chain: &mut EntityAnchorChain, proposal_id: u64, clock: &Clock);
public fun migrate(chain: &mut EntityAnchorChain, ctx: &mut TxContext);

// 讀取
public fun is_signer(chain: &EntityAnchorChain, addr: address): bool;
public fun member_ref_of(chain: &EntityAnchorChain, addr: address): vector<u8>;
public fun signer_count(chain: &EntityAnchorChain): u64;
public fun admin_threshold(chain: &EntityAnchorChain): u64;
public fun anchor_threshold(chain: &EntityAnchorChain): u64;
public fun has_proposal(chain: &EntityAnchorChain, proposal_id: u64): bool;
public fun open_proposal_count(chain: &EntityAnchorChain): u64;
```

提案編號從 1 起、單調遞增。事件名稱與欄位照設計 §5.1 的表。錯誤常數一條規則一個、用 `#[error]` 與可讀訊息（沿用檔內現有寫法）；測試以 `#[expected_failure(abort_code = …)]` 指名常數。

- [ ] **Step 1: 寫失敗測試（正向）。** `governance_tests.move`，每個測試名與斷言：
  - `create_chain_makes_sender_first_signer`：`is_signer(A)`、`member_ref_of(A) == ref_a`、`admin_threshold == 2`、`anchor_threshold == 2`、`seq == 0`，`ChainCreated` 帶建立者地址與成員代號（R13）。
  - `migrate_by_signer_bumps_version`：物件版本低於 package 版本時簽署人可呼叫；非簽署人呼叫中止（R14）。
  - `second_address_of_same_member_is_added_by_proposal`：A 提案加入 a2（`member_ref` 與 a1 相同）→ 生效後 `signer_count == 2`、兩個地址的 `member_ref_of` 相同（R17）。
  - `sole_signer_add_executes_immediately`：建鏈後 `propose_add_signer(B, ref_b)` → `is_signer(B)`、`open_proposal_count == 0`、發出 `SignerAdded`（R3、R4）。
  - `two_members_add_needs_second_member`：A、B 兩位成員；A 提案加 C → `!is_signer(C)`、`has_proposal(1)`；B `approve(1)` → `is_signer(C)`（R2、R4）。
  - `same_member_second_address_adds_no_vote`：A 有 a1、a2（同 `member_ref`），B 一位；a1 提案加 C，a2 `approve` → 中止（成員已表示過意見）；B `approve` → 生效（R2）。
  - `remove_one_of_two_addresses_is_key_rotation`：A 有 a1、a2，B 一位；B 提案移除 a2，a1 可以核准並使其生效（R5 不迴避）。
  - `three_members_removal_executes_without_delay`：A、B、C；A 提案移除 C 的唯一地址，B 核准 → 立即生效（R6 後半）。
  - `three_members_threshold_three_removal_needs_both_others_no_veto`：門檻改為 3 後，A 提案移除 C，B 核准 → 立即生效；另一測試 C 呼叫 `veto` → 中止（R6）。
  - `two_members_removal_is_delayed_then_executes`：A 提案移除 B → 未生效；時鐘前進 `REMOVAL_DELAY_MS - 1` 後 `execute_matured` 中止；前進到 `REMOVAL_DELAY_MS` 後任一簽署人 `execute_matured` → `!is_signer(B)`（R6）。
  - `two_members_removal_can_be_vetoed`：延遲期內 B `veto` → 提案不存在、`is_signer(B)`、`ProposalCancelled` 原因為否決。
  - `set_thresholds_applies`：兩位成員核准後 `admin_threshold`、`anchor_threshold` 為新值，發出 `ThresholdsChanged`（R12）。
  - `withdraw_by_proposers_other_address`：a1 提案，a2（同成員）可 `withdraw`（R9）。
  - `expired_proposal_can_be_pruned_by_anyone`：時鐘前進 `PROPOSAL_TTL_MS + 1`，非簽署人 `prune` → 提案不存在（R8）。
  - `recount_after_approver_removed`（R16）：A、B、C、D 四人，門檻 3；A 提案加 E，B 核准（2 票）；另案移除 B 生效；C 核准 → 仍只有 2 票（A、C），未生效；D 核准 → 生效。
  - `delay_recomputed_when_subject_gains_address`（R16）：兩人公司 A 提案移除 B 的唯一地址（進入延遲）；延遲期內先另案加入 b2（同 `member_ref`，A 核准）；`execute_matured` 時該案已是換鑰匙、依一般規則重算。
  - `threshold_change_applies_to_open_proposals`（R16）：三人、門檻 2；A 提案加 D；門檻另案改為 3 並生效；B 核准 → 2 票不足、未生效。
- [ ] **Step 2: 寫失敗測試（負向），各自指名中止常數。** `non_signer_cannot_propose`、`non_signer_cannot_approve`、`subject_cannot_approve_own_removal`（R5）、`cannot_remove_last_address`（R7）、`approve_after_expiry_aborts`（R8）、`add_existing_signer_aborts`、`remove_non_signer_aborts`、`signer_cap_enforced`（第 33 個地址）、`per_member_open_proposal_cap_enforced`（同成員第 4 個未結提案，R11）、`admin_threshold_below_two_aborts`、`anchor_threshold_zero_aborts`、`threshold_above_32_aborts`（R12）、`non_proposer_member_cannot_withdraw`（R9）、`non_subject_cannot_veto`、`veto_on_non_delayed_proposal_aborts`、`prune_live_proposal_aborts`、`member_ref_over_64_bytes_aborts`、`delayed_proposal_expires_seven_days_after_maturity`（R8 後半：延遲期滿後再過 `PROPOSAL_TTL_MS + 1`，`execute_matured` 中止、可 `prune`）。
- [ ] **Step 3:** `cd move/audit_anchor && sui move test governance` → 全部因函式不存在而失敗。
- [ ] **Step 4: 實作。** 判定順序固定為：（a）sender 在名單內；（b）提案存在且未失效；（c）依當下名單算出此案的「有資格成員集合」（R5）；（d）所需票數 = min(門檻, 有資格成員數)（R3），其中移除案在有資格成員恰為 1 時標為需延遲（R6）；（e）有效票 = 已核准地址中仍在名單內、且屬於有資格成員的不同 `member_ref` 數（R2）；（f）達標：需延遲者若尚未起算則記下起算時間並結束，不需延遲者立即執行並移除提案。`execute_matured` 走同一判定，額外要求已起算且時鐘 ≥ 起算 + `REMOVAL_DELAY_MS`；重算後不再需延遲者直接依（f）執行。集合大小有界（R11）。
- [ ] **Step 5:** `sui move test` 全綠，回報數量。對 Step 2 的每個守衛做一次 mutation（註解掉該 `assert!`，確認對應測試變紅），證據寫進回報。
- [ ] **Step 6:** Commit `feat(move): signer list with proposals and member-counted approvals replaces AnchorCap`。

### Task 3: 合約——錨定提案、對帳欄位、事件

**Files:**
- Modify: `move/audit_anchor/sources/audit_anchor.move`
- Test: `move/audit_anchor/tests/anchor_proposal_tests.move`

**Interfaces — Consumes:** Task 2 的 `approve`、`withdraw`、`prune`。**Produces:**

```move
/// base_seq = 提案當下的 chain.seq；執行後 seq 為 base_seq + 1。
public fun propose_anchor(chain: &mut EntityAnchorChain, manifest_hash: vector<u8>, merkle_root: vector<u8>,
    period_id: vector<u8>, base_seq: u64, supersedes_seq: u64, clock: &Clock, ctx: &mut TxContext);
public fun last_anchor_proposal_id(chain: &EntityAnchorChain): u64;          // 0 = 尚未錨定
public fun last_anchor_manifest_hash(chain: &EntityAnchorChain): vector<u8>;
public fun last_anchor_digest(chain: &EntityAnchorChain): vector<u8>;        // 執行那筆交易的 digest
```

`SnapshotAnchored` 加 `proposal_id: u64`、`preparer: address`、`approvers: vector<address>`（含編製人，依核准順序）。`link` 的算法與現況逐位元組相同。

- [ ] **Step 1: 寫失敗測試。**
  - `sole_signer_anchor_executes_in_one_tx`（C2）：`seq == 1`、`approvers == [A]`、`preparer == A`、`last_anchor_proposal_id == 1`。
  - `two_members_anchor_waits_for_reviewer`（C3）：A 提案後 `seq == 0`；B 核准後 `seq == 1`、事件 `approvers == [A, B]`、`last_anchor_manifest_hash` 等於提案的雜湊。
  - `anchor_threshold_one_lets_any_signer_anchor_alone`：門檻設為 1 後單人完成。
  - `link_matches_legacy_formula`：對固定輸入，`link` 等於 `sha2_256(prev_link || manifest_hash || merkle_root || period_id || bcs(seq))`（沿用既有測試的期望值）。
  - `competing_anchor_proposals_first_wins`（R10）：兩案同 `base_seq`；第一案執行後，核准第二案中止（序號已變動）；任何人可 `prune` 第二案。
  - 負向：`anchor_bad_hash_len_aborts`、`anchor_period_too_long_aborts`、`propose_anchor_wrong_base_seq_aborts`（`base_seq != chain.seq`）、`prune_live_anchor_proposal_aborts`、`anchor_on_older_object_version_aborts`（版本閘門保留）。
- [ ] **Step 2:** `sui move test anchor_proposal` → 失敗。
- [ ] **Step 3: 實作。** 錨定動作的門檻用 `anchor_threshold`，其餘判定與 Task 2 Step 4 相同（沒有迴避、沒有延遲）。執行時把 `ctx.digest()` 存入最近一次錨定。改寫檔頭註解：權限來自 sender，代付交易的 sender 仍是簽署人（R1）。
- [ ] **Step 4:** `sui move test` 全綠，回報數量；mutation 證據同 Task 2。
- [ ] **Step 5:** 跑 `sui-code-review`（move-code-quality → sui-security-guard → sui-red-team）。blocker 修完；其餘進 `tasks/observations.md`。
- [ ] **Step 6:** Commit `feat(move): anchoring goes through proposals; events record preparer and approvers`。

### Task 4: 發佈到 testnet（需使用者確認）

載入 `sui-dev-agents:sui-deployer`。

**Files:** Modify `move/audit_anchor/Move.toml`（`published-at` 與註解）、`services/api/.env.example`（`ANCHOR_PACKAGE_ID`、`ANCHOR_ORIGINAL_PACKAGE_ID`）。

- [ ] **Step 1:** `sui move build` 無錯誤、無新警告。
- [ ] **Step 2:** **發佈前向使用者確認**用哪個地址發佈、`UpgradeCap` 留在該地址（設計 §5.1）。得到確認後 `sui client publish`。
- [ ] **Step 3:** 記下 package id、`UpgradeCap` object id、發佈交易 digest，寫進 `Move.toml` 註解與本 task 回報。請使用者在 Enoki Portal 把允許呼叫的函式換成新 package 的十個：`create_chain`、`propose_add_signer`、`propose_remove_signer`、`propose_set_thresholds`、`propose_anchor`、`approve`、`withdraw`、`veto`、`execute_matured`、`prune`（`migrate` 不代付）。
- [ ] **Step 4:** Commit `chore(move): publish audit_anchor with signer governance to testnet`。

### Task 5: anchor-svc——讀新物件、組交易、解析結果

**Files:**
- Modify: `services/anchor-svc/src/domain/types.ts`、`src/adapter/grpcChainAdapter.ts`、`src/index.ts`
- Create: `services/anchor-svc/src/core/buildChainTx.ts`
- Delete: `src/core/buildAnchorPtb.ts`、`src/core/buildRegistry.ts`、`src/core/registry.ts`、`src/core/resolveChain.ts`、`src/adapter/suiChainAdapter.ts`、`scripts/verify-registry-builder.ts`、`scripts/bootstrap.ts` 及其測試（逐檔列在回報，C11）
- Test: `services/anchor-svc/test/buildChainTx.test.ts`、`test/grpcChainAdapter.test.ts`（改寫）

**Interfaces — Produces（由 `@subledger/anchor-svc` 匯出）：**

```ts
export interface SignerEntry { address: string; memberRef: Uint8Array }
export type ProposalAction =
  | { kind: 'addSigner'; address: string; memberRef: Uint8Array }
  | { kind: 'removeSigner'; address: string }
  | { kind: 'setThresholds'; admin: bigint; anchor: bigint }
  | { kind: 'anchor'; manifestHash: Uint8Array; merkleRoot: Uint8Array; periodId: Uint8Array; baseSeq: bigint; supersedesSeq: bigint };
export interface OpenProposal {
  id: bigint; action: ProposalAction; proposer: string; approvals: string[];
  createdAtMs: bigint; expiresAtMs: bigint; delayStartedAtMs: bigint | null;
}
export interface LastAnchor { proposalId: bigint; manifestHash: Uint8Array; digest: string }
export interface ChainState {
  entityRef: Uint8Array; latestLink: Uint8Array; seq: bigint; version: bigint;
  signers: SignerEntry[]; adminThreshold: bigint; anchorThreshold: bigint;
  proposals: OpenProposal[]; lastAnchor: LastAnchor | null;
}
export type ChainIntent =
  | { kind: 'createChain'; entityRef: Uint8Array; memberRef: Uint8Array }
  | { kind: 'proposeAddSigner'; chainObjectId: string; address: string; memberRef: Uint8Array }
  | { kind: 'proposeRemoveSigner'; chainObjectId: string; address: string }
  | { kind: 'proposeSetThresholds'; chainObjectId: string; admin: bigint; anchor: bigint }
  | { kind: 'proposeAnchor'; chainObjectId: string; args: AnchorCallArgs; baseSeq: bigint }
  | { kind: 'approve' | 'withdraw' | 'veto' | 'executeMatured' | 'prune'; chainObjectId: string; proposalId: bigint };
/** txKind = base64 的 TransactionKind bytes（不含 sender 與 gas）。 */
export function buildChainTx(packageId: string, intent: ChainIntent): Promise<{ txKind: string; moveCallTarget: string }>;
export function allChainMoveCallTargets(packageId: string): string[];
export type ChainEvent =
  | { type: 'ChainCreated'; chainId: string; entityRef: Uint8Array; creator: string; memberRef: Uint8Array }
  | { type: 'ProposalCreated'; chainId: string; proposalId: bigint; proposer: string }
  | { type: 'ProposalApproved'; chainId: string; proposalId: bigint; approver: string }
  | { type: 'ProposalCancelled'; chainId: string; proposalId: bigint; by: string; reason: 'withdrawn' | 'vetoed' | 'expired' | 'stale' }
  | { type: 'SnapshotAnchored'; chainId: string; seq: bigint; periodId: Uint8Array; manifestHash: Uint8Array;
      merkleRoot: Uint8Array; link: Uint8Array; supersedesSeq: bigint; proposalId: bigint; preparer: string; approvers: string[] };
export type TxOutcome =
  | { status: 'success'; events: ChainEvent[]; sender: string }
  | { status: 'aborted'; abortCode: string; sender: string }
  | { status: 'notFound' };
export interface SuiChainPort {
  getChainState(chainObjectId: string): Promise<ChainState>;
  /** 只回傳來自 packageId 的事件；其他 package 的同名事件一律丟棄。 */
  getTxOutcome(digest: string, packageId: string): Promise<TxOutcome>;
}
export function normalizeAddress(a: string): string;   // 小寫、補滿 64 個十六進位字元、帶 0x
```

`AnchorCallArgs`、`HASH_LEN`、`MAX_REF_LEN`、`makeEntityMutex`、`deriveEntityRef` 保留。

- [ ] **Step 1: 寫失敗測試。** `buildChainTx.test.ts`：每種 intent 產出的 `moveCallTarget` 等於 `${packageId}::audit_anchor::<函式名>`，反序列化 `txKind` 後恰有一個 MoveCall、引數個數與型別正確、會用到時鐘的帶 `0x6`；`proposeAnchor` 對 31 bytes 的雜湊拋 `AnchorError('BAD_HASH_LEN')`；`allChainMoveCallTargets` 回傳十個且不重複。`grpcChainAdapter.test.ts`：以假 client 餵入物件 JSON → `getChainState` 解析出 signers、兩個門檻、含四種動作的提案、`lastAnchor`（尚未錨定時為 `null`）；地址以大寫與短寫出現時輸出為正規化形式（Review Focus 5）；`getTxOutcome` 對成功、中止、查無三種回應各回對應狀態，且丟棄 package 不符的事件。
- [ ] **Step 2:** `npm run test --workspace services/anchor-svc -- buildChainTx grpcChainAdapter` → 失敗。
- [ ] **Step 3:** 實作。`getChainState` 的欄位路徑以 Task 1 Step 5 實測的回應形狀為準。
- [ ] **Step 4:** 受影響測試全綠；`npm run typecheck` 在 anchor-svc 為 0（api 此時會紅，Task 6、7 修）。
- [ ] **Step 5:** 改寫 `scripts/e2e.ts`：對 testnet 用兩把測試私鑰自付 gas 走一遍建鏈 → 加第二位簽署人 → 提案錨定 → 核准，印出每步 digest 與最後的 `ChainState`。實跑一次，輸出貼進回報。
- [ ] **Step 6:** Commit `feat(anchor-svc): read signer governance state, build chain transactions, parse outcomes`。

### Task 6: 後端——代付、待執行紀錄、意圖端點（建鏈與名單異動）

載入 `sui-dev-agents:sui-enoki`。動手前讀 `services/api/src/http/access.ts`（路由存取宣告）、`src/auth/ports.ts`（注入介面的寫法）、`src/app.ts`（`buildApp`）。

**Files:**
- Create: `services/api/src/chain/ports.ts`、`src/chain/enokiSponsor.ts`、`src/chain/memberRef.ts`、`src/chain/chainService.ts`、`src/chain/chainRoutes.ts`、`src/store/chainTxStore.ts`
- Modify: `src/store/schema.sql`（新表 `chain_tx`；`entities` 加 `chain_enabled_by`、`chain_enabled_at`、`chain_enabled_digest`）、`src/app.ts`（注入 `GasSponsorPort`、掛路由）、`src/config.ts`（讀代付金鑰；移除 `ENTITY_CHAIN_ID`、`ENTITY_CAP_ID`）、`src/store/seed.ts`（不再寫鏈 ID）、`.env.example`
- Test: `services/api/test/chain.service.test.ts`、`test/chain.routes.test.ts`、`test/support/fakeChain.ts`、`test/monkey.chain.test.ts`

**Interfaces — Consumes:** Task 5 全部。**Produces:**

```ts
// ports.ts
export interface GasSponsorPort {
  sponsor(input: { txKind: string; sender: string; allowedMoveCallTargets: string[] }): Promise<{ bytes: string; digest: string }>;
  execute(input: { digest: string; signature: string }): Promise<void>;   // 可能拋錯或逾時；呼叫端不得據此下結論
}
// memberRef.ts
export function deriveMemberRef(entityId: string, accountId: string): Uint8Array; // sha256(`subledger:member:v1:${entityId}:${accountId}`)，32 bytes
// chainTxStore.ts
export type ChainTxStatus = 'AWAITING_SIGNATURE' | 'SUBMITTED' | 'SUCCEEDED' | 'ABORTED' | 'NOT_LANDED';
export interface ChainTxRow { digest: string; entityId: string; accountId: string; sender: string; intentJson: string;
  status: ChainTxStatus; abortCode: string | null; createdAt: string; expiresAt: string }
// chainService.ts
export type ClientIntent =
  | { kind: 'createChain' }
  | { kind: 'proposeAddSigner'; credentialAddress: string }
  | { kind: 'proposeRemoveSigner'; address: string }
  | { kind: 'proposeSetThresholds'; admin: number; anchor: number }
  | { kind: 'proposeAnchor'; snapshotId: string }                          // Task 7 實作
  | { kind: 'approve' | 'withdraw' | 'veto' | 'executeMatured' | 'prune'; proposalId: string };
export interface ChainDeps { db: Db; chain: SuiChainPort; sponsor: GasSponsorPort; cfg: ApiConfig;
  mutex: { run<T>(key: string, fn: () => Promise<T>): Promise<T> }; now(): Date }
export interface ChainTxResultDTO { status: 'SUCCEEDED'; chain: ChainViewDTO; anchor: AnchorDTO | null }
export function getChainView(deps: ChainDeps, entityId: string, accountId: string): Promise<ChainViewDTO>;
export function prepareChainTx(deps: ChainDeps, a: { entityId: string; accountId: string; sender: string; intent: ClientIntent }): Promise<{ bytes: string; digest: string }>;
export function executeChainTx(deps: ChainDeps, a: { entityId: string; accountId: string; digest: string; signature: string }): Promise<ChainTxResultDTO>;
export function reconcileEntity(deps: ChainDeps, entityId: string): Promise<void>;   // Task 7 補上錨定部分
```

路由（皆為公司成員才可用，照 `access.ts` 宣告）：`GET /entities/:id/chain` → `ChainViewDTO`；`POST /entities/:id/chain/tx`（body `{ sender, intent }`）；`POST /entities/:id/chain/tx/execute`（body `{ digest, signature }`）。

`ChainViewDTO`：`{ enabled: boolean, chainObjectId, seq, adminThreshold, anchorThreshold, signers: [{ address, memberAccountId | null, memberEmail | null, credentialKind | null, credentialRevoked: boolean }], proposals: [{ id, action, proposer, approvals, expiresAt, delayEndsAt | null, votesHave, votesNeeded, iCanApprove, iCanVeto, iCanWithdraw, staleReason }], unrecordedAnchors: boolean }`。`staleReason` 為 `'expired' | 'seqMoved' | 'superseded' | null`。`memberAccountId` 由 `deriveMemberRef` 對該公司每位成員反查；查不到為 `null`（畫面顯示「未知成員」）。

錯誤碼：`CHAIN_NOT_PROVISIONED` 409（沿用）、`CHAIN_ALREADY_PROVISIONED` 409、`CREDENTIAL_NOT_OWNED` 403、`NOT_A_SIGNER` 403、`INTENT_STATE_MISMATCH` 409、`UNKNOWN_CHAIN_TX` 404、`SPONSOR_UNAVAILABLE` 503、`CHAIN_TX_ABORTED` 409（message 帶中止原因）、`RATE_LIMITED` 429。頻率上限：每帳號每小時 30 筆、每公司每小時 100 筆申請（含鏈上中止者）。待執行紀錄有效期用 Task 1 V6 的實測值。

- [ ] **Step 1: 寫 `test/support/fakeChain.ts`。** 一個記憶體內的 `SuiChainPort` 加 `GasSponsorPort`：`sponsor` 回傳可預測的 `digest`；`execute` 依 intent 套用簡化規則（建鏈、加人、移人、設門檻、按成員算票、達標執行、撤回、依注入時鐘到期）並產生對應事件；可設定下一次 `execute`「拋逾時但其實成功」「鏈上中止」「永遠不上鏈」；可用 `direct(...)` 模擬不經服務的直接呼叫；計數 `sponsor` 被呼叫的次數。合約規則的權威是 Move 測試，這個替身只需涵蓋本計畫測試用到的路徑。
- [ ] **Step 2: 寫失敗測試。** `chain.service.test.ts`：
  - 建鏈：成員以名下憑證送 `createChain` → `prepare` 回 `{ bytes, digest }`、`chain_tx` 一筆 `AWAITING_SIGNATURE`；`execute` 後 `entities.chain_object_id` 寫入、`chain_enabled_by` 為該帳號；`ChainCreated` 的 `entityRef` 不等於推導值或 `creator` 不是該成員憑證 → 不寫入（守衛）。
  - 已啟用再送 `createChain` → `CHAIN_ALREADY_PROVISIONED`，`sponsor` 呼叫數不變。
  - C4 四個負向各一：非成員、sender 非該帳號憑證（`CREDENTIAL_NOT_OWNED`）、憑證已撤銷、sender 不在鏈上名單（`NOT_A_SIGNER`）；每個都斷言 `sponsor` 呼叫數為 0。
  - `proposeAddSigner`：`credentialAddress` 不是該公司任何成員名下未撤銷的憑證 → `INTENT_STATE_MISMATCH`；合法時送上鏈的 `memberRef` 等於 `deriveMemberRef(entityId, 該憑證所屬帳號)`。
  - C5：`execute` 收到沒記過的 digest → `UNKNOWN_CHAIN_TX`；別家公司或別的帳號的 digest 亦同。
  - C6 三情境：`execute` 逾時但已成功 → 回成功、紀錄 `SUCCEEDED`；鏈上中止 → `CHAIN_TX_ABORTED`、紀錄 `ABORTED` 且帶 `abortCode`；始終不上鏈 → 紀錄停在 `SUBMITTED`，超過有效期後下一次 `getChainView` 轉為 `NOT_LANDED`。
  - Review Focus 2：同帳號同 intent 在上一筆仍為 `AWAITING_SIGNATURE` 時再次 `prepare` → 成功回新的一筆，舊的標為 `NOT_LANDED`。
  - 頻率上限：第 31 筆回 `RATE_LIMITED`。
  - `getChainView`：鏈上有不屬於任何成員的 `memberRef` → 該列 `memberAccountId: null`；地址以大寫出現仍對得上成員（Review Focus 5）；`iCanApprove` 對已表示過意見的成員與被迴避的當事人為 `false`。
- [ ] **Step 3:** `chain.routes.test.ts`：三條路由未登入 401、非成員與不存在的公司回應相同；`monkey.chain.test.ts`：對 `intent` 送缺欄位、未知 `kind`、`proposalId` 非數字、超長字串、巢狀物件 → 一律 400 且 `sponsor` 呼叫數為 0。
- [ ] **Step 4:** 跑上述三檔 → 失敗。
- [ ] **Step 5: 實作。** `prepareChainTx` 內每家公司一把互斥鎖（沿用 `makeEntityMutex`）。`enokiSponsor.ts` 用 `EnokiClient.createSponsoredTransaction({ network, transactionKindBytes, sender, allowedMoveCallTargets })` 與 `executeSponsoredTransaction`。`executeChainTx`：把紀錄改為 `SUBMITTED` → 呼叫 `execute`（吞掉錯誤）→ `getTxOutcome(digest)` 決定終態。
- [ ] **Step 6:** 受影響測試全綠；Step 2 每個守衛的 mutation 證據寫進回報。
- [ ] **Step 7:** Commit `feat(api): sponsored chain transactions from server-built intents; companies enable their own chain`。

### Task 7: 後端——錨定走提案、確認綁定內容、對帳

**Files:**
- Modify: `services/api/src/http/anchorService.ts`（移除 `prepareAnchor`、`confirmAnchor`、`requireChain` 的 cap 部分；保留 `computeSupersedesChainSeq`）、`src/http/routes.ts:1528-1558`（刪兩條路由）、`src/chain/chainService.ts`、`src/store/snapshotStore.ts`（狀態加 `PENDING_REVIEW`、欄位 `proposal_id`）、`src/store/anchorStore.ts` 與 `schema.sql`（`anchors` 加 `proposal_id`、`preparer`、`approvers_json`；`snapshots` 加 `proposal_id`；`entities` 加 `unrecorded_anchors`）、`src/store/db.ts`（欄位遷移）、`src/periodLock/anchorStaleness.ts` 與 `cockpit.ts`（認得 `PENDING_REVIEW`）
- Test: `services/api/test/chain.anchor.test.ts`、`test/chain.reconcile.test.ts`；改寫 `test/anchorService.test.ts`、`test/routes.anchors.test.ts`、`test/anchorGuards.test.ts`（逐檔列在回報）

**Interfaces — Consumes:** Task 6 的 `ChainDeps`、`prepareChainTx`、`executeChainTx`、`reconcileEntity`、`fakeChain`。**Produces:** `SnapshotStatus = 'FROZEN' | 'PENDING_REVIEW' | 'ANCHORED'`；`AnchorDTO` 加 `proposalId: string | null; preparer: string | null; approvers: string[]; legacy: boolean`；`GET /entities/:id/anchors` 回傳形狀其餘不變。

**舊合約的紀錄（設計 §9 最後一項）：** `anchors` 加 `package_id`。資料庫遷移把既有列填入舊 package id，並把既有 `entities.chain_object_id`、`cap_object_id` 清為 NULL（示範公司視為尚未啟用）。`legacy = package_id !== cfg.anchorPackageId`。新鏈的 `seq` 從 0 重新起算，所以唯一約束是 `(entity_id, package_id, seq)`，且 `computeSupersedesChainSeq` 與對帳只看非 legacy 的列。

- [ ] **Step 1: 寫失敗測試。** `chain.anchor.test.ts`：
  - `proposeAnchor` 沿用舊 prepare 的每一項檢查，各一個負向：快照不屬於該公司、非 `FROZEN`、非最新 seq（`ANCHOR_SUPERSEDED`）、鏈上 `entityRef` 不符。雜湊取自資料庫快照，body 多送的雜湊欄位被忽略。
  - C2：一人公司 `proposeAnchor` 執行後快照 `ANCHORED`、`anchors` 一筆且 `preparer` 與 `approvers` 為該地址。
  - C3：兩人、門檻 2：甲執行後快照 `PENDING_REVIEW`、`proposal_id` 已記、`anchors` 無新增；乙 `approve` 執行後 `ANCHORED`、`approvers` 含兩人。
  - 核准前比對：把鏈上提案的 `manifestHash` 改成與快照不同（用 `fakeChain.direct` 造一個）→ 乙 `approve` 回 `INTENT_STATE_MISMATCH`，`sponsor` 呼叫數不變。
  - 確認綁定（C5）：`getTxOutcome` 回傳的 `SnapshotAnchored` 之 `chainId` 非該公司的鏈、或 `manifestHash`／`periodId` 與快照不符 → 快照不變、`anchors` 無新增。
  - 舊紀錄：遷移後既有 `anchors` 列 `legacy: true`、該公司 `enabled: false`；重新啟用後第一次錨定的 `supersedesSeq` 為 0（不引用舊鏈的序號），且新舊列的 `seq` 相同也不衝突。
  - Review Focus 1：乙、丙同時核准，丙的交易中止（提案已不存在）→ 丙得到的回應是成功且 `anchor` 為乙完成的那筆。
  - Review Focus 3：快照 v1 為 `PENDING_REVIEW` 時凍結 v2 → `getChainView` 中 v1 的提案 `staleReason: 'superseded'`；對它 `approve` 回 `ANCHOR_SUPERSEDED`；v2 可直接 `proposeAnchor`。
- [ ] **Step 2:** `chain.reconcile.test.ts`（C6、C6a）：
  - 交易成功後、在寫資料庫前拋錯（注入）→ 下一次 `getChainView` 後快照 `ANCHORED`、`anchors` 恰一筆；再讀一次仍恰一筆。
  - `fakeChain.direct` 直接核准使錨定完成 → 下一次讀取後快照 `ANCHORED`、`anchors` 由 `lastAnchor.digest` 取回事件補寫。
  - 直接撤回、到期被清除 → 快照回 `FROZEN`、`proposal_id` 清空。
  - 直接連續錨定兩次（`seq` 比資料庫多 2）→ `unrecordedAnchors: true`、只補最近一筆且僅在其雜湊對得上某份快照時；對不上則不寫任何 `anchors`。
- [ ] **Step 3:** 跑兩檔 → 失敗。
- [ ] **Step 4: 實作。** 快照狀態轉移照設計 §5.2 的表；每次 `getChainView` 與每次 `executeChainTx` 之後呼叫 `reconcileEntity`。寫 `ANCHORED` 與 `insertAnchor` 在同一個資料庫交易，並以 `(entity_id, package_id, seq)` 唯一約束防重複。
- [ ] **Step 5:** 受影響測試全綠；`grep -rn "anchor/prepare\|anchor/confirm\|capObjectId\|ENTITY_CAP_ID\|getCapOwner" services/api/src` 無結果（C12）；mutation 證據寫進回報。
- [ ] **Step 6:** Commit `feat(api): anchoring through proposals; confirmation binds chain, hashes and period; reconciliation from chain state`。

### Task 8: 後端——簽署人不能被直接移出公司

**Files:**
- Modify: `services/api/src/http/tenancyRoutes.ts:37-38`、`src/store/tenancyStore.ts`（`removeMember`）、成員自行退出的路由（若存在，同一守衛）
- Test: `services/api/test/tenancy.signers.test.ts`

- [ ] **Step 1: 寫失敗測試（C6b）。** 乙名下一個地址在鏈上名單：`DELETE /entities/:id/members/:乙` 回 409 `MEMBER_IS_SIGNER`、乙仍是成員；乙自行退出同樣 409；鏈上移除乙的全部地址後再刪 → 成功。公司尚未啟用鏈 → 行為與 1a 相同。讀鏈失敗 → 5xx，不得當成「不是簽署人」而放行。
- [ ] **Step 2:** `npm run test --workspace services/api -- tenancy.signers` → 失敗。
- [ ] **Step 3:** 實作：移除前 `getChainState`，以 `deriveMemberRef` 比對名單。
- [ ] **Step 4:** 該檔與 `tenancy.entities`、`monkey.tenancy` 全綠；拿掉守衛時第一個測試變紅的證據寫進回報。
- [ ] **Step 5:** Commit `fix(api): a member who is an on-chain signer cannot be removed from the company until removed on chain`。

### Task 9: 前端——目前使用的簽名憑證

載入 `sui-dev-agents:sui-frontend`、`sui-dev-agents:sui-enoki`。做法以 Task 1 V4 的實測結果為準。

**Files:**
- Create: `web/src/signing/SigningCredentialContext.tsx`、`web/src/signing/SigningCredentialPicker.tsx`
- Modify: `web/src/auth/ActionSignerBridge.tsx`、`web/src/wallet/useWallet.ts`（移除 `signAndExecute`）、`web/src/workspaces/settings/CredentialsPanel.tsx`、`web/src/App.tsx`、`web/src/auth/AuthContext.tsx`（session 失效時一併登出 Enoki 錢包）
- Test: `web/src/signing/SigningCredentialContext.test.tsx`、改寫 `web/src/auth/ActionSignerBridge.test.tsx`

**Interfaces — Produces:**

```ts
export interface SigningCredential { address: string; kind: 'zklogin' | 'wallet'; label: string }
export type SigningStatus = 'ready' | 'needsReauth' | 'walletNotAuthorized' | 'none';
export function useSigningCredential(): {
  credential: SigningCredential | null;
  status: SigningStatus;
  available: SigningCredential[];                       // 該帳號名下未撤銷的憑證
  select(address: string): void;                        // 記在 localStorage：`subledger.signingCredential.<accountId>`（只存地址）
  restore(): Promise<void>;                             // needsReauth → 重新 Google 登入；walletNotAuthorized → 重新授權該錢包
  signPersonalMessage(message: Uint8Array): Promise<{ signature: string }>;
  signSponsoredBytes(bytesB64: string): Promise<{ signature: string }>;
};
```

- [ ] **Step 1: 寫失敗測試。** 預設選 Google 憑證；`select` 後重新整理仍是所選；C7：呼叫 `dAppKit.connectWallet`（current account 變成外部錢包）前後，`credential.address` 與 `signPersonalMessage` 實際使用的帳號都不變；所選憑證被撤銷 → 回到預設；`status === 'needsReauth'` 時 `restore()` 觸發 Google 登入流程；`ActionSignerBridge` 註冊的 signer 回傳的 `address` 等於 `credential.address`；session 失效（401）時 Enoki 錢包一併登出、`status` 變為 `none`。
- [ ] **Step 2:** `npm run test --workspace web -- SigningCredentialContext ActionSignerBridge` → 失敗。
- [ ] **Step 3:** 實作（簽名直接對所選憑證對應的 wallet-standard 錢包呼叫 feature，不讀 `useCurrentAccount`）。
- [ ] **Step 4:** 設定頁的憑證區塊標出「目前用來簽名」並可切換；`needsReauth` 與 `walletNotAuthorized` 各有一個可按的恢復動作。先出畫面草案與獨立審閱（`frontend-design-rule`）。
- [ ] **Step 5:** 受影響測試全綠；Playwright 實點：登入 → 設定頁切換憑證 → 做一次簽核。
- [ ] **Step 6:** Commit `feat(web): signing credential is chosen explicitly and no longer follows the connected wallet`。

### Task 10: 前端——鏈上動作與簽署人區塊

**Files:**
- Create: `web/src/api/chain.ts`、`web/src/workspaces/settings/SignersPanel.tsx`、`web/src/workspaces/settings/ProposalRow.tsx`
- Modify: `web/src/api/types.ts`、`web/src/api/endpoints.ts`、設定頁掛載處、`web/src/workspaces/settings/settings.css`、`settingsErrors.ts`
- Test: `web/src/api/chain.test.tsx`、`web/src/workspaces/settings/SignersPanel.test.tsx`、`web/src/test/monkey.signers.test.tsx`

**Interfaces — Consumes:** Task 6 的三條路由與 `ChainViewDTO`、Task 9 的 `useSigningCredential`。**Produces:**

```ts
export function useChainView(entityId: string): UseQueryResult<ChainViewDTO>;
/** prepare → signSponsoredBytes → execute；成功後使 chain view、anchors、snapshots 的查詢失效。 */
export function useChainAction(entityId: string): { run(intent: ClientIntent): Promise<ChainTxResultDTO>; pending: boolean; error: Error | null };
```

- [ ] **Step 1: 寫失敗測試。** `chain.test.tsx`：`run` 依序打 prepare、簽、execute，`sender` 為 `credential.address`；簽名被使用者取消 → 不打 execute、`error` 為可讀訊息；`CHAIN_TX_ABORTED` 的 message 顯示給使用者。`SignersPanel.test.tsx`：未啟用 → 只有「啟用鏈上錨定」；名單列出成員、地址（短寫加複製）、憑證種類，`memberAccountId: null` 顯示「未知成員」，`credentialRevoked` 顯示標示與「提案移除」；提案列顯示動作、已核准的人、還差幾人、到期時間，延遲中的移除案顯示可生效時間；`iCanApprove`／`iCanVeto`／`iCanWithdraw` 決定按鈕是否出現；所選憑證不在名單 → 鏈上動作按鈕停用並顯示原因與「提案加入此憑證」（Review Focus 4）；每次簽名前的確認框寫明將以哪個憑證簽。
- [ ] **Step 2:** `npm run test --workspace web -- chain.test SignersPanel` → 失敗。
- [ ] **Step 3:** 畫面草案與獨立審閱後實作。提案加人的對象只列「該公司成員名下、尚未在名單內的憑證」。
- [ ] **Step 4:** monkey：連按核准、名單 32 筆、極長 email、視窗 375／769／1280 三種寬度不破版（沿用 1a 設定頁的作法）。
- [ ] **Step 5:** 受影響測試全綠；Playwright 實點啟用與加人。Commit `feat(web): signers panel with proposals, approvals and thresholds`。

### Task 11: 前端——待我核准與錨定步驟

**Files:**
- Create: `web/src/components/chrome/PendingApprovals.tsx`
- Modify: `web/src/steps/AnchorStep.tsx`、導覽列掛載處、`web/src/api/hooks.ts`（移除 anchor prepare／confirm 的 hooks）、`web/src/workspaces/close/CloseCockpit.tsx`（認得待覆核）
- Test: 改寫 `web/src/steps/AnchorStep.test.tsx`、`web/src/test/monkey.anchor.test.tsx`、`monkey.anchor.dedupe.test.tsx`；新增 `web/src/components/chrome/PendingApprovals.test.tsx`

- [ ] **Step 1: 寫失敗測試。** `AnchorStep`：`votesNeeded === 1` → 一顆「錨定」鈕，完成後顯示慶祝與雜湊鏈（現況行為）；否則 → 「送出覆核」，送出後顯示待覆核、編製人、等待誰；覆核人進入同一步驟看到期間、`manifestHash`、編製人、快照內容入口與「核准」；`staleReason: 'superseded'` → 核准鈕停用並說明（Review Focus 3）；核准時他人已完成 → 直接顯示已錨定（Review Focus 1）；公司未啟用 → 導向設定頁的啟用按鈕而不是錯誤。`PendingApprovals`：`iCanApprove` 的提案數大於 0 時導覽列顯示數量，點入列出並可前往對應畫面；為 0 時不顯示。
- [ ] **Step 2:** `npm run test --workspace web -- AnchorStep PendingApprovals monkey.anchor` → 失敗。
- [ ] **Step 3:** 畫面草案與獨立審閱後實作。
- [ ] **Step 4:** 受影響測試全綠；Playwright 實點兩個帳號的送出與核准。Commit `feat(web): anchor step submits for review; pending approvals shown in the navigation`。

### Task 12: E2E——替身與實走流程

動手前讀 `web/e2e/s7-identity.spec.ts`、`web/e2e/helpers.ts` 與 1a 計畫 Task 12，沿用同一個測試進入點與假身分服務。

**Files:**
- Modify: API 的 E2E 測試進入點（注入 `fakeChain` 作為 `SuiChainPort` 與 `GasSponsorPort`；把 `test/support/fakeChain.ts` 移到進入點可 import 的位置）、前端測試進入點（提供一個可簽 personal message 與代付 bytes 的測試用憑證）
- Create: `web/e2e/s8-signers-anchor.spec.ts`
- Modify: `web/e2e/s1-close.spec.ts:43-57`（移除 known gap 的跳過，改接新流程或刪除重複段並在回報說明）

- [ ] **Step 1: 寫 `s8-signers-anchor.spec.ts`（C8）。** 瀏覽器不裝錢包擴充功能，兩個瀏覽器 context 代表甲、乙：甲登入 → 建立公司 → 設定頁啟用鏈上錨定 → 邀請乙；乙登入接受；甲提案加入乙（一人公司立即生效）；甲走到錨定步驟送出覆核 → 顯示待覆核；乙看到導覽列的待核准數量 → 核准 → 兩邊都顯示已錨定；`GET /entities/:id/anchors` 最新一筆的 `approvers` 含兩個地址。另一個測試：乙核准前甲撤回 → 快照回到可重新送出。
- [ ] **Step 2:** `npm run e2e --workspace web -- s8-signers-anchor` 先紅後綠；既有 E2E 全部重跑並報數量。
- [ ] **Step 3:** Commit `test(e2e): enable chain, add a signer, submit and approve an anchor without a wallet extension`。

### Task 13: 收尾全量驗證

- [ ] **Step 1:** 全量：`sui move test`、anchor-svc、api（用 Global Constraints 的指令）、web、rules-engine、全部 E2E。逐套報數量，並與 Task 0 基線比較（C10）。`npm run typecheck` 為 0；`npm run build --workspace web` 成功；`npm ls @mysten/sui` 單一版本。
- [ ] **Step 2:** C12：`grep -rn "ENTITY_CAP_ID\|capObjectId\|cap_object_id\|0x6aa2a0404013d3ea" services web/src move --include='*.ts' --include='*.tsx' --include='*.toml' --include='*.example'` 只剩資料表欄位定義與遷移（列出每一處並說明）。
- [ ] **Step 3:** 彙整 C11：所有刪除或改寫的既有測試，逐檔一行理由，寫進設計文件的修訂紀錄。
- [ ] **Step 4:** 對照設計 C1–C12 與 `tasks/spec.md` A3 逐條列 PASS／FAIL 與證據，寫成 `task-13-report.md`（放 SDD ledger 目錄）。
- [ ] **Step 5（C9，需使用者）：** 使用者用真的 Google 帳號與第二個帳號在 testnet 實走 Task 12 的流程；記下建鏈、加人、提案、核准四筆 digest，確認每筆的 gas owner 不是使用者地址。
- [ ] **Step 6:** `security-review` skill → dual-review（Round 1 外部輪附 `sui-code-review` 所列 skills；Round 2 逐項執行）。verdict 為 `Ship as-is` 或 `Ship with B-nits` 才算完成；B 進 `tasks/observations.md`。
- [ ] **Step 7:** 更新 `tasks/progress.md`、`tasks/notes.md`（verdict 與各輪 findings 計數）；1a 設計 §5.4、§5.5 依設計 §10 修訂。
