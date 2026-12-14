# 镜湖校园协作部署与日常维护

## 组员使用

打开分配给你的登录文件，使用其中的 HTTPS 地址、账号和密码。建议在自己的浏览器个人配置中登录。在公用电脑上使用隐私窗口，离开时关闭全部隐私窗口。浏览器可能在整个会话内缓存 HTTP Basic 登录信息。

所有组员权限相同。播放、暂停、倍速、重置、学生操作、模型配置和录像库都影响全组。摄像机、选中的学生和回放进度各自独立。打开录像不会暂停在线世界。重置前先导出需要保留的录像，未保存的暂存会随重置一起删除。

新世界在第 1 天 07:30 暂停。播放或单步后开始规划。离开页面前建议设置自动暂停。关掉浏览器不会停止正在运行的内核，模型调用可能继续产生费用。并发数限制同时处理的请求量，费用上限需在供应商侧设置。

## 小组协作面板

点击地图左上角的在线人数，或从校园手册打开「小组协作」。在录像回放中，这个面板仍显示实时校园的状态，只能查看。

| 页面 | 用法 |
| --- | --- |
| 在线成员 | 每个账号只占一行，显示连接时间、页面数和最近一次操作。网络异常时，心跳检测可能需要约 50 秒移除失联页面。 |
| 操作日志 | 按倒序查看最近 2,000 次操作的账号、北京时间、校园时间和执行结果。日志仅记录操作类别等必要信息，不保存配置正文、密钥、提示词或对话。 |
| 费用预算 | 按北京时间自然月汇总服务与模型的请求、失败、重试和用量。输入、输出单价单位均为元／百万 Token。单价改动只作用于后续请求，缺少用量或单价的请求单列。估算不含阶梯价、缓存折扣等差异，结算以服务商账单为准。 |
| 世界存档 | 输入名称保存，运行时会等当前步骤结束。恢复需要暂停并再次确认。期间若另一成员修改了世界，请重新确认。 |

上线前的模型调用无法补计。金额和次数预算默认留空，可以分别设置。默认达到预算的 80% 提醒，达到上限会再次提示。提醒仅在打开的前台页面更新，不会发消息或中断模型调用。未配置单价时也可以单独设置次数提醒。

每份世界存档最多 64 MiB，含时钟、天气、环境、学生、人设、记忆、关系与社交状态。最多保留 30 份手动存档。重置和恢复前会保留当前世界，自动备份另留最近 10 份。若自动备份失败，操作会中止。恢复后世界暂停，旧的自动暂停计划清除，当前暂存录像归档并另开新录像。重置仍会删除未导出的暂存录像。世界存档不能用于找回录像或回退模型配置、预算、费用和操作日志。

这些数据均保存在服务器的私有状态目录中。世界存档位于 `saves/`，操作记录位于 `team-log.json`，模型用量与预算位于 `team-costs.json`。同机存档可用于回退实验，服务器磁盘故障仍需依靠独立备份恢复。

## 模型与密钥

- 在手册的「模型配置」中管理服务。使用 OpenAI 兼容的 HTTPS 443 根地址，服务域名需要有公网 IPv4 解析。内核每次请求都检查解析结果并固定连接地址，禁止跟随重定向。每次最多等待 120 秒，响应上限 2 MiB。
- 密钥只填在密钥栏。网页返回服务名、地址、模型、学生绑定和密钥是否已配置。原服务 ID 和地址不变时，留空沿用密钥。更换地址须重新填写。配置带版本号，遇到其他成员刚刚修改配置的提示时，重新打开面板核对后再保存。
- 密钥以明文存放在服务器的 `/var/lib/jinghu/state/llm-config.json`，目录权限 0700，文件权限 0600。服务进程和服务器管理员可读。严禁把该目录放进 Web 根目录、版本库、共享压缩包或未加密的备份。
- 所有组员都可更换服务和修改绑定。使用部门或项目专用的限额密钥，只把学生资料和仿真上下文发送给全组信任的服务商。撤销成员后，视需要在供应商侧轮换密钥。

## 服务布局

