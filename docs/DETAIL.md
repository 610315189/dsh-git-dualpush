# Git 双推工具

把「查看仓库远端状态 → 生成双推方案 → 用户确认 → 推送到多个远端」这套流程，做成三个供 Agent 调用的 DSH 工具。插件本身无界面、不联网做业务请求、不接收令牌。

## 三个工具

1. `repo_push_status` — **只读**。读取本地 git 仓库的当前分支、HEAD、是否有未提交改动，以及各远端的名称与 URL。URL 中的账号、密码、令牌会自动打码。
2. `repo_push_plan` — **只读**。传 `repoPath` 和要推送的远端名列表（如 `["origin","gitee"]`），校验远端存在、有 push URL、当前不在 detached HEAD，然后返回方案与一个一次性 `confirmToken`。
3. `repo_push_apply` — **唯一会推送的入口**。必须持有有效令牌（10 分钟、未用）且 `confirm:true`，否则只返回提示、不推送。令牌绑定方案里的远端与分支，用完即焚。

## 凭据处理

插件**不接收、不存储、不显示**任何账号密码或令牌。推送完全依赖本机 git 已配置好的 credential helper 或 SSH key。执行时把 `GIT_TERMINAL_PROMPT=0`，避免弹出交互式密码提示导致卡住。

## 镜像回退

若某远端的主机是已知镜像（默认映射 `kkgithub.com` → `github.com`，见 `git.js` 的 `MIRROR_HOSTS`），且推送失败（典型为镜像不通），插件会：

1. 用 `git remote get-url` 读出该远端真实地址；
2. 把主机替换为直连主机（保留路径与内嵌凭据），直接 `git push <直连地址> 分支:分支` 重试一次；
3. 直连成功则该远端记为成功，并在结果里注明「镜像不通，已直连回退 → https://github.com/...（成功）」；直连也失败才记为失败。

非镜像主机（如普通 Gitee 远端）失败时不做回退，直接如实汇报。

## 安全边界

- 三个工具里两个只读，只有 `repo_push_apply` 会写远端，且需双重确认。
- 所有远端 URL 在返回给模型前都会打码：scheme 后的 `user:pass@` / `token@`、以及 `ghp_/gho_/ghu_/ghs_/ghr_` 开头的令牌都会被替换成 `***`。
- 只做 `git push`，不建仓、不克隆、不删除任何本地或远端文件。
- 有未提交改动时不阻止推送，但会在方案里明确提示（push 不会带上这些改动）。

## 典型用法

用户说「把这个仓库同时推到 Gitee 和 GitHub」时：

1. `repo_push_status` 传 `{"repoPath":"C:/path/to/repo"}` 查看远端名。
2. `repo_push_plan` 传 `{"repoPath":"...","remoteNames":["origin","gitee"]}`。
3. 把方案展示给用户，取得明确同意。
4. `repo_push_apply` 传 `{"confirmToken":"...","confirm":true}`。

## 环境与限制

- 需要本机安装 git，并已为相应远端配好推送凭据。
- 需要 DSH 的 subprocess 服务（默认可用）。
- 推送是 `分支:同名分支` 的 refspec；若远端分支名不同，请先在仓库里自行配置好对应关系。
- 不在本插件范围内：从 Gitee 批量搬运/克隆到 GitHub、在 GitHub 建仓。这类迁移请用普通工具处理。
