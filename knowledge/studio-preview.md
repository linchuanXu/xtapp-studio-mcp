# Studio 预览桥

## 作用

用户在本地写 XTApp，打开一个官网预览页看效果，改本地代码后页面更新。Studio 是项目和 Lua Worker 的运行 authority。插件通过官网 `/preview/*` 排队命令。模拟器画面在官网预览页，不在 Codex 右侧 widget。

`run_xtapp_preview` 必须带当前 worktree 的绝对路径 `projectDir`。它会读取本机 Lua、Manifest、data、lang，以及 `assets|raw` 下 `.xic` 与 `.png/.jpg/.jpeg/.webp`。单次 HTTP 会限制素材条数，插件会自动分批 `POST` 再 `PATCH` 合并，工程可以有更多素材。不要为了预览桥去删图、改字模或拆工程。官网会为这个 worktree **新建或复用独立项目**，不会覆盖用户正在写的其他工程（例如斗地主）。不要说插件不读文件系统。不要省略 `projectDir` 去跑官网里已经打开的项目。

所有 `/preview/*` JSON 都是信封：`{ok,data}` 或 `{ok,false,error:{code,message,details}}`。`ok` 只表示这次 HTTP 调用是否按契约完成。预览页没开时仍是 `ok: true`，`data.status: "not_connected"`。

## 启动

1. 调用 `run_xtapp_preview`，拿到带插件 session 的 `previewUrl`。不要只打开 `region.json` 里 `studioOrigin` 的裸 `/studio/preview?preview=1`。
2. 打开这条 URL，并保持打开。打开方式取决于宿主：
   - **有浏览器 MCP 的宿主（Cursor）：** 用内置浏览器 MCP（`browser_tabs` / `browser_navigate`）打开 `previewUrl`，不要请用户另开 Chrome。出现登录页就停下，请用户在这个内置页里登录，Agent 不填账号密码。登录后再回到同一条 `previewUrl`。
   - **其他 MCP 宿主（含 Codex）：** 把 `previewUrl` 原样交给用户打开。出现登录页就先登录，再回到同一条地址。Codex 插件可能另有状态 Widget，那不是模拟器。
3. 再调 `get_xtapp_preview_status`。仍是 `need_login_or_open_page` 时，停下来，用同一条 URL 再打开一次。
4. 不要用浏览器去点模拟器 DOM。按键走 `send_xtapp_preview_input`，点选走 `send_xtapp_preview_touch`。设备截图走 `capture_xtapp_preview`。浏览器截图只能确认预览页已打开，不能代替模拟器截图。
5. 每个 `projectDir` 有自己独立的 session 和 `previewUrl`（存在 `~/.xtapp/preview-sessions/`），多个会话同时做不同游戏互不干扰；每个项目各开一个预览标签页。MCP 重启后同一目录仍复用原 session，同一 URL 仍然有效。按键、触摸、截图这类不带 `projectDir` 的工具，作用于最近一次 `run/sync/restart/watch/pull` 的那个项目。同一个目录被多个会话同时用，仍会共用一个预览。文件监听不会跨进程存活，每次预览都要再走一遍就绪检查。

`not_connected` / `need_login_or_open_page` 表示预览页没开、没登录，或打开的 URL 不是插件返回的那条。不要报成功。

人读状态：`need_login_or_open_page`、`running`、`timeout`、`page_open`。

## 素材

- 快照里每个素材都带 `key/path/mime/bytes/sha256/base64`。解析不出 key 的条目会出现在 `dropped`，不会被静默丢掉。
- 超过单次请求条数时，插件继续补发剩余素材；`assetKeys` 是工程完整清单。不要把 80 当成设备或工程上限。
- `.xic` 原样入库。`.png/.jpg/.webp` 由 Studio 转成 XIC，透明跟着源图的透明通道；白底图的白色会照样画出来。Proxy 不转码。
- 工具返回文本里如果出现 `未接受：…`，必须告诉用户哪些文件没进去，不要假装同步成功。

## 能力

- `run_xtapp_preview`：检查连接 → 同步当前 worktree → 启动或刷新。页没开时只返回 URL。若状态是 `stopped` 或 `error`，改走 `restart`。同一 worktree 复用已有文件监听，不会把刚同步完的 revision 立刻再推一遍。
- `restart_xtapp_preview`：先同步当前 worktree，再强制重新拉起 Lua Worker。必须带 `projectDir`。
- `sync_xtapp_preview_source`：只同步源码和素材，不启动。注意返回里的 `dropped`。
- `input`：模拟 `up/down/left/right/ok/back`。
- `send_xtapp_preview_touch`：默认点击方式，用逻辑坐标点画面。不要为了点选去改 Lua 增加测试槽。
- `tap_xtapp_preview_target`：若当前帧公布了带矩形的目标，插件会取其圆心再走坐标点击；没有目标时会明确说明，改用坐标或截图。
- 嵌套的 `domain/`、`persistence/`、`scripts/` Lua，以及 `data/`、`lang/` 下的 tsv/txt/json 会同步。看起来像源码但路径不合法的文件会出现在 `warnings`，不会被静默丢掉。
- 同一工程的源码推送串行执行；内容没变会跳过 HTTP。有上次成功 revision 时只 PATCH 变化，冲突则回退全量 POST。
- `stop`：停止当前 Worker。
- `capture_xtapp_preview`：截当前模拟器 PNG；优先用命令结果里的 `screenshot.dataUrl`。
- `/preview/context`：回传受限 Manifest、Lua 片段和最近日志。

