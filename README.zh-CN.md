# SafeBrowse

[English](README.md) | **简体中文**

**SafeBrowse** 是 [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvm.html) 的演示 MVP：由一套 Serverless 控制面为每个用户启动隔离的 **LinuxServer Chromium** 会话。它**不是**生产级远程浏览器隔离（RBI）方案，也不是安全产品，用途是演示如何用 Amplify、Cognito、API Gateway、DynamoDB、CloudFront 和 Lambda@Edge 编排短生命周期的 MicroVM 浏览器。

> **重要：** 本项目是示例代码，仅用于非生产环境。部署前请与你所在组织的安全和法务团队确认，满足组织的安全、监管与合规要求。威胁分析及缓解措施见 [THREAT_MODEL.md](THREAT_MODEL.md)。

## 什么是 RBI

**RBI（Remote Browser Isolation，远程浏览器隔离）**是一类安全技术：网页不在用户本机浏览器里执行，而是在远端隔离环境（容器或虚拟机）里加载和渲染。用户只收到画面流或经过处理的安全内容，再把键盘、鼠标操作回传过去。这样恶意脚本、漏洞利用、恶意下载都留在远端环境里，会话结束后环境直接销毁，不会碰到用户终端和内网。

### SafeBrowse 提供什么，哪些需要自行实现

Lambda MicroVM 只提供隔离边界。构成 RBI 产品的安全管控能力，AWS 不提供，本仓库也没有实现，需要的话要自行开发。

| 能力 | 状态 | 由谁提供 |
| --- | --- | --- |
| 每个会话 VM 级隔离 | 已提供 | Lambda MicroVM（每个会话一台 MicroVM） |
| 会话用完即毁 | 已提供 | 控制台 Terminate；Lambda MicroVM 强制 1 小时最长运行时间（`maximumDurationInSeconds`）。空闲处理依赖 MicroVM 空闲策略，不是安全超时：无入站请求 900 秒后 MicroVM 挂起，收到下一个请求时自动恢复；挂起满 300 秒后终止。控制面不跟踪用户输入 |
| 用户身份认证 | 已提供 | Cognito OAuth + API Gateway JWT 授权器 |
| 会话访问控制 | 已提供 | 短时效嵌入令牌；Lambda@Edge 在服务端注入 MicroVM 认证头 |
| 边缘限流 | 已提供 | 嵌入代理上的 AWS WAF 速率规则 |
| 控制面审计日志 | 已提供 | CloudWatch Logs 日志组 `/safebrowse/<env>/audit`：会话创建、连接（每次 embed token 兑换记一次）、终止（用户 Terminate，或用户下次达到会话上限时的过期清理）及失败事件，均带用户 ID。MicroVM 服务自身执行的挂起、终止不记录 |
| URL / 分类过滤、黑白名单 | **未实现** | 自行实现（例如正向代理或 Chromium 策略） |
| 下载管控、文件净化（CDR）、恶意文件扫描 | **未实现** | 自行实现 |
| 上传、剪贴板、打印管控（DLP） | **未实现** | 自行实现；LinuxServer Chromium 默认配置未做改动 |
| 水印、会话录制、浏览器内操作审计 | **未实现** | 自行实现 |
| 浏览器出站网络策略 | **未实现** | 自行实现 |
| 按用户 / 用户组的浏览策略 | **未实现** | 自行实现 |
| 浏览器加固与补丁更新 | **未实现** | 由使用者负责：固定的 Chromium 基础镜像更新后需重新构建 |

## 功能

1. 通过 **Cognito OAuth** 登录
2. 选择**启动区域**
3. 点击 **Launch Session**，控制面创建一台运行 Chromium 的 MicroVM
4. 点击 **View in App**，通过 CloudFront 嵌入代理在单页应用内打开 Chromium 界面
5. 使用完毕后点击 **Terminate**

## 截图

| 会话列表 | 活跃会话 | 内嵌 Chromium 查看器 |
| --- | --- | --- |
| ![会话列表](docs/screenshots/dashboard.png) | ![带 View in App 的活跃会话](docs/screenshots/active-session.png) | ![经 CloudFront 代理内嵌的 Chromium](docs/screenshots/embedded-viewer.png) |

## 架构

