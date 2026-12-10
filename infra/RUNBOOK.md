# RUNBOOK：部署机上启停后端 / 前端（开发期，node 进程）

项目目录：`/srv/workbench/redesign-ai`。连接方式（SSH / 跳板 / 凭据）由部署方配置，不在此文件中记录密码或口令。
`backend/.env` 只在部署机上（0600，含 DB 密码，由 `infra/pg.env` 生成，不同步回本机）。关键项：`PORT=3001`、
`DB_HOST=127.0.0.1`、`DB_PORT=15433`、`DB_SCHEMA=app`、`RUNNER_BUNDLE_REF`、`CAP_REGISTRIES`、`CAP_BACKEND_BASE_URL`、
`CAP_CILIUM_HOST_IPS`（缺 `RUNNER_BUNDLE_REF` 或克隆地址时后端拒绝启动，见 `backend/.env.example` 的 CAP 段）。端口为部署态可配置项。

## 启停：`infra/run-local.sh`
```
cd /srv/workbench/redesign-ai
(cd backend && npm run build)               # 改了后端代码时先构建（dist/main.js）
infra/run-local.sh start                      # 后端 node dist/main.js :3001 + 前端 vite :5173
infra/run-local.sh start backend              # 只起一个：backend | frontend
infra/run-local.sh status                     # backend up pid N / frontend down
infra/run-local.sh restart backend            # stop + start
infra/run-local.sh stop                       # 全停
```
- pid 文件：`infra/run/<name>.pid`（`backend.pid`、`frontend.pid`）；日志：`logs/<name>.log`（追加写）。
- 进程用 `setsid nohup` 启动，脱离 ssh 会话；`stop` 只杀 pid 文件里的进程。前端若残留 vite 子进程：
  `pkill -f "vite --host --port 5173"`。
- 健康检查：`curl localhost:3001/api/health`、`curl localhost:5173/api/health`（经 vite 代理到 3001）。

## 冒烟
登录：`POST /api/auth/login {"username":"admin","password":"demo"}` 取 `token`，请求头 `Authorization: Bearer <token>`。
抽查：`/api/kb/search?q=x`、`/api/handoff/cycles`、`/api/handoff/digest`、`/api/terminal/profiles`、`/api/relay/tickets`（未配 ERPNext 时 400 属正常）。

## 备份
`infra/workbench-pg-dump.sh`（部署机上装为 `/usr/local/bin/workbench-pg-dump.sh`，timer 02:30）写到
`${STO_BACKUP_DIR:-/var/lib/postgresql/backups}`；`infra/workbench-restore-drill.sh` 读同一目录。
