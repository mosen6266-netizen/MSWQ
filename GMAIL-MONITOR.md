# Gmail 邮件监控

独立的 MSWQ 管理页：/admin?tab=gmail-monitor。仅发送到达通知、邮箱自定义备注和邮件类别，不读取邮件正文、主题、发件人、附件或验证码。使用 Google 官方 gmail.metadata OAuth 权限。初次绑定从当时的 historyId 开始。邮件类别覆盖垃圾邮件、广告促销及自动归档。Gmail 发送/草稿邮件按标签过滤。用户必须对自己拥有或明确获准管理的邮箱分别授权，目标群必须由管理员明确确认。

## 配置
1. 新建独立的 Telegram 机器人，在页面填写 Token。机器人加入群后自动记录，已加入的老群如未识别可发送 /register@机器人用户名。
2. 在自己的 Google Cloud 项目启用 Gmail API；配置 OAuth 同意屏幕（Workspace 内部应用或外部测试用户/正式应用）；创建 Web 应用 OAuth 客户端并登记页面显示的回调 URL；在后台保存客户端 ID、密钥。
3. 选择目标群并测试，然后逐个通过 Google 官方页面授权邮箱。设置仅供通知显示的非敏感备注。
4. Cloudflare Worker 必须保留原有 Cron 并额外配置 * * * * *。程序轮询 Gmail history API，每次处理至多两个邮箱，每个邮箱至多三条待推送消息。大量邮件时存在排队延迟。未完成 Google OAuth 配置之前无法进行真实邮箱联调。
5. OAuth 测试模式 refresh token 可能 7 天过期。游标过期需要重新授权，可能遗漏中断期间的邮件。Telegram 请求结果不确定时标记 uncertain，不自动重复推送。管理员可从 Google 帐户的第三方连接页面撤销授权。
