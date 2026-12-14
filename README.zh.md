# dsh-remote-gate

兼容 DeepSeek Harness（DSH）的第三方手机远程访问插件：一个 npm 插件，装上后 dsh 设置里多出「📱 手机访问」面板——自定义用户名/密码，局域网扫码直连，公网 cloudflared 隧道一键开启。手机浏览器打开的就是电脑上的同一个 dsh web，实时同步，**不需要改 dsh 配置、不需要公网 IP、不需要手机 VPN**。

> ⚠️ **非官方声明**：本项目是社区第三方项目，与深度求索（DeepSeek）公司无隶属、背书、合作或授权关系。项目命名遵循官方《品牌素材使用规范》（使用 DSH 缩写标识生态关联）。

**适用设备**：任何带现代浏览器的设备——手机、平板、笔记本、台式机均可访问，客户端**零安装**（二维码只是手机的便捷入口，其它设备直接打开地址即可）。

## 原理

dsh web 的 `/api` 浏览器信任栅栏只接受 Host/Origin 为回环地址的请求（官方刻意禁止把 dsh 直接绑定到 0.0.0.0）。本插件在 dsh 进程内启动一个带认证的「改头」网关：

```
手机浏览器 ──HTTPS──> cloudflared 公网隧道 ┐
手机浏览器 ──HTTP──> 局域网直连 ──────────┴─> 网关(0.0.0.0:3088)
                                              ├ ① Basic 认证（用户名/密码可自定义，失败限速）
                                              └ ② Host/Origin 改写为 127.0.0.1:<dsh端口>
                                                    └─> dsh web（零改动、零重启）
```

## 安装

**从 GitHub Release 直装（推荐，无需 npm 账号）：**

```sh
dsh plugin --profile web add https://github.com/OUYE2023/dsh-remote-gate/releases/download/v0.1.2/dsh-remote-gate-0.1.0.tgz -w
```

`v0.1.2` 换成 [Releases](https://github.com/OUYE2023/dsh-remote-gate/releases) 页面上的最新版本号。

重启 `dsh web` 后生效。重启后打开 dsh 设置 →「📱 手机访问」即可看到局域网地址与二维码。

也可以本地安装（开发/未发布时）：

```sh
dsh plugin --profile web add "D:\path\to\dsh-remote-gate" -w
```

> npm 安装（`dsh plugin --profile web add dsh-remote-gate -w`）将在包发布到 npm 后可用。

## 使用

1. **局域网**（同一 WiFi）：手机连同一 WiFi，扫码或直接打开 `http://<电脑IP>:3088`，输入设置面板里显示的用户名/密码（默认 `dsh` / 自动生成的 20 位随机密码，可在面板里改成自己的）。
2. **公网**（人在外面）：面板点「开启公网访问」→ 确认安全提示 → 首次自动下载 cloudflared（约 55MB，GitHub 官方源 + 国内镜像兜底，SHA-256 校验）→ 显示公网二维码与地址，任意网络扫码可用。
3. 固定公网地址：面板切到「命名隧道」，填入 Cloudflare Zero Trust 里的域名与 Tunnel Token（Service 指向 `http://127.0.0.1:3088`）。

## 配置（可选，cordis.patch.yml / --patch）

```yaml
dsh-remote-gate:
  enabled: true   # 总开关
  port: 3088      # 手机访问端口
  user: dsh       # 默认用户名
  pass: ""        # 留空 = 自动生成 20 位随机密码并持久化到 $DSH_HOME/dsh-remote-gate/
```

## 命令行

```sh
dsh-remote-gate status   # 查看状态与局域网地址
dsh-remote-gate rotate   # 重新生成随机密码（重启 dsh web 生效；运行中改密码用设置面板）
```

## 安全说明

- 网关要求所有来源（含局域网、公网隧道）都通过 Basic 认证；密码校验为常量时间比较，失败计数限速（每 IP 5 分钟内 ≥10 次失败锁定 5 分钟）。
- 公网地址本质是「链接 + 用户名/密码」双因子；请使用强密码、用完即关。
- 快速隧道 URL 每次开启变化；需要固定地址请用命名隧道 + 强密码。
- 公司/涉密网络请先确认合规再开启公网访问。

## 兼容性

- 要求 Node ≥ 20，dsh 以 web profile 运行。
- 已在 dsh 0.1.5-rc.1、0.2.1-rc.2、0.3.0-rc.2 上验证（web profile、浏览器会话与设置面板）。
- 浏览器会话启动 token：dsh 0.1.2–0.2.x 用 `connection.authenticatedUrl`，0.3.x 用 `webserver/entry-url` 事件（自动检测）。
- 设置页 RPC 门禁：dsh 0.2.x 用 `connection.requestRejection`，0.3.x 用 `connection.authentication.authenticate`，均保留回环 Host 兜底；0.3 下该路由还位于 web server 默认鉴权策略之后。
- 转发前会剥离浏览器侧 `Sec-Fetch-Site` 请求头：dsh 的 Host/Origin 栅栏会把 `cross-site` 直接判 403 `forbidden`（手机从其它 App 打开链接、Basic 认证后会出现）。
- 局域网 HTTP（非安全上下文）下自动注入 `crypto.randomUUID` 与 `AbortSignal.any` polyfill（缺失时自动生效）。

## 开发

```sh
npm install
npm run build:client   # client/index.jsx → client/client.js
npm test               # 网关单元测试（认证/改头/限速/局域网开关/WS）
```

## License

Apache-2.0
