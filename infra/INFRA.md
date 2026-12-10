# 部署基础设施说明（示例配置）

项目目录（部署机）：`/srv/workbench/redesign-ai`。以下均不含秘密；凭据由部署方配置，不回传。

| 项 | 状态 / 地址 |
|---|---|
| Postgres（I-3） | 容器 `workbench-pg`，127.0.0.1:15433，库/用户 `workbench`，凭据由部署方配置 |
| Harbor（I-4） | k3s 命名空间 `harbor`（集群内 `http://harbor-core.harbor.svc`，即 svc harbor-core）。镜像项目 `workbench`；对外入口 `https://registry.example.com:8443` 走 Traefik（hostNetwork），节点标签 `paused=true` 让 Traefik DaemonSet 起来（见下文注意） |
| GitLab（I-5） | docker 容器 `gitlab`，`http://gitlab.example.com`（80/443，ssh 2222）。组 `workbench-demo`；仓库 `workbench-demo/sample-repo`（含 README）；bot 账号 `workbench-bot`（组内 Maintainer，非 admin）；PAT 由部署方配置 |
| Webhook（I-5） | 仓库 `workbench-demo/sample-repo` 的 hook → `http://gitlab.example.com:3001/hooks/gitlab`（SWP.md：`POST /hooks/{source}`，校验 `X-Gitlab-Token`）。事件：push、merge request、note、pipeline。关 SSL 校验 |
| 秘密文件 | 由部署方配置（0600，不回传） |
| Artifact 目录（I-6） | `/srv/workbench/artifacts`：固定 8G 的 ext4 镜像，loop 挂载（写进 `/etc/fstab`）。容量即硬配额，满了写入失败 |
| 备份（I-6） | `/var/lib/postgresql/backups/workbench-<时间>.dump`（`pg_dump -Fc`，只备份 `workbench-pg`）。systemd timer `workbench-pg-dump.timer` 每晚 02:30，保留 7 天；脚本 `/usr/local/bin/workbench-pg-dump.sh` |
| 运行方式（I-7） | `infra/run-local.sh {start|stop|restart|status} [backend|frontend|all]`：后端 `node dist/main.js` :3001，前端 vite :5173；pid 在 `infra/run/`，日志在 `logs/`。改代码后先 `cd backend && npm run build` |
| k3s（I-2/I-7） | 命名空间 `workbench`。清单 `infra/k8s/workbench.yaml`（后端/前端各单副本、Recreate、PVC `wb-artifacts`），未 apply；apply 前需要 Secret `wb-backend-env`、`harbor-robot` 和推送镜像 |

## 注意
- 部署机上端口 3001、5173 可能已有别人启动的 node 进程。`infra/run-local.sh` 用 pid 文件，不认识它们；要用脚本先自己确认并停掉旧进程。
- Traefik 原来被节点标签 `paused` 挡住（0 个 Pod）。加上 `paused=true` 才启动；要撤销：`kubectl label node <node> paused-`。
- 未做：Argo CD（I-9）、TEI（I-10），按要求。Harbor 的 robot 账号、镜像推送未做（P3 再建）。
- 未验证：webhook 目标（后端 `/hooks/gitlab`）现在还没实现，GitLab 发过去会失败；实现 SWP 后再看投递记录。