![SafeBrowse 架构图](docs/diagrams/architecture-zh.png)

- **控制面（`us-east-1`）：** Amplify 托管的单页应用、Cognito、带 JWT 授权器的 API Gateway HTTP API、控制面 Lambda 函数、DynamoDB 会话表，以及存放 HMAC 签名密钥的 SSM Parameter Store SecureString 参数。
- **嵌入代理：** CloudFront + Lambda@Edge，前置 AWS WAF Web ACL（基于速率的规则）。
- **会话运行时：** 每个会话一台 Lambda MicroVM，在用户选择的区域启动，在 3000 端口提供 LinuxServer Chromium。
- **可观测性：** dev 和 prod 均启用审计日志组、API Gateway 访问日志（`/safebrowse/<env>/api-access`）和 CloudFront 标准日志 v2（`/safebrowse/<env>/cloudfront-access`），另有 WAF / API / 解析函数告警。CloudFront 日志不记录 URI 路径、查询串、Referer 和 Cookie 字段，因为这些字段可能带有 embed token 或 viewer cookie。只有设置了 `-c alarmTopicArn=<arn>`，告警才会发送到 SNS。

需要嵌入代理，是因为浏览器无法对任意源附加 `X-aws-proxy-auth` 请求头。Lambda@Edge 在服务端解析短时效嵌入令牌，并注入 MicroVM 所需的请求头。

## 目录结构

```text
safebrowse/
├── packages/
│   ├── web-ui/          # React 单页应用（Amplify 托管）
│   ├── control-plane/   # 会话生命周期与嵌入令牌逻辑
│   ├── infra/           # AWS CDK 栈（Cognito、API、DynamoDB、嵌入代理）
│   └── shared/          # 类型、区域、协议常量
├── microvm-image/       # LinuxServer Chromium Dockerfile 与启动配置
├── docs/                # 架构说明、架构图、截图
├── scripts/             # 本地 Chromium 健康检查
├── docker-compose.yml   # 本地 LinuxServer Chromium，用于镜像验证
└── amplify.yml          # Amplify 构建配置（appRoot: packages/web-ui）
```

## 本地开发

### 前置条件

- Node.js 20+
- Docker（用于本地验证 Chromium 镜像）

### 安装与构建

```bash
npm install
npm run build
npm test
```

### Web UI（Vite）

```bash
# 复制并填写 packages/web-ui/.env.example，指向已部署的 dev 后端
npm run dev --workspace=@safebrowse/web-ui
```

打开 `http://localhost:5173`。只有部署 dev 栈时传入 `-c allowLocalhostOrigin=true`，Cognito 应用客户端和 API CORS 才会信任 `http://localhost:5173`；该开关默认关闭，prod 中不生效。

### 本地 Chromium 冒烟测试

验证与 MicroVM 相同的镜像：

```bash
npm run chromium:start
npm run chromium:health
```

见 [docs/local-linuxserver-chromium.md](docs/local-linuxserver-chromium.md)。

## 部署

### 控制面（CDK）

在 `packages/infra` 目录下，使用目标账号的凭证执行：

```bash
aws sts get-caller-identity --query Account --output text  # 确认目标账号

# 必填 context：MicroVM 镜像 ARN（或 digest）和 Amplify 应用主机名。
npm run synth -- -c env=dev -c microvmImageRef=arn:aws:lambda:us-east-1:<account>:microvm-image:<name> -c amplifyAppDomain=main.<app-id>.amplifyapp.com
npm run deploy -- -c env=dev -c microvmImageRef=<same> -c amplifyAppDomain=<same>
```

`amplifyAppDomain` 为必填项：Cognito 回调 URL、API CORS 允许源和嵌入代理的 `frame-ancestors` 都由它生成，缺失或不是纯主机名时 synth 直接失败。请先创建 Amplify 应用（无需构建），取得其 `main.<app-id>.amplifyapp.com` 域名。

可选 context 参数：`-c account=<id>`（不传则取 CLI 凭证所属账号）、`-c allowSelfSignUp=true`（Cognito 自助注册默认关闭）、`-c cognitoDomainPrefix=<prefix>`（Cognito 域名前缀全局唯一，默认在 `safebrowse-<env>` 后追加按账号和区域计算的哈希）。

