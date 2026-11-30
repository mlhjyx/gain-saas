# 两仓真栈手工诊断

从 SaaS 的 main 启动「真栈手工诊断」。输入 SaaS 候选完整 SHA、Backend 完整 SHA 和该提交已发布到 `ghcr.io/mlhjyx/global-backend` 的 OCI 摘要。SaaS OpenAPI 锁、Backend OpenAPI 内容和镜像 revision 必须彼此匹配。

工作流从自己的固定提交读取 launcher，另行检出两仓输入。launcher 在 GitHub 标准托管机执行下列阶段，由调用方给出固定 checkout 目录和完整 SHA。

| 阶段 | 需要 | 产出 |
| --- | --- | --- |
| `prepare` | `SAAS_SHA`、`ENGINE_SHA`、`ENGINE_DIGEST`、`SAAS_CHECKOUT`、`ENGINE_CHECKOUT` | Git 和合同回执、公开固定工具链及基础镜像 |
| `build` | 已完成准备 | 来自候选树的离线 SaaS 产物 |
| `migrate` | 已完成构建 | 专用 PG、受限角色、两仓迁移、Temporal schema、Backend 平台目录 |
| `run` | 两仓迁移及 seed 成功 | 隔离与正向对照、Engine 聚合状态、Temporal 队列轮询、SaaS 会话、Grant 验签和事件回执 |
| `finalize` | 作业的结束状态 | 容量、阶段、脱敏状态和清理回执 |

`receipt.json` 记录每阶段结果，`inputs.json` 绑定两仓提交和树，`engine-health.json` 记录诊断组件状态。Engine aggregate 通过后仍需通过队列与业务探针，场景准入记录为 `scenario-admission diagnostic_ready`。容量是 runner 整机采样。容器收发量含内部流量。

每个 run/attempt 使用专用容器、桥、卷、合成凭据和 bucket。引擎的命名空间与队列名由运行合同固定，依靠专用 Temporal 集群隔离。服务端固定响应、SMTP banner 和跨桥对照只在 runner 内。当前场景使用 `internal_db` 平台模式和获客旧预算兼容配置。它覆盖固定发布引擎的兼容诊断与站点 Grant 验签，R4、浏览器和客户旅程各需要自己的证据。

## SaaS 外联与身份回归

现有 `build · test · contract` 作业在构建后运行以下入口。该测试使用真实 Nest 容器、真实 `OutreachSenderWorker.runOnce()`、一次性 PG16 与受限应用角色。TLS 反代、合成外链、引擎 DNC 桩和 SMTP 接收器均监听回环地址。Worker 由测试显式推进，准发与并发审批使用可控屏障。

```sh
node --test scripts/ci/real-stack/probe.test.mjs
DOCKER_CONTEXT=default pnpm --filter @gain-saas/server exec node --test test/outreach-identity.test.cjs
```

本地先执行 `pnpm --filter @gain-saas/server db:generate` 和 `pnpm build`。测试依赖 Docker 和 OpenSSL。测试输出以固定的 A01–A04、A07、A14 子用例编号记录结果。身份测试在 TLS 同源上读取生产配置的 `Secure`、`HttpOnly` cookie，再访问同源保护接口。T0 通过真实 HTTP 核对另一个回环来源的打开记录及 SMTP 信封数量。浏览器界面仍需单独实测。
