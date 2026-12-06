# @local/dsh-git-dualpush

Host-only DSH plugin with three Agent tools for safe git dual-push:

- `repo_push_status` — read-only remote status (URLs masked)
- `repo_push_plan` — build a push plan with a single-use confirm token
- `repo_push_apply` — push only with a valid token and `confirm:true`; mirror remotes (e.g. `kkgithub.com`) that fail automatically retry once against the direct host (`github.com`)

Credentials come from the user's own git credential helper / SSH config; the plugin never sees tokens. Install into the DSH profile via Plugin Manager (add local plugin directory) or `plugin_manager install_bundle`.