栈名称：`safebrowse-dev`。记录栈输出（`SessionApiUrl`、`EmbedProxyUrl`、Cognito ID），用于配置 Web UI 环境变量。

### Web UI（Amplify）

将仓库连接到 Amplify，使用 `amplify.yml`（`appRoot: packages/web-ui`）。根据栈输出设置构建期变量，参考 `packages/web-ui/.env.example`：

- `VITE_COGNITO_USER_POOL_ID`
- `VITE_COGNITO_CLIENT_ID`
- `VITE_COGNITO_DOMAIN`
- `VITE_API_ENDPOINT`
- `VITE_EMBED_ENDPOINT`

安全响应头（HSTS、`nosniff`、`X-Frame-Options`、带 `frame-ancestors 'none'` 的 CSP）由 Amplify 根据仓库根目录的 `customHttp.yml` 下发。构建时 `vite.config.ts` 还会注入一条 `<meta>` CSP，把 `connect-src`/`frame-src` 固定为 `VITE_API_ENDPOINT`、`VITE_COGNITO_DOMAIN` 和 `VITE_EMBED_ENDPOINT` 的精确源；值格式错误或不是 https 时构建失败。`amplify.yml` 设置了 `SAFEBROWSE_REQUIRE_CSP_META=1`，缺少这三个 `VITE_*` 变量时 Amplify 构建会失败，而不是只带通配符响应头策略上线。如果 API、Cognito 或嵌入代理使用自定义域名，需要把它加到 `packages/web-ui/src/security/csp.ts` 的 `HEADER_CSP` 和 `customHttp.yml`。

### MicroVM 镜像

构建并发布 LinuxServer Chromium 制品，然后在 `microvm-image/run-microvm.launch.json` 中固定 digest：

```bash
UPLOAD=1 ./microvm-image/build-artifact.sh
./microvm-image/deploy-microvm-image.sh
```

`deploy-microvm-image.sh` 用于更新已有镜像。脚本读取 `IMAGE_ARN`、`BUILD_ROLE_ARN`、`S3_URI`（必填）和 `AWS_REGION`（默认 `us-east-1`，须与 `IMAGE_ARN` 中的区域一致）；`BASE_IMAGE_ARN` 和 `EGRESS_CONNECTOR_ARN` 默认取该区域的 AWS 托管基础镜像和 `INTERNET_EGRESS` 连接器。首次部署时，先用相同的基础镜像、构建角色、代码制品、出站网络连接器、资源和环境变量调用一次 `CreateMicrovmImage`，再把得到的镜像 ARN 作为 `-c microvmImageRef=<arn>` 传入。

详见 [microvm-image/README.md](microvm-image/README.md)。

## 测试

```bash
npm test                    # shared、control-plane、Lambda 适配器、MicroVM 镜像检查
npm run test:all            # 以上全部，加 CDK 模板断言和 Web UI 测试
npm run typecheck           # TypeScript 项目引用检查（shared、control-plane）
npm run nag --workspace=@safebrowse/infra -- dev   # cdk-nag AwsSolutions 检查（prod 同理）
npm audit
```

手动验证主流程：

1. 在托管或本地的单页应用中登录
2. 在 `us-east-1` 启动一个会话
3. 等待状态变为 **ACTIVE**，点击 **View in App**
4. 确认 Chromium 在 iframe 中加载
5. 终止会话

调试 MicroVM 时，先验证 MicroVM 直接启动和日志正常，再测试控制面 API。

## 清理

1. **会话：** 在控制台点击 **Terminate**，或调用 `DELETE /sessions/:id`。MicroVM 达到 1 小时最长运行时间时也会由服务终止。
2. **本地 Chromium：** `npm run chromium:down`
3. **CDK 栈：** 在 `packages/infra` 下，使用部署时相同的 context 执行：

   ```bash
   npx cdk destroy SafeBrowse-dev -c env=dev -c account=<account-id> \
     -c microvmImageRef=<image ARN> -c amplifyAppDomain=main.<app-id>.amplifyapp.com
   ```

   Lambda@Edge 函数会复制到边缘区域。如果删除栈时卡在 edge 函数上，需等 CloudFront 删除副本（分发删除后可能需要几个小时），再执行一次 `cdk destroy`。

   dev 环境会删除栈内全部资源。prod 环境保留以下资源，需手动删除：DynamoDB 会话表、Cognito 用户池、`/safebrowse/prod/*` 和 `/aws/lambda/safebrowse-prod-*` 日志组，以及 `/safebrowse/prod/` 下的两个 SSM 签名密钥参数。