## 存储卡应用文件夹

预览存储卡上本应用的文件夹 `/AppFiles/app_id/`（第 29 节 `ctx.files`，需要 2.x 机型、`manifest.api` 至少 2.9、写了 `app_id`）可以由插件增删改查，用来读应用写出的数据、预置测试数据，闭环验证：

- `list_xtapp_preview_app_files`：列出文件名、字节数和预览上限；名字不合规则、应用看不到的会标出来。
- `read_xtapp_preview_app_file`：UTF-8 文字直接回文字，小的二进制回 base64；大文件带 `savePath` 原样存到本地再看。
- `write_xtapp_preview_app_file`：`content`（文字）、`contentBase64`、`sourcePath`（本地文件）三选一，`append: true` 接在原文件后面。写完马上应用到正在跑的应用。
- `delete_xtapp_preview_app_file`：删除一个文件。

文件名不分大小写，大文件由插件自动分段。都要带 `projectDir`，只作用于这个 worktree 的预览。Studio 内置智能体有同样的四个工具。

右侧 widget 只报连接、应用名和 previewUrl，不是模拟器。Cursor 内置浏览器里打开的是同一张官网预览页。

## 上架流程（写代码 → 预览 → 商店物料 → 推设备自测 → 送审 → 查版本）

以下工具都在这个 `projectDir` 的官方预览页里执行，用作者自己的登录态；插件不带账号凭据。预览页没登录时请用户在那一页登录，不代填。

1. 写代码，`run_xtapp_preview` 预览，X4 Pro 和 X4 Classic 都要能跑。
2. `xtapp_store_listing`：`get` 看草稿、分类、`missingForSubmit`；`set` 只改传了的字段：`title`（≤30）、`subtitle` 一句话卖点（≤80）、`description`、`gameplay` 玩法与操作、`category`（七选一：makeityours、cozycorner、explore、simulation、stories、learning、everydayessentials）、`devices`、`releaseNotes` 更新日志、`releaseMode`（auto 审核通过自动上架，manual 通过后自己放出）。联网由服务端按 manifest 的 `permissions` 判断，不用填。
3. `xtapp_store_media`：`generate kind=cover` 用当前预览画面装进机身、配标题卖点，出 1200×675 封面（也是 16:9 宣传图）；`kind=icon` 服务端画 512×512 商店图标；`kind=device_icons` 生成设备图标 88×88 / 200×150 写进 Studio 工程（再 `pull_xtapp_studio_source` 拉回本地）；`screenshot slot=1..8` 把当前画面放大到 1440×2400 上传，最多 8 张：先放 X4 Pro 画面，X4 Classic 紧接在后面，张数随意（比如 3 张 Pro + 2 张 Classic），按顺序填、不能跳号，每张自动记下机型；先用 `run_xtapp_preview` 切机型、点到要截的画面；`upload` 传本地图片（≤4 MiB）。
4. `push_xtapp_to_device`：`list_devices` 看账号下绑定的设备，`push` 打包经云端推过去，设备联网后装进「应用」的 Pushed Apps。只推包，不替用户操作设备。
5. `submit_xtapp_for_review`（`confirm: true`，先征得用户同意）：先存云工作区（版本号以 manifest.version 为准），再提交审核。首次上架和新版本都只能送审，没有绕过审核的路径。缺标题、卖点、机型时会列出来；图标和封面没传时服务器自动生成。
6. `xtapp_store_manage`：`status` / `versions` 看审核状态、线上版本、安装码和每个版本；`withdraw` 撤回待审版本，`release` 放出已审核通过的手动上架版本，`unlist` 下架，`rollback` 换回审核通过过的旧版本。除查看外都要 `confirm: true`。

另外：`xtapp_project_snapshots` 列出、新建、还原 Studio 工程快照（还原要 `confirm: true`，之后 `pull_xtapp_studio_source overwrite=true`）；`capture_xtapp_widget_preview` 把桌面组件按真机桌面画成 PNG。

## Publishing flow (code → preview → store assets → device self-test → review → versions)

The tools above run inside this `projectDir`'s official preview page with the author's own login; the plugin holds no credentials. Order: `run_xtapp_preview` → `xtapp_store_listing` (text, category, devices) → `xtapp_store_media` (1200x675 cover from the preview frame, 512x512 icon, device icons 88x88 / 200x150, up to 8 screenshots 1440x2400: X4 Pro first, then X4 Classic right after, any split, no gaps) → `push_xtapp_to_device` (cloud push to the user's bound device; never operate the device) → `submit_xtapp_for_review` with `confirm: true` after the user agrees (always goes through review) → `xtapp_store_manage` for status, versions, withdraw, release (approved manual releases only), unlist and rollback.

## 诊断

按键不生效时，先查 `topic=input`，再调用 `inspect_xtapp_preview_context`。不要把 `queued` / `queued_timeout` / `not_connected` / `need_login_or_open_page` / `error` 报成运行成功。装完插件或重载 MCP 后需要新开一轮对话才会加载工具。
