# AGENTS.md

<!-- guardian:begin（這一段由 guardian install 維護，請勿手改） -->
## guardian 工作流程

這個專案用 guardian 管理 AI 任務。只要任務會修改檔案，就照下面的流程。guardian 不限制你能用的指令，只檢查結果並留快照。

### 一般任務

1. `guardian start "<任務描述>"`：建立任務分支與 baseline。
2. 打開 `.guardian/current-task.md`，填完「範圍、入口、驗證方式、不做什麼」再動工。
3. 只改宣告範圍內的檔案。範圍不夠時：`guardian scope <modify|add|delete> <路徑...> --reason="<理由>"`。
4. `guardian check`：沒過就照訊息修正後重跑，直到通過。
5. `git add -A` 後 `git commit`。check 之後只要再動過檔案，就要重跑 check。
6. 在 `.guardian/current-task.md` 填「完成摘要」，執行 `guardian finish`。
   finish 會要求你先向使用者展示結果並取得同意，再帶 `--approved` 重跑。

### 實驗任務

想先試做、展示給使用者看，再決定要不要正式做時：

- `guardian start --lab "<描述>"`：開實驗分支。不用宣告、不用 check，可以自由 commit。這條分支不會被合併。
- 預期會留下來的修改，直接寫在正式位置；只有一次性的腳本與展示用的東西放 `lab.dir` 指定的目錄。
- 展示給使用者看之後，由使用者決定：
  - 丟掉：`guardian finish --discard`
  - 整個轉成正式任務：`guardian start "<任務描述>" --from-lab`
  - 只留下幾個檔案：`guardian start "<任務描述>" --from-lab <路徑...>`
- 轉正之後照一般任務走完整流程。先整理再 check：放錯位置的檔案搬到正式位置，實驗用的臨時寫法清掉。
- 留下來重複使用的實驗工具，放在 `.guardian/config.json` 的 `lab.dir` 指定的目錄。

### 專案脈絡文件

專案根目錄的 `PROJECT.md`（檔名以 `.guardian/config.json` 的 `projectDoc` 為準）記錄目標、當下方向、架構、決策與已放棄的方向，是換 session 或交接時的入口。

- 開始任務前先讀它。
- 任務改變了方向、架構或決策時，更新它（不需要宣告範圍）。它不是流水帳：每次做了什麼由任務日誌記錄。
- 使用者的要求和它的「非目標」或已放棄的方向衝突時，先提出來確認。
- 它還是空白模板時，提醒使用者，並在使用者同意後讀專案、和使用者對談把它填起來。

### 做事原則

- 需求不清楚或有多種解讀時，先問使用者，不要自己選一個。
- 只做任務要求的事：不加沒要求的功能，不順手重構或調整格式。
- 新寫之前，先找專案裡有沒有現成可用的。
- 修 bug 先找出根因，不在下游加特例繞過。
- 會影響專案資料夾以外的操作（資料庫、遠端機器、燒錄、全域設定），先取得使用者同意；這類操作快照救不回來。

### 被擋下時

- 訊息固定四段：哪裡沒過、為什麼有這條、下一步、禁止的捷徑。照「下一步」做。
- 訊息要求你詢問使用者時，一定要問，不要自己決定。
- 訊息寫「停手，向使用者回報」時，停止修改並說明狀況。
- 詳細結果在 `.guardian/report.md`，你和使用者讀的是同一份。

### 約定

- 送出與更新（`git push`、`git pull`、`svn commit`、`svn update`）由使用者執行。
- 合併衝突交給使用者處理。
- `guardian bypass`、`guardian trust`、`guardian worktree` 由使用者執行。
- 改壞或誤刪檔案時，用 `guardian restore` 從快照取回，不要憑記憶重寫。
- 不要用 `git commit --no-verify`：finish 會逐筆檢查，繞過只是把阻擋延後。
<!-- guardian:end -->
