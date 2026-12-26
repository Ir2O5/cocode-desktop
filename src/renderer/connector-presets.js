'use strict';

/* Curated extensions to the connector catalog. The guide is part of the
 * preset: a known URL does not mean the service is ready without credentials. */
window.ConnectorPresets = function (tr) {
  const docs = (url, community = false) => ({ text: community ? tr('查看社区项目说明') : tr('查看官方配置说明'), url });
  const oauthSteps = [
    tr('保存后，在「工具与权限」里点「用浏览器登录」，在服务官方页面授权。'),
    tr('只授权需要的工作区和权限；如果组织限制第三方客户端，请先联系管理员。')
  ];
  const remote = (preset, source, steps = oauthSteps) => ({
    zone: 'international',
    transport: 'http',
    approvalMode: 'approve',
    needsSetup: true,
    badge: tr('浏览器授权'),
    ...preset,
    guide: { steps, link: docs(source) }
  });
  const bearer = (preset, source, steps) => remote({
    badge: tr('需要访问令牌'), requiresBearer: true, ...preset
  }, source, steps);
  const google = (name, service, title, category, icon, desc, bullets) => bearer({
    name, title, category, icon, desc, bullets,
    url: `https://${service}mcp.googleapis.com/mcp/v1`
  }, 'https://developers.google.com/workspace/guides/configure-mcp-servers?hl=zh-CN', [
    tr('在 Google Cloud 的个人模式或组织项目中启用对应 MCP，并使用标记为「供 AI 智能体使用」的 OAuth 客户端。'),
    tr('把该客户端签发的、包含所需权限范围的访问令牌填到下方「访问令牌」。不填写 Google 账号密码或 OAuth 客户端密钥。'),
    tr('这个快捷入口使用已有的短期令牌，不代替 Google OAuth 客户端，也不会自动刷新令牌。过期后请在这里更新。'),
    ...(service === 'chat' ? [tr('只读消息与发消息的权限不同，发消息还需要配置 Google Chat 应用。')] : [])
  ]);
  const community = (preset, source, steps) => ({
    zone: 'general',
    transport: 'stdio',
    command: 'uvx',
    approvalMode: 'approve',
    startupTimeoutSec: 120,
    needsSetup: true,
    badge: tr('社区 · 本地组件'),
    ...preset,
    guide: { steps, link: docs(source, true) }
  });

  return [
    google('gmail', 'gmail', 'Gmail', 'mail', 'mail', tr('搜索邮件、阅读会话、整理草稿和标签（Google 官方）'), [tr('邮件搜索'), tr('草稿'), tr('标签')]),
    bearer({
      name: 'outlook-work-iq', title: 'Outlook / Microsoft 365', category: 'mail', icon: 'mailOpen',
      url: 'https://workiq.svc.cloud.microsoft/mcp', badge: tr('企业账号 · 访问令牌'),
      desc: tr('通过 Microsoft Work IQ 访问工作邮箱、日历、Teams 和文件'),
      bullets: [tr('工作邮箱'), tr('日历'), 'Teams']
    }, 'https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/quickstart/foundry', [
      tr('需要启用 Work IQ 的 Microsoft 365 工作或学校租户；个人 Outlook.com 账号不能使用此入口。'),
      tr('由管理员配置 Microsoft Entra 应用并同意 Work IQ 委托权限。把签发给 Work IQ 的访问令牌填入下方，不要填 Microsoft Graph 令牌或账号密码。')
    ]),
    community({
      name: 'netease-mail', title: tr('网易邮箱（163 / 126 / yeah.net）'), category: 'mail', zone: 'domestic', icon: 'inbox',
      desc: tr('通过本机 IMAP 桥读取网易邮件，不连接邮箱大师应用本身'),
      bullets: ['IMAP', tr('邮件搜索'), tr('默认只读')],
      args: ['--from', 'git+https://github.com/huaiwen/NetEaseEmailConnector.git@v0.2.3', 'netease-email-connector', 'stdio'],
      env: { MAIL_READ_ONLY: 'true' }
    }, 'https://github.com/huaiwen/NetEaseEmailConnector/tree/v0.2.3', [
      tr('在网易邮箱的网页版开启 IMAP，生成客户端授权码。用仓库说明中的本机向导配置邮箱，选只读；不要把授权码发给智能体。'),
      tr('完成本机向导并安装 uv 后再保存。本入口读取该向导的本地配置，不会读取网易邮箱大师里的账号或自动授权。')
    ]),
    google('google-chat', 'chat', 'Google Chat', 'social', 'messageDots', tr('搜索会话、阅读工作区消息（Google 官方）'), [tr('会话'), tr('工作区消息')]),
    community({
      name: 'discord-readonly', title: tr('Discord（只读机器人）'), category: 'social', zone: 'international', icon: 'users',
      command: 'node', args: ['<到 index.mjs 的绝对路径>'], env: { DISCORD_TOKEN: '' },
      desc: tr('通过社区只读桥访问机器人获准读取的 Discord 频道，不发送消息'),
      bullets: ['Discord', tr('频道'), tr('只读')]
    }, 'https://github.com/Vorakorn1001/discord-readonly-mcp', [
      tr('按项目说明在本机安装依赖，将参数替换为 index.mjs 的绝对路径。'),
      tr('在 Discord 开发者后台创建机器人，只授予需要的频道读取权限。填机器人 Token，不使用个人账号令牌。')
    ]),
    google('google-drive', 'drive', 'Google Drive', 'docs', 'cloud', tr('搜索云端硬盘和读取文件（Google 官方）'), [tr('云盘'), tr('文件搜索')]),
    google('google-docs', 'docs', 'Google Docs', 'docs', 'fileText', tr('读取和创建 Google 文档（Google 官方）'), [tr('文档'), tr('内容提取')]),
    google('google-sheets', 'sheets', 'Google Sheets', 'docs', 'sheetHeader', tr('读取和更新 Google 表格数据（Google 官方）'), [tr('表格'), tr('数据整理')]),
    google('google-slides', 'slides', 'Google Slides', 'docs', 'slides', tr('读取 Google 幻灯片及页面内容（Google 官方）'), [tr('演示文稿'), tr('页面')]),
    google('google-calendar', 'calendar', 'Google Calendar', 'office', 'calendar', tr('查询 Google 日历和管理日程（Google 官方）'), [tr('日历'), tr('日程')]),
    remote({
      name: 'notion-remote', title: tr('Notion（官方远程）'), category: 'docs', icon: 'book',
      url: 'https://mcp.notion.com/mcp',
      desc: tr('用 Notion 账号授权工作区，无需粘贴旧版 Integration Token'),
      bullets: [tr('页面'), tr('数据库'), tr('搜索')]
    }, 'https://developers.notion.com/guides/mcp/build-mcp-client'),
    remote({
      name: 'feishu-docs', title: tr('飞书云文档（官方远程）'), category: 'docs', zone: 'domestic', icon: 'pageTurn',
      url: '', badge: tr('需要服务地址'),
      desc: tr('连接飞书开放平台生成的云文档 MCP 地址，无需运行本地 Node 连接器'),
      bullets: [tr('云文档'), tr('搜索'), tr('评论')]
    }, 'https://open.feishu.cn/document/mcp_open_tools/developers-call-remote-mcp-server?lang=zh-CN', [
      tr('在飞书开放平台创建或选择企业自建应用，开启云文档相关权限，并按官方指南生成远程 MCP 地址。'),
      tr('只在下方填写平台为该应用生成的地址。地址可能包含访问凭据，请不要分享给他人。')
    ]),
    remote({
      name: 'github-readonly', title: tr('GitHub（只读）'), category: 'dev', icon: 'eye',
      url: 'https://api.githubcopilot.com/mcp/readonly', approvalMode: '',
      desc: tr('通过 GitHub 服务端的只读模式查看仓库、Issue 和 PR'),
      bullets: [tr('只读'), tr('仓库'), 'PR']
    }, 'https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md'),
    remote({
      name: 'linear-readonly', title: tr('Linear（只读）'), category: 'office', icon: 'chart',
      url: 'https://mcp.linear.app/mcp/readonly', approvalMode: '',
      desc: tr('查询 Linear 的工单、项目和评论，只开放官方只读工具'),
      bullets: [tr('只读'), tr('工单'), tr('项目')]
    }, 'https://linear.app/docs/mcp'),
    remote({
      name: 'atlassian', title: 'Jira / Confluence', category: 'office', icon: 'board',
      url: 'https://mcp.atlassian.com/v2/mcp',
      desc: tr('通过 Atlassian 官方远程服务查询工单和团队知识库'),
      bullets: ['Jira', 'Confluence', 'OAuth']
    }, 'https://atlassian.github.io/atlassian-mcp-server/'),
    remote({
      name: 'todoist', title: 'Todoist', category: 'office', icon: 'list',
      url: 'https://ai.todoist.net/mcp',
      desc: tr('连接 Todoist 任务、项目和待办清单（官方远程）'),
      bullets: [tr('任务'), tr('项目'), tr('待办')]
    }, 'https://developer.todoist.com/api/v1/'),
    remote({
      name: 'microsoft-learn', title: 'Microsoft Learn', category: 'dev', zone: 'general', icon: 'cap',
      url: 'https://learn.microsoft.com/api/mcp', needsSetup: false, approvalMode: '', badge: tr('免登录'),
      desc: tr('查询微软官方文档与代码示例，适合 PowerShell、Office 和 Azure 开发'),
      bullets: [tr('文档'), tr('代码示例'), tr('只读')]
    }, 'https://learn.microsoft.com/en-us/training/support/mcp', [
      tr('只检索公开的 Microsoft Learn 文档，无需登录或安装组件。')
    ]),
    {
      name: 'youtube', title: 'YouTube', category: 'media', zone: 'international', icon: 'play',
      builtin: 'youtube', transport: 'stdio', command: 'cocode-youtube', needsSetup: true, badge: tr('内置 · 需要 API 密钥'),
      desc: tr('搜索公开 YouTube 视频和频道链接，不读个人账号、不播放或下载'),
      bullets: [tr('视频搜索'), tr('频道'), tr('只读')],
      guide: { steps: [tr('在 Google Cloud 启用 YouTube Data API v3，创建并限制密钥只可调用这一项 API。填入下方后保存。视频搜索使用该项目的 API 配额。')],
        link: docs('https://developers.google.com/youtube/v3/getting-started') }
    },
    remote({
      name: 'mux', title: 'Mux Video / Data', category: 'media', icon: 'pulse',
      url: 'https://mcp.mux.com', badge: tr('需要服务凭证'),
      headers: { Authorization: '' },
      desc: tr('查询 Mux 视频资产、播放质量和直播活动（官方远程）'),
      bullets: [tr('视频资产'), tr('直播'), tr('播放分析')]
    }, 'https://www.mux.com/docs/integrations/mcp-server', [
      tr('在 Mux 创建仅含所需权限的 API Token，查询用途优先选择只读。'),
      tr('按官方指南把 Token ID 与 Secret 组成 Basic 凭证，填入下方 Authorization 请求头。')
    ]),
    remote({
      name: 'figma-desktop', title: tr('Figma（桌面版）'), category: 'design', icon: 'penTool',
      url: 'http://127.0.0.1:3845/mcp', badge: tr('需开启桌面服务'),
      desc: tr('读取当前 Figma 设计、截图与变量，从本机 Dev Mode 连接'),
      bullets: [tr('设计稿'), tr('截图'), 'Dev Mode']
    }, 'https://developers.figma.com/docs/figma-mcp-server/local-server-installation/', [
      tr('在支持 Dev Mode 的 Figma 桌面版套餐与席位中打开设计稿，进入 Dev Mode 并开启桌面 MCP 服务。'),
      tr('Figma 保持打开时再保存连接器。桌面服务不支持写入画布，不使用受客户端准入限制的远程端点。')
    ]),
    {
      name: 'adobe-express-developer', title: tr('Adobe Express（插件开发）'), category: 'design', zone: 'international', icon: 'palette',
      transport: 'stdio', command: 'npx', args: ['-y', '@adobe/express-developer-mcp'],
      desc: tr('检索 Adobe Express 插件开发文档和 SDK 类型，不直接编辑设计稿'),
      bullets: ['SDK', tr('设计开发'), tr('官方文档')],
      needsSetup: true, badge: tr('官方 · 本地组件'),
      guide: { steps: [tr('首次启用会下载 Adobe 官方 npm 包。')], link: docs('https://developer.adobe.com/express/add-ons/docs/guides/getting-started/local-development/mcp-server') }
    },
    community({
      name: 'blender', title: 'Blender', category: 'animation', icon: 'cube',
      args: ['mcp-for-blender==2.5.2'],
      env: { BLENDER_HOST: '127.0.0.1', BLENDER_MCP_SAFE_MODE: '1' },
      desc: tr('通过本机社区插件处理 3D 场景、材质和渲染'),
      bullets: [tr('3D 场景'), tr('材质'), tr('渲染')]
    }, 'https://github.com/ahujasid/mcp-for-blender', [
      tr('按项目说明安装 uv 和对应版本的 Blender 插件，在 Blender 中手动启动本机服务。'),
      tr('只在本机使用，不把插件端口开放给网络。预设开启插件的代码检查，仍建议在作品副本上试用。')
    ]),
    community({
      name: 'krita', title: 'Krita', category: 'animation', icon: 'pencil',
      args: ['krita-mcp==1.8.1'], toolTimeoutSec: 360,
      desc: tr('通过本机社区插件读取图层和导出；绘图与动画能力取决于系统和插件版本'),
      bullets: [tr('绘图'), tr('图层'), tr('动画帧')]
    }, 'https://pypi.org/project/krita-mcp/1.8.1/', [
      tr('先安装 uv，并按固定版本项目说明安装 Krita 的本机桥接插件，再打开 Krita 启动它。'),
      tr('查看图层和导出可用范围更广；写像素、笔刷和动画帧在该版本需 Linux、Krita 6.0.4 和原生辅助组件。')
    ])
  ];
};
