# WhatTheBridge

[English](README.md)

**問你的 AI 助理「我錯過了甚麼？」，它會讀到自己上次看過之後的
WhatsApp 訊息。讀到哪裏由 Gateway 記住，AI 助理甚麼都不用記。**

**這不是 WhatsApp 的官方產品。使用它的帳戶可能被 WhatsApp 限制或封鎖：
連結號碼之前，請先讀[風險](#風險)。**

## 用起來是甚麼樣子

![一段示例對話（英文）：使用者問 AI 助理自己錯過了甚麼，之後再問一次，AI 助理只回答新的訊息。](docs/whats-new.svg)

以下是示例。人名和訊息都是虛構的，用詞由 AI 助理自己決定：Gateway
把訊息交給 AI 助理，答案由 AI 助理撰寫。

<details>
<summary>同一示例的中文文字版</summary>

> **你：** 我在 WhatsApp 錯過了甚麼？
>
> **AI 助理：** 這是我第一次看，所以包括最近 24 小時：2 個對話共 6 則訊息。
> 「行山群組」裏，Ming 提議星期六改為早上 9 時（原定 10 時），Jo
> 同意。Karen 問你星期五可否帶投影機。
>
> *過了一會。*
>
> **你：** 有新訊息嗎？
>
> **AI 助理：** 上次看過之後有 2 則。Karen 找到投影機了，你不用帶。Ming
> 說在車站 B 出口集合。
>
> *再過一會。*
>
> **你：** 有新訊息嗎？
>
> **AI 助理：** 沒有新訊息。

</details>

`whats_new` 不會在 WhatsApp 把任何訊息標記為已讀。在 `full` 權限下，
AI 助理另有一個可以這樣做的工具（`mark_read`）。你自己傳送的訊息預設不包括在內，
除非 AI 助理要求。

## 你得到甚麼

- **在你自己的機器上。** 訊息存檔留在你的磁碟上，本項目沒有任何伺服器
  看得到它。不過，AI 助理讀到的內容會傳到營運該 AI 助理的公司；讓你的
  機器有公開網址的隧道或代理伺服器，也會傳送這些內容。
- **閱讀位置由 Gateway 記住。** 即使是不記得上一次執行內容的排程任務，也
  可以照樣詢問。（各產品的排程任務能否使用自訂連接器，未試過。）
- **每個 AI 助理一條連結。** 每條連結有自己的權限（預設只讀）和自己的閱讀
  位置，可以單獨撤銷。

## 快速開始

你需要 macOS 或 Linux、附 Compose 的 Docker、`git`，以及一部裝有
WhatsApp 的手機。

```sh
git clone https://github.com/lemon03390/WhatTheBridge.git
cd WhatTheBridge/quickstart
./setup.sh init http://localhost:18080   # 顯示你的第一條連結，只顯示一次
docker compose up -d --build             # 第一次需要幾分鐘
./setup.sh pair                          # 顯示 QR 碼
```

在手機 WhatsApp 掃描 QR 碼：「設定」→「已連結的裝置」→「連結裝置」。
按 Ctrl-C 離開畫面。

權限是 `core`：**只讀，不會傳送或更改任何內容**。

雲端的 AI 助理連不到 `localhost`。連接之前，先讓你的機器有一個公開的
`https` 網址（見[指南第 8 節](quickstart/README.md#8-an-address-for-assistants-in-the-cloud)，
指南為英文），然後告訴設定程式：

```sh
./setup.sh address https://<your public name>
docker compose up -d
```

接着為每個 AI 助理各建一條連結，只貼到那一個 AI 助理，以「自訂連接器、無需
登入」的方式加入：

```sh
./setup.sh link add claude
```

各產品的[步驟和限制](quickstart/README.md#6-connect-an-assistant)見指南。
如果由 AI agent 代你安裝，請它先讀 [AGENTS.md](AGENTS.md)。

<details>
<summary>設定時畫面顯示甚麼</summary>

以下是 0.8.0 版 `./setup.sh` 的輸出，以代替 Docker 的假程式執行取得。
key 已替換，Docker 的輸出和 QR 碼已刪去。

```text
$ ./setup.sh init http://localhost:18080
Set up in <directory>/quickstart
Next: docker compose up -d --build   (in this directory)
Then: ./setup.sh pair                (to link WhatsApp)

Your connector link. It is your key: whoever has it has your
WhatsApp. Paste it only into an assistant you use.

    http://localhost:18080/c/<your-key>/mcp

The page with the steps for Claude, ChatGPT and Muse:

    http://localhost:18080/c/<your-key>/setup

The key is shown only now. If you lose it: ./setup.sh new-key

The level core: read only, nothing is sent or changed.
[...]
A link of its own for each assistant: ./setup.sh link add <name>

$ docker compose up -d --build
[...]

$ ./setup.sh pair
Starting the bridge anew for a QR code …
[...]
On the phone, in WhatsApp: Settings > Linked devices >
Link a device. Scan the code below. Stop this view with
Ctrl-C; the bridge goes on running. No code after a minute?
Run this again.
[...]

$ ./setup.sh link add claude
The link 'claude' is made. Level core: read only, nothing is sent or changed.
It is for one assistant: it has a place of its own in whats_new.
[...]
    http://localhost:18080/c/<your-key>/mcp
[...]
```

</details>

## 日常使用

在 `quickstart/` 目錄執行。

| 指令 | 作用 |
|---|---|
| `./setup.sh link list` | 列出所有連結、權限和 key 的建立日期 |
| `./setup.sh link revoke <name>` | 撤銷一條連結，其他照常 |
| `./setup.sh readers` | 各個 AI 助理讀到哪裏 |
| `./setup.sh level core` | 設定任何連結最多可做甚麼（`core`、`extended`、`full`） |
| `git pull`，然後 `docker compose up -d --build` | 更新。[請先備份](quickstart/README.md#update) |

## 權限與工具

連結的權限決定該 AI 助理看得到哪些工具。帳戶權限（`./setup.sh level`）是
所有連結的上限。如果只讓某一個 AI 助理傳送訊息，把帳戶和那一條連結都設為
`full`：

```sh
./setup.sh level full
./setup.sh link level claude full
```

第一條連結（`init` 建立的）跟隨帳戶權限，所以它也會可以傳送。
`./setup.sh link revoke default` 可以關閉它。

`core`、`extended`、`full` 三種權限涵蓋 bridge 的 36 個工具。每個工具的作用見 bridge 的文件。

| 權限 | 工具 |
|---|---|
| `core`：只讀，不會傳送或更改任何內容 | `connection_status`, `recent_messages`, `list_chats`, `list_messages`, `search_messages`, `search_contacts`, `message_context` |
| `extended`：只讀，另可看媒體、聯絡人和群組 | `get_media`, `contact_info`, `group_info`, `list_calls`, `message_receipts`, `poll_results`, `get_profile_picture`, `list_status_updates` |
| `full`：另可傳送和更改 | `check_number`, `fetch_older_messages`, `create_group`, `delete_message`, `edit_message`, `forward_message`, `group_invite_link`, `leave_group`, `mark_read`, `post_status`, `react`, `reject_call`, `send_contact`, `send_location`, `send_media`, `send_message`, `send_poll`, `set_chat_state`, `set_disappearing_timer`, `set_group_info`, `update_group_members` |
| 任何權限（由 Gateway 提供） | `whats_new`, `connect_whatsapp` |

表中較下的權限包含較上權限的工具。帳戶的所有連結共用每分鐘 120 個
請求的上限。它不是傳送訊息的限制，也不能避免被封鎖。`whats_new` 和
各項設定的詳情見 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)（英文）。

## 與單獨使用 bridge 的分別

```
AI 助理 ──https──▶ Gateway（本 repository） ──▶ bridge ──▶ WhatsApp
```

**bridge** 是另一位作者的開源項目
[StephanMeijer/whatsapp-mcp](https://github.com/StephanMeijer/whatsapp-mcp)
（MPL-2.0）。它以「已連結的裝置」方式連結你的帳戶、儲存訊息存檔，並
提供各種工具。本 repository 不包含它：快速開始會在你的機器上從一個固定
的 commit 建構它。

按它自己的文件，bridge 單獨使用已可透過 HTTP 提供遠端 MCP、要求
bearer token，並有只讀開關。如果你的 AI 助理可以加入 request header，
bridge 加上你自己的 `https` 可能已經足夠（本項目未試過）。Gateway 增加：

- key 寫在網址裏的連結，給只接受網址的產品使用；
- 每個 AI 助理各有連結和權限；
- 代為記住閱讀位置（`whats_new`）；
- 一個顯示 QR 碼的網頁，網址可由 AI 助理交給你（bridge 本身把 QR 碼印
  在日誌裏，亦提供需要 token 才能取得的圖片）；
- `extended` 權限；
- 一個設定指令碼和一個 Compose 檔。

## 試過和未試過的

**維護者於 2026-12-24 以 0.8.0 的程式執行**，使用本 repository 的檔案，
在 macOS（Apple silicon、Docker Desktop）上：

- 用模擬 bridge 在真實容器上試過：設定、已連結狀態、讀取、權限、更換
  網址、更換 key、具名連結及撤銷、`readers` 和 `readers forget`、重啟
  （`integration/quickstart/run.sh`）；
- 用真正的 bridge 試過：快速開始到顯示 QR 碼為止。**QR 碼有顯示，但
  沒有掃描。** 也試過具名連結，以及用 key 經 Gateway 發出請求。
  `readers forget` 在這裏沒有可刪的閱讀位置：它只在模擬 bridge 上成功過；
- 把一個首個公開版本（0.7.1）、尚未連結 WhatsApp 的安裝更新到
  0.8.0：key 和權限保留；
- 在 Node 22 的 Linux 容器執行整套測試；
- 兩個映像以 `linux/amd64` 建構並啟動（模擬執行）。

**使用者回報，維護者沒有重做：** 2026-12-21，一位使用者 clone 首個公開
版本（不是 0.8.0），連結了真實手機，並配合 ChatGPT（Plus 方案）使用，
也在台灣和香港配合 Muse 使用。

**未試過：**

- 用 0.8.0 以手機掃描；
- 用 0.8.0 配合真正的 AI 助理（沒有人用 Claude 執行過這個版本）；
- 用 Tailscale Funnel 或 Cloudflare Tunnel 取得公開網址；
- Linux 主機；
- 真正的 Intel 或 AMD 硬件；
- 更新一個**已連結** WhatsApp 的安裝；
- GitHub 上的 CI 流程。

如果你試了其中一項，歡迎開 issue 說明你看到甚麼。請刪去所有連結、key、
電話號碼和訊息。

## 風險

- **你的帳戶。** 本軟件透過非官方客戶端運作，與 WhatsApp 或 Meta 沒有
  任何關係，也未獲其認可。WhatsApp 的條款不容許非官方客戶端，**使用它
  的帳戶可能被限制或封鎖**，沒有人能消除這個風險。不要連結你失去不起的
  號碼，更不要連結客戶用來聯絡你的號碼。不要群發、不要做宣傳推廣、
  不要主動傳訊給沒有先聯絡你的人。
- **你的訊息。** AI 助理讀到的內容會傳到營運它的公司，按你與該公司的
  協議處理。
- **他人的訊息。** 你的聯絡人沒有同意讓 AI 助理讀他們寫給你的內容。
  這方面的責任由你按所在地法律承擔。
- **以你的名義傳送。** 在 `full` 權限下，AI 助理可以傳送、修改和刪除
  訊息及管理群組。對話裏的訊息可能試圖向 AI 助理發號施令。請要求它傳送
  前先給你看。
- **連結就是 key。** 任何人拿到一條連結，就能在該連結的權限內使用
  你的 WhatsApp。key 是網址的一部分，所以可能留在瀏覽器紀錄，以及代理
  伺服器或隧道的日誌裏。
- **你的磁碟。** 訊息存檔沒有加密。請開啟機器的磁碟加密。
- **bridge。** 本項目沒有人審核過它的程式。

本軟件不提供任何保證（見授權條款）。帳戶被限制或封鎖，以及由此引致的
任何後果，本項目任何人均不承擔責任。

## 更新與下一步

這是業餘時間進行的個人項目。目標是讓它持續可用：WhatsApp 一有改動，
非官方 bridge 就可能停止運作，修復需要時間。各版本的改動見
[CHANGELOG.md](CHANGELOG.md)（英文）。

打算按以下次序處理，沒有日期：

1. 限制 AI 助理可以讀哪些對話；
2. 處理對 bridge 的依賴（它由一個人維護）：至少會為固定 commit 的原始碼
   做一份鏡像；
3. 把語音訊息轉成文字。

不承諾支援一台主機上有多個 WhatsApp 帳戶。工作用途版本，只有在找到
符合 WhatsApp 商業使用規則的方法時才會推出。

## 贊助

本項目免費，所有功能會保持免費。贊助用於支付 WhatsApp 改動後讓它繼續
運作所需的時間：[GitHub Sponsors](https://github.com/sponsors/lemon03390)，每月 2 美元、每月
8 美元，或一次性贊助。也可按本 repository 的 Sponsor 按鈕。

## 給開發者

```sh
npm ci
npm run typecheck
npm test
sh integration/quickstart/run.sh   # 真實容器，模擬 bridge
```

需要 Node 22。最後一行需要附 Compose 2.24 或以上的 Docker、`curl` 和
`python3`。映像建構（`Dockerfile`）只做類型檢查，不執行測試。參見
[CONTRIBUTING.md](CONTRIBUTING.md)；安全問題見 [SECURITY.md](SECURITY.md)。

本 repository 也包含多帳戶安裝用的程式（OAuth 登入、`friend-a` 之類的
instance 名稱、提及 "the first deployment" 的註解、`gateway.example` 下的
佔位網址）。單一安裝會關閉登入功能，只使用一個 instance。

## 製作者

一個人的私人項目，與作者的任何僱主或業務無關，他們不支持、亦不為它
負責。

## 授權

Apache License 2.0：見 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。

bridge 有自己的授權（MPL-2.0）和自己的 repository。WhatsApp、Claude、
ChatGPT 和 Muse 是各自擁有人的名稱和商標，這裏提及它們，只是說明本
軟件打算配合哪些產品使用；實際試過甚麼，見[試過和未試過的](#試過和未試過的)。
