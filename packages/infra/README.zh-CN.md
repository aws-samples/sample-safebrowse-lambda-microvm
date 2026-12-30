# @safebrowse/infra

[English](README.md) | **简体中文**

基于 AWS CDK v2（TypeScript）的应用，负责创建 SafeBrowse 控制面：DynamoDB 会话表、Cognito、带 JWT 授权器的 HTTP Session API、控制面 Lambda 函数、SSM Parameter Store 签名密钥、带 AWS WAF Web ACL 的 CloudFront + Lambda@Edge 嵌入代理、CloudWatch 日志组与告警，以及 MicroVM 启动/终止权限。

React 单页应用单独托管在 Amplify 上（仓库根目录的 `amplify.yml`）。架构说明见 [docs/architecture.zh-CN.md](../../docs/architecture.zh-CN.md)。

## 栈

每个部署环境一个栈，通过 `env` context 选择：

| `env` | 构造 ID | 栈名称 | 区域 |
| --- | --- | --- | --- |
| `dev` | `SafeBrowse-dev` | `safebrowse-dev` | `us-east-1` |
| `prod` | `SafeBrowse-prod` | `safebrowse-prod` | `us-east-1` |

栈固定部署在 `us-east-1`，因为 CloudFront 使用的 WAF Web ACL 必须在该区域创建。MicroVM 在运行时按用户选择的区域启动。

`bin/microvm-edge-smoke.ts` 定义了一个独立的冒烟栈（`safebrowse-microvm-edge-smoke`）。它不属于 SafeBrowse 部署，用默认 app 执行 `cdk deploy` 不会创建它。它只用于针对一个临时 MicroVM 手工验证 Lambda@Edge 的请求头注入：访问只按源 IP 放行（`allowedViewerCidrs`，最宽为 IPv4 /24 或 IPv6 /48），每个被放行的请求都会带上 MicroVM 认证头。只能在隔离账号中部署，测试结束后立即 `cdk destroy`。

## 前置条件

- Node.js 20
- 在仓库根目录执行 `npm install`。本包属于根目录的 npm workspaces，`packages/infra` 内不需要单独安装。
- 一个按 digest 固定的 MicroVM 镜像引用（见 [microvm-image/README.md](../../microvm-image/README.md)）。

## 命令

在 `packages/infra` 下执行，或在仓库根目录执行 `npm run <script> --workspace packages/infra`。除 `test` 外，所有命令都需要 `-c env=dev` 或 `-c env=prod`。

### Synth

```bash
npm run synth -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
npm run synth -- -c env=prod -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

生成 CloudFormation 模板，不部署。

### Diff

```bash
npm run diff -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

对比生成的模板与已部署的栈。

### Deploy

```bash
aws sts get-caller-identity --query Account --output text   # 确认目标账号
npm run deploy -- -c env=dev -c microvmImageRef=<image-ref> -c amplifyAppDomain=<your-app>.amplifyapp.com
```

### Test

```bash
npm run test
```

运行 Vitest 测试：CDK 模板断言，以及入口、配置解析、MicroVM digest 校验和 Lambda 适配器的单元测试。

### cdk-nag

```bash
npm run nag -- dev
npm run nag -- prod
```

离线 synth 栈并运行 cdk-nag `AwsSolutions` 规则集，存在未确认的问题时以非零状态退出。已接受的问题及原因见 `lib/nag-suppressions.ts`。

## Context 参数

| 参数 | 是否必需 | 说明 |
| --- | --- | --- |
| `env` | 是 | `dev` 或 `prod`。其他值会在建栈前终止 synth。 |
| `microvmImageRef` | 是（除非 `microvm-image/run-microvm.launch.json` 中已是真实 digest） | 按 digest 固定的 MicroVM 镜像引用。仓库中提交的是占位值，无法通过 synth 阶段的 digest 校验。 |
| `account` | 否 | 12 位目标账号 ID。默认取当前 CLI 凭证所属账号（`CDK_DEFAULT_ACCOUNT`）。 |
| `amplifyAppDomain` | 是 | Amplify 应用主机名（例如 `main.<app-id>.amplifyapp.com`），用于 Cognito OAuth 回调/登出 URL、API CORS 允许源和嵌入代理的 `frame-ancestors`。缺失或不是纯主机名时 synth 直接失败。 |
| `cognitoDomainPrefix` | 否 | Cognito 托管登录页域名前缀。前缀在所有 AWS 账号间全局唯一，默认值为 `safebrowse-<env>-<账号和区域的 8 位哈希>`。 |
| `allowSelfSignUp` | 否 | 设为 `true` 开启 Cognito 自助注册（默认关闭）。 |
| `allowLocalhostOrigin` | 否 | 设为 `true` 时，把 `http://localhost:5173` 加入 dev 的 Cognito 回调/登出 URL 和 API CORS 来源，用于本地调试 web-ui。默认关闭，prod 中不生效。 |
| `alarmTopicArn` | 否 | WAF 和解析函数告警使用的 SNS 主题 ARN。不传时告警不配置动作。 |

滥用防护阈值（WAF 速率限制、解析函数预留并发、告警阈值）在 `config/abuse-limits.ts` 中按环境设有默认值，可用同名 context 覆盖，例如 `-c wafPerIpRateLimit=2000`。

## 栈输出

| 输出 | 用途 |
| --- | --- |
| `SessionApiUrl` | `VITE_API_ENDPOINT` |
| `EmbedProxyUrl` | `VITE_EMBED_ENDPOINT` |
| `UserPoolId` | `VITE_COGNITO_USER_POOL_ID` |
| `UserPoolClientId` | `VITE_COGNITO_CLIENT_ID` |
| `HostedUiDomain` | `VITE_COGNITO_DOMAIN` |
| `AmplifyAppDomain` | 仅供参考 |

Web UI 还会读取 `VITE_REGION`。完整变量列表见 `packages/web-ui/src/vite-env.d.ts`。

## 说明

- **`test` 可离线运行。** 不需要 AWS 凭证，只对内存中生成的模板做断言。
- **`synth` 不访问已部署资源。** 但需要知道目标账号：传 `-c account=<id>` 即可在无凭证时 synth。
- **对尚未部署的环境执行 `diff`**，会把整个栈列为新增并正常退出。首次 diff 时属于预期行为。
- **MicroVM 隔离。** 所有 `microvm:*` IAM 操作和镜像引用只出现在 `MicroVmAccessConstruct` 中。去掉该构造后，栈的其余部分仍可正常 synth。