4. **栈外创建的资源：** 需自行删除。
   - Amplify 应用（Amplify 控制台，或 `aws amplify delete-app --app-id <id>`）。
   - MicroVM 镜像（`aws lambda-microvms delete-microvm-image --image-identifier <arn>`）及 S3 桶中的代码制品（`s3://<your-bucket>/microvm-app.zip`）。
   - 为 `CreateMicrovmImage` 创建的镜像构建角色（如有）。
   - 代理处理过请求的各区域中的 Lambda@Edge 副本日志组（`/aws/lambda/us-east-1.<function-name>`）。
   - 启动区域中仍在运行的 MicroVM（Lambda MicroVM 控制台）。

**费用：** 部署期间产生费用的有：AWS WAF web ACL 及规则（按月计费，无流量也收费）、上述日志组的 CloudWatch Logs 写入与存储、CloudFront 请求与流量，以及每个运行中的 MicroVM。DynamoDB 按需模式、API Gateway 和 Lambda 按请求计费。用完后请删除栈和栈外资源。

## 限制与已知风险

本项目是 **MVP 演示**，不是经过加固的 RBI：

- **无生产级安全保证**：会话令牌、嵌入 URL 和 MicroVM 端点只是演示级控制。
- **单用户会话上限**：每个用户最多 5 个非终止状态的并发会话（`PER_USER_SESSION_CAP`）。超过 1 小时有效期但未 Terminate 的会话，会在该用户下次达到上限时释放：创建请求把它们标记为 `TERMINATED`（原因 `session-TTL-expiry`）并释放名额，过期会话不会把用户锁住。
- **会话生命周期**：绝对时长 1 小时。控制面没有空闲超时：MicroVM 空闲策略在无入站请求 900 秒后挂起 MicroVM（下一个请求到达时自动恢复），挂起满 300 秒后终止。挂起期间，持有该会话 viewer cookie 的人仍可恢复会话，直到其被终止。
- **嵌入代理信任边界**：在有效期内，任何持有有效嵌入 URL 的人都能加载该会话。
- **MicroVM 区域可用性**：能否启动取决于 Lambda MicroVM 服务以及各区域固定的镜像 ARN。

## 身份认证加固（MFA 与威胁防护）

本示例的 Cognito 用户池未强制 MFA，也未启用威胁防护（因此在 `packages/infra/lib/nag-suppressions.ts` 中确认了 cdk-nag 的 `AwsSolutions-COG2` 和 `AwsSolutions-COG8`）。按照 [AWS 责任共担模型](https://aws.amazon.com/compliance/shared-responsibility-model/)，用户认证配置由部署方负责。建议部署方在 Cognito 中开启 MFA；是否开启由部署方的身份配置决定并负责，不由本示例负责。用于示例以外的场景前：

- **强制 MFA：** 在 `packages/infra/lib/cognito-construct.ts` 的 `UserPool` 上设置 `mfa: Mfa.REQUIRED` 和 `mfaSecondFactor: { otp: true, sms: false }`。参见 [Adding MFA to a user pool](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa.html)。
- **启用威胁防护：** 选择 Plus 功能计划（`featurePlan: FeaturePlan.PLUS`），并设置 `standardThreatProtectionMode: StandardThreatProtectionMode.FULL_FUNCTION`。Plus 是付费功能计划，见 [Amazon Cognito 定价](https://aws.amazon.com/cognito/pricing/)。参见 [Advanced security with threat protection](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pool-settings-threat-protection.html)。

## 安全

安全问题的报告方式见 [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications)。

## 许可证

本项目采用 MIT-0 许可证，详见 [LICENSE](LICENSE) 文件。

打包进 Web UI 构建产物的第三方组件沿用各自的许可证。其中 Inter 字体（`@fontsource/inter`）采用 SIL Open Font License 1.1（OFL-1.1），字体文件随 SPA 构建产物分发。
