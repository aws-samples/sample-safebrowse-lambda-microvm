# SafeBrowse 架构

[English](architecture.md) | **简体中文**

SafeBrowse 是 **Lambda MicroVM 演示 MVP**，不是生产级远程浏览器隔离（RBI）方案。它由一套 Serverless 控制面在 AWS Lambda MicroVM 上为每个用户启动 LinuxServer Chromium 会话。

## 控制面架构

![SafeBrowse 控制面架构图](diagrams/architecture-zh.png)

## 请求流程

1. 用户通过 **Cognito 托管登录页**登录（由 Amplify 单页应用发起 OAuth）。
2. 用户选择**启动区域**，调用 `POST /sessions`。
3. 控制面 Lambda 写入 DynamoDB 记录，在所选区域调用 **RunMicrovm**，并生成 MicroVM 认证材料。
4. 控制台显示会话状态。会话变为 **ACTIVE** 后，点击 **View in App** 打开 `/sessions/:sessionId/view`。
5. 查看器向 Session API 申请短时效**嵌入令牌**，然后在 iframe 中加载 SafeBrowse 自有的 CloudFront URL。
6. **Lambda@Edge** 在服务端解析嵌入令牌，把源站改写为该会话的 MicroVM，并注入 `X-aws-proxy-auth` 和 `X-aws-proxy-port: 3000`。
7. 用户在 iframe 中操作 Chromium。点击 **Terminate** 会调用 `DELETE /sessions/:id`。

## 组件

| 组件 | AWS 服务 | 作用 |
| --- | --- | --- |
| Web UI | AWS Amplify Hosting | React 单页应用；安全响应头来自 `customHttp.yml` |
| 身份认证 | Amazon Cognito | 托管登录页 / OAuth；默认关闭自助注册 |
| Session API | Amazon API Gateway（HTTP API） | 基于 Cognito 用户池的 JWT 授权器 |
| 控制面 | AWS Lambda | 创建 / 查询 / 列出 / 删除会话，创建 / 解析嵌入令牌 |
| 会话存储 | Amazon DynamoDB | 会话记录与生命周期状态 |
| 签名密钥 | AWS Systems Manager Parameter Store | 两个 SecureString HMAC 密钥：会话令牌、嵌入令牌各一个 |
| 嵌入代理 | Amazon CloudFront + Lambda@Edge | 令牌交换、源站改写、请求头注入 |
| 边缘防护 | AWS WAF | CLOUDFRONT 范围的 Web ACL，含基于速率的规则 |
| 会话运行时 | AWS Lambda MicroVM | 每个会话一台 MicroVM，在 3000 端口运行 LinuxServer Chromium |
| 可观测性 | Amazon CloudWatch、Amazon SNS | 审计日志组，WAF / API / 解析函数告警；设置 `alarmTopicArn` 后才会发送到 SNS |

CDK 栈 `safebrowse-{env}` 负责创建除 MicroVM 镜像外的上述全部资源。会话访问链路**不使用** ECS、ALB、NAT 网关或 VPC。控制面、WAF Web ACL 和 Lambda@Edge 函数部署在 `us-east-1`，MicroVM 在用户选择的区域启动。

## 会话访问模型

浏览器在 iframe 或顶层导航中无法向任意源附加自定义请求头，因此不能直接打开 MicroVM 原始 URL。SafeBrowse 改用 Serverless 嵌入代理：

- 单页应用不向 JavaScript 暴露 MicroVM 原始认证头。
- iframe 只加载 CloudFront 分配上的不透明嵌入 URL。
- Lambda@Edge 在边缘解析令牌并注入请求头。
- 只有 SafeBrowse 单页应用的源可以嵌入会话页面（`frame-ancestors`）。

## MicroVM 浏览器镜像

- 基础镜像：`lscr.io/linuxserver/chromium`，按 digest 固定（linux/arm64）
- MicroVM 访问端口：**3000**（HTTP Chromium 界面，前面是 AWS HTTPS 端点）
- 本地验证 HTTPS 端口：**3001**（仅 Docker / compose 使用）
- 必需环境变量：`PUID=1000`、`PGID=1000`
- 可选环境变量：`TZ`（启动配置中未设置）

详见 [microvm-image/README.md](../microvm-image/README.md)。

## 基础设施代码

synth 和部署命令见 [packages/infra/README.zh-CN.md](../packages/infra/README.zh-CN.md)。