| 位置 | 职责 |
| --- | --- |
| Nginx，TCP 8001 | TLS、全站 Basic 认证、请求限速、静态文件及反向代理 |
| `/etc/jinghu/accounts` | 独立账号的 bcrypt 哈希，root 与代理组可读 |
| `/etc/jinghu/site` | `CAMPUS_PUBLIC_ORIGIN` 与 `CAMPUS_CERT`，前者包含 HTTPS 端口且末尾不带斜杠 |
| `/opt/jinghu/current` | 指向当前只读发布目录，静态根目录是其下的 `dist/` |
| `/opt/jinghu/runtime/bin/node` | 项目独立的 Node 24，随维护更新，系统 Node 保持原版本 |
| `/run/jinghu/kernel.sock` | Nginx 与内核之间的 Unix 套接字，禁止把它转发给不受信任的服务 |
| `/var/lib/jinghu/state` 和 `/var/lib/jinghu/recordings` | 独立世界和自动录像，在切换代码版本时保留 |
| `jinghu.service` | 单实例、开机启动、失败重启，内存上限 1 GiB，CPU 上限 1.5 核 |
| `jinghu-cert-refresh.timer` | 每 15 分钟检查 Caddy 管理的 IP 证书。磁盘证书变化时检查配置并平滑重载 Nginx |

Nginx 模板为 `jinghu.nginx.in`，占位符 `__HOST__`、`__CERT__`、`__KEY__` 分别替换为 IP、完整证书链路径和私钥路径。证书由现有 Caddy 维护，保留其原站点和验证端口。Nginx 主进程读取原证书，应用无权读取私钥。证书计时器仅负责同步，无法替代签发或续期。

代理必须覆盖所有静态与接口路由、在 HTTP 路由上覆盖客户端的 `X-Campus-User`、移除上游 Basic 凭据、保留 Origin，并只对 `/ws` 允许升级。为兼容 Safari 等不会在 `wss://` 升级请求上附带 HTTP Basic 凭据的浏览器，`/ws` 关闭代理侧 Basic 质询并强制清空 `X-Campus-User`，由前端先通过已认证的同源 `POST /api/ws-ticket` 换取 30 秒一次性连接票据，再经 `Sec-WebSocket-Protocol` 子协议完成内核鉴权（票据不入 URL，未通过校验返回 403 而不触发 401 清空浏览器凭据缓存）。内核拒绝不匹配的来源及无来源的写操作。开发模式的回环 TCP 服务仅供本机使用。参考 [Nginx WebSocket 代理说明](https://nginx.org/en/docs/http/websocket.html) 和 [OWASP WebSocket 安全指南](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)。

## 日常操作

在服务器上检查运行状态与当前站点证书到期时间。

```sh
systemctl is-active jinghu nginx caddy jinghu-cert-refresh.timer
systemctl show jinghu -p MemoryCurrent -p MemoryPeak -p NRestarts
systemctl show jinghu-cert-refresh.service -p Result -p ExecMainStatus
sudo nginx -t
openssl s_client -connect 127.0.0.1:8001 </dev/null 2>/dev/null | openssl x509 -noout -dates
sudo du -sh /var/lib/jinghu/state /var/lib/jinghu/recordings
```

给每位同学单独分发自己的登录文件。用户名可用 `owner` 或 `member01` 等两位数字编号。若维护机已安装 `htpasswd`，可在受保护的账号哈希文件上交互执行 `htpasswd -B 文件路径 member06` 新增或修改账号。移除账号使用 `htpasswd -D 文件路径 用户名`。不要使用覆盖整份文件的创建选项。把更新后的哈希文件通过 SSH 安装到 `/etc/jinghu/accounts`，保持 `root:www-data` 和 0640，并同步维护本地分发文件。在新请求上验证变更。已有 WebSocket 会话不会重新认证，需要立即断开时先暂停校园，再重启 `jinghu.service`，所有在线成员会重连。

## 版本更新

在本机项目根目录构建。目标目录必须尚不存在。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
node deploy/pack.mjs "$(mktemp -d)/release"
```

通过 SSH 只传输新生成的发布包，安装到 `/opt/jinghu/releases/` 下的新版本目录。应用目录及部署脚本由 root 持有且服务用户只读。停表并确认录像已保存，备份需要的状态和密钥后，更新 `/opt/jinghu/current` 符号链接并重启 `jinghu.service`。涉及代理或服务配置的改动，先核对部署模板，分别检查 Nginx 配置和重新加载 systemd 单元。验证匿名访问返回 401、登录后能看到六名学生、录像可以回放。回退版本前核对存档格式是否向后兼容。
