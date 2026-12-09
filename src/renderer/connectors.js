'use strict';

/*
 * Settings › 连接器: MCP servers that give the agent extra tools (a browser,
 * notes apps, GitHub…). Stored in settings and written into codex's config.
 */
(function () {
  const tr = window.I18N.t;
  const { h, esc, icon, toast, dialog } = window.UI;
  const api = window.agent;

  /*
   * Curated catalog, grouped the way the suites are actually used: domestic
   * collaboration first (that is where CoCode users live), then documents, then
   * developer tooling. Every package below is a real npm package. The ones that
   * need an app credential say so and open the editor with the fields ready —
   * silently adding a server that cannot start is worse than asking first.
   */
  const CATEGORIES = [
    ['mail', tr('邮箱')],
    ['office', tr('协作与消息')],
    ['social', tr('社交与社区')],
    ['docs', tr('文档与知识库')],
    ['media', tr('流媒体与音视频')],
    ['design', tr('设计与创意')],
    ['animation', tr('动画与绘图')],
    ['dev', tr('开发与自动化')]
  ];
  const ZONES = [
    ['domestic', tr('国内业务')],
    ['international', tr('国际业务')],
    ['general', tr('通用工具')]
  ];
  const DOMESTIC_NAMES = new Set(['feishu', 'wecom', 'wecom-webhook', 'dingtalk', 'dingtalk-app', 'tencent-docs', 'yuque']);
  const INTERNATIONAL_NAMES = new Set(['slack', 'notion', 'github']);

  function connectorZone(connector) {
    if (ZONES.some(([key]) => key === connector.zone)) return connector.zone;
    if (DOMESTIC_NAMES.has(connector.name) || connector.builtin === 'wecom') return 'domestic';
    if (INTERNATIONAL_NAMES.has(connector.name)) return 'international';
    return 'general';
  }

  const TEMPLATES = [
    {
      category: 'office',
      icon: 'briefcase',
      name: 'feishu',
      title: tr('飞书'),
      desc: tr('云文档、多维表格、群消息、日历、审批（官方 MCP）'),
      bullets: [tr('云文档'), tr('多维表格'), tr('群消息'), tr('审批')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp', '--app-id', '<APP_ID>', '--app-secret', '<APP_SECRET>'],
      needsSetup: true,
      setup: tr('飞书需要应用凭证：在飞书开放平台创建一个「企业自建应用」，把 App ID 和 App Secret 替换掉参数里的 <APP_ID> 和 <APP_SECRET>。'),
      guide: {
        steps: [
          tr('打开飞书开放平台，点「创建企业自建应用」，填名称后创建。'),
          tr('在「凭证与基础信息」里复制 App ID 和 App Secret，替换下面参数里的 <APP_ID> 和 <APP_SECRET>。'),
          tr('在「权限管理」里开通要用的权限（云文档、多维表格、消息等），然后创建版本并发布。'),
          tr('保存后，在连接器的「工具与权限」里点「用浏览器授权」，就能以你本人的身份操作文档。')
        ],
        link: { text: tr('打开飞书开放平台'), url: 'https://open.feishu.cn/app' }
      }
    },
    {
      category: 'office',
      icon: 'briefcase',
      name: 'wecom',
      title: tr('企业微信'),
      desc: tr('扫码一键连接：日程、会议、文档、表格、待办、微盘、消息（官方开放能力）'),
      bullets: [tr('扫码即用'), tr('日程会议'), tr('文档表格'), tr('待办消息')],
      oneClick: 'wecom'
    },
    {
      category: 'office',
      icon: 'briefcase',
      name: 'dingtalk',
      title: tr('钉钉'),
      desc: tr('文档、AI 表格、日历、待办、群聊（官方 MCP 广场，个人账号可用）'),
      bullets: [tr('文档'), tr('AI 表格'), tr('日历'), tr('待办')],
      transport: 'http',
      url: '',
      needsSetup: true,
      setup: tr('钉钉：到 MCP 广场复制服务地址，粘贴到「服务地址」。'),
      guide: {
        steps: [
          tr('打开钉钉 MCP 广场并用钉钉登录。'),
          tr('选一个服务（如「钉钉文档」「钉钉日历」「钉钉待办」「钉钉 AI 表格」），进入详情页。'),
          tr('在右侧「使用 MCP」里复制 Streamable HTTP URL（要包含 ?key= 这一段），粘贴到下面的「服务地址」。复制成 JSON 也可以，直接整段粘贴。'),
          tr('每个服务是单独的地址；想连多个服务，就回到目录用「自定义连接器」各加一个。')
        ],
        link: { text: tr('打开钉钉 MCP 广场'), url: 'https://mcp.dingtalk.com/' }
      }
    },
    {
      category: 'office',
      icon: 'megaphone',
      name: 'wecom-webhook',
      title: tr('企业微信群机器人'),
      desc: tr('往指定群里发消息、图片和文件（群机器人 Webhook）'),
      bullets: [tr('群通知'), tr('图片'), tr('文件')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'wecom-mcp'],
      env: { WECOM_WEBHOOK_URL: '' },
      needsSetup: true,
      setup: tr('企业微信群机器人：把群机器人的 Webhook 地址填到 WECOM_WEBHOOK_URL。'),
      guide: {
        steps: [
          tr('在电脑或手机企业微信里打开要接收消息的群，点右上角「…」进入群设置。'),
          tr('找到「群机器人」→「添加机器人」→「新创建一个机器人」，起个名字。'),
          tr('复制机器人的 Webhook 地址（https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…），填到下面环境变量 WECOM_WEBHOOK_URL= 的后面。'),
          tr('它只能往这一个群发消息；要读写日程、文档等，请用上面的「企业微信」扫码连接。')
        ]
      }
    },
    {
      category: 'office',
      icon: 'briefcase',
      name: 'dingtalk-app',
      title: tr('钉钉（企业应用）'),
      desc: tr('通讯录、机器人消息、日程、待办、工作通知（需要组织管理员建应用）'),
      bullets: [tr('通讯录'), tr('机器人消息'), tr('日程'), tr('待办')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'dingtalk-mcp'],
      env: { DINGTALK_Client_ID: '', DINGTALK_Client_Secret: '' },
      needsSetup: true,
      setup: tr('钉钉企业应用：填 Client ID 和 Client Secret。'),
      guide: {
        steps: [
          tr('用管理员账号登录钉钉开发者后台，创建「企业内部应用」。'),
          tr('在「凭证与基础信息」里复制 Client ID（原 AppKey）和 Client Secret（原 AppSecret），分别填到下面的 DINGTALK_Client_ID= 和 DINGTALK_Client_Secret= 后面。'),
          tr('在「权限管理」里开通要用的权限（通讯录、日程、待办等）。默认启用通讯录和机器人消息；要更多能力，加一行 ACTIVE_PROFILES=dingtalk-contacts,dingtalk-calendar,dingtalk-tasks。')
        ],
        link: { text: tr('打开钉钉开发者后台'), url: 'https://open-dev.dingtalk.com/' }
      }
    },
    {
      category: 'docs',
      icon: 'file',
      name: 'tencent-docs',
      title: tr('腾讯文档'),
      desc: tr('读写在线文档、表格、收集表，搜索你的文件（官方 MCP，QQ / 微信登录）'),
      bullets: [tr('在线表格'), tr('文档'), tr('搜索')],
      transport: 'http',
      url: 'https://docs.qq.com/openapi/mcp',
      headers: { Authorization: '' },
      needsSetup: true,
      setup: tr('腾讯文档：把个人 Token 填到请求头 Authorization: 后面。'),
      guide: {
        steps: [
          tr('打开腾讯文档的 MCP 授权页，用 QQ 或微信登录。'),
          tr('复制页面上的个人 Token，填到下面「请求头」里 Authorization: 的后面（不要加 Bearer）。'),
          tr('免费账号每天可调用 2000 次；Token 相当于你的账号密码，不要发给别人。')
        ],
        link: { text: tr('打开腾讯文档 Token 页'), url: 'https://docs.qq.com/open/auth/mcp.html' }
      }
    },
    {
      category: 'docs',
      icon: 'book',
      name: 'yuque',
      title: tr('语雀'),
      desc: tr('搜索、阅读和编写知识库文档、小记（官方 MCP）'),
      bullets: [tr('知识库'), tr('文档'), tr('小记')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'yuque-mcp'],
      env: { YUQUE_PERSONAL_TOKEN: '' },
      needsSetup: true,
      setup: tr('语雀：把个人 Token 填到 YUQUE_PERSONAL_TOKEN。'),
      guide: {
        steps: [
          tr('打开语雀「账户设置 → Token」，新建一个令牌（按需勾选读写权限）。'),
          tr('复制令牌，填到下面环境变量 YUQUE_PERSONAL_TOKEN= 的后面。'),
          tr('团队空间或私有部署：再加一行 YUQUE_BASE_URL=https://你的空间.yuque.com/api/v2。')
        ],
        link: { text: tr('打开语雀 Token 设置'), url: 'https://www.yuque.com/settings/tokens' }
      }
    },
    {
      category: 'docs',
      icon: 'book',
      name: 'notion',
      title: tr('Notion（旧版 Token）'),
      desc: tr('读写页面、查询数据库、整理知识库'),
      bullets: [tr('页面'), tr('数据库'), tr('搜索')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@notionhq/notion-mcp-server'],
      env: { NOTION_TOKEN: '' },
      needsSetup: true,
      setup: tr('Notion 需要 Integration Token：在 Notion 里创建 Integration 并复制以 ntn_ 开头的 token。'),
      guide: {
        steps: [
          tr('打开 Notion 的 Integrations 页面，新建一个 Internal Integration。'),
          tr('复制以 ntn_ 开头的 token，填到下面环境变量 NOTION_TOKEN= 的后面。'),
          tr('回到 Notion，在要开放的页面右上角「…」→「连接」里添加这个 Integration，智能体才看得到它。')
        ],
        link: { text: tr('打开 Notion Integrations'), url: 'https://www.notion.so/profile/integrations' }
      }
    },
    {
      category: 'office',
      icon: 'megaphone',
      name: 'slack',
      title: 'Slack',
      desc: tr('通过 Slack 官方 MCP 搜索和读取工作区内容，按授权范围使用其他工具'),
      bullets: [tr('搜索消息'), tr('频道'), tr('按授权操作')],
      transport: 'http',
      url: 'https://mcp.slack.com/mcp',
      needsSetup: true,
      approvalMode: 'approve',
      guide: {
        steps: [
          tr('点「保存」后，在连接器的「工具与权限」里点「用浏览器登录」。'),
          tr('按 Slack 页面提示完成授权；工作区可能要求管理员批准。'),
          tr('只申请需要的权限；发送消息等工具会在执行前先问你。')
        ],
        link: { text: tr('查看 Slack MCP 配置说明'), url: 'https://docs.slack.dev/ai/slack-mcp-server' }
      }
    },
    {
      category: 'dev',
      icon: 'globe',
      name: 'playwright',
      title: tr('浏览器操作'),
      desc: tr('智能体自己开一个独立的浏览器窗口：打开网页、点击、填表、截图、提取页面内容（微软 Playwright）'),
      bullets: [tr('不占用你的浏览器'), tr('点击填表'), tr('截图')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
      intro: tr('浏览器操作会单独打开一个 Chrome 窗口，不碰你正在用的浏览器和登录状态。需要电脑上装有 Chrome；要操作你已登录的网页，请改用「安全 › 屏幕操控」。'),
      guide: {
        steps: [
          tr('智能体需要上网办事时（查资料、填网页表单、批量截图、测试网站），会单独打开一个 Chrome 窗口自己操作。'),
          tr('这个浏览器和你平时用的是分开的：没有你的书签、密码和登录状态，也不会改动你正在看的网页。'),
          tr('需要电脑上装有 Google Chrome。要操作你已经登录的网站（比如学校教务系统），请改用「设置 › 安全 › 屏幕操控」。')
        ]
      }
    },
    {
      category: 'dev',
      icon: 'book',
      name: 'context7',
      title: tr('编程文档查询'),
      desc: tr('查询各类开源库的最新文档（Context7）'),
      bullets: [tr('库文档'), tr('版本 API')],
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp']
    },
    {
      category: 'dev',
      icon: 'brain',
      name: 'memory',
      title: tr('长期记忆'),
      desc: tr('把人物、项目、事实之间的关系存成一张知识图谱，换个对话也能查到（MCP 官方）'),
      bullets: [tr('记住关系'), tr('跨会话'), tr('本机保存')],
      intro: tr('长期记忆会把智能体主动记下的事实保存在本机（~/.codex-agent/mcp-memory.jsonl）。它和 CoCode 自带的「记忆」是两套东西：自带记忆管偏好和习惯，这个适合记项目里的人物、关系和事实。'),
      guide: {
        steps: [
          tr('智能体在对话中可以主动记下事实，比如「张老师负责数据库课程」「项目 A 用的是 Python 3.12」，并记录它们之间的关系。'),
          tr('以后任何对话里，它都能查询这些记录，不用你重复交代。'),
          tr('和 CoCode 自带的「记忆」不同：自带记忆记你的偏好和习惯，自动生效；这个更像一本可查询的笔记，适合人物、项目多、关系复杂的场景。'),
          tr('所有内容只保存在你的电脑上：~/.codex-agent/mcp-memory.jsonl。不想要了，删掉这个连接器和这个文件即可。')
        ]
      },
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      // Its default file sits inside the npx cache, which is replaced on every
      // package update: everything remembered would quietly disappear.
      env: { MEMORY_FILE_PATH: '~/.codex-agent/mcp-memory.jsonl' }
    },
    {
      category: 'dev',
      icon: 'list',
      name: 'sqlite',
      title: 'SQLite',
      desc: tr('查询和修改本地 .db 数据库文件（CoCode 内置，无需安装）'),
      bullets: [tr('查询'), tr('表结构'), tr('改数据需确认')],
      // CoCode's own server (src/main/mcp/sqlite-mcp.cjs) on the private Node:
      // the old npm package needed a native module that often failed to install.
      builtin: 'sqlite',
      transport: 'stdio',
      command: 'cocode-sqlite',
      args: ['<数据库文件路径>'],
      approvalMode: 'writes',
      needsSetup: true,
      setup: tr('选择要让智能体读取的 .db 数据库文件。'),
      guide: {
        steps: [
          tr('点下面的「选择文件…」，选中你的 SQLite 数据库文件（.db、.sqlite 等）。'),
          tr('智能体会先看有哪些表、每张表有哪些字段，再按你的要求查询、统计或整理数据。'),
          tr('查询时数据库以只读方式打开，不会改动任何数据；插入、修改、删除数据前会先问你。')
        ]
      }
    },
    {
      category: 'dev',
      icon: 'branch',
      name: 'github',
      title: 'GitHub',
      desc: tr('管理仓库、Issue 和 Pull Request（浏览器登录授权）'),
      bullets: [tr('仓库'), tr('Issue'), tr('PR')],
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      needsSetup: true,
      guide: {
        steps: [
          tr('点「保存」后，在连接器的「工具与权限」里点「用浏览器登录」。'),
          tr('在 GitHub 页面授权；组织仓库可能要求管理员先批准。'),
          tr('需要更细的权限时，在「编辑 › 高级设置 › OAuth 权限范围」里填写。')
        ],
        link: { text: tr('查看 GitHub MCP 文档'), url: 'https://docs.github.com/en/copilot/customizing-copilot/using-model-context-protocol' }
      }
    }
  ];
  const catalog = [...TEMPLATES, ...window.ConnectorPresets(tr)];

  const STATUS = {
    connected: ['ok', tr('已连接')],
    starting: ['', tr('连接中')],
    notStarted: ['', tr('未启动')],
    authenticationRequired: ['err', tr('需要登录')],
    failed: ['err', tr('连接失败')],
    cancelled: ['err', tr('已取消')],
    disabled: ['', tr('已关闭')]
  };

  let editing = null;
  let statusCache = null;
  let selectedZone = 'domestic';
  // Rows painted right now, by server name. Startup notifications and OAuth
  // completion update these in place instead of forcing a full page re-render.
  const activeRows = new Map();
  const pendingOauth = new Map();
  let statusRefreshTimer = null;

  async function render(root, ui) {
    root.innerHTML = '';
    activeRows.clear();
    if (editing) return renderEditor(root, ui);
    const rerender = () => render(root, ui);
    const settings = await api.getSettings();
    const servers = settings.mcpServers || [];
    const inspect = await api.mcp.inspect().catch(() => null);

    const s = ui.section(tr('连接器'), tr('连接器（MCP）让智能体直接操作你日常用的软件：飞书、钉钉、企业微信、Notion，以及浏览器、GitHub 等。需要运行环境的连接器，首次启用时 CoCode 会自动准备，不用自己安装。'));
    s.appendChild(h('div.row.skill-toolbar', null,
      h('button.btn.primary', { type: 'button', html: tr("{0}<span>自定义连接器</span>", [icon('plus')]), onclick: () => edit({ name: '', title: '', zone: selectedZone, transport: 'stdio', command: '', args: [], env: {}, url: '', bearerToken: '', enabled: true }, rerender) }),
      h('button.btn', { type: 'button', html: tr("{0}<span>从 JSON 导入</span>", [icon('download')]), onclick: () => importConfig(rerender) }),
      servers.length ? h('button.btn', { type: 'button', html: tr("{0}<span>刷新状态</span>", [icon('refresh')]), onclick: () => { statusCache = null; rerender(); } }) : null,
      h('button.btn', { type: 'button', title: tr('重新生成配置并让引擎重新加载 MCP，新会话生效'), html: tr("{0}<span>重新加载</span>", [icon('refresh')]), onclick: () => reloadNow(rerender) })));
    const zoneTabs = h('div.segmented.connector-zones', { role: 'group', 'aria-label': tr('连接器分区') });
    for (const [zone, label] of ZONES) {
      zoneTabs.appendChild(h('button', {
        type: 'button', text: label, class: zone === selectedZone ? 'active' : '',
        'aria-pressed': String(zone === selectedZone),
        onclick: () => { selectedZone = zone; rerender(); }
      }));
    }
    s.appendChild(zoneTabs);

    // Connectors that start through npx need Node.js; CoCode fetches a private
    // copy when the machine has none, and says so here while it works.
    const banner = h('div.setting-desc.connector-runtime', { hidden: true });
    runtimeBanner = banner;
    s.appendChild(banner);
    if (servers.some(needsNode)) prepareRuntime(banner, rerender);

    const visibleServers = servers.filter((sv) => connectorZone(sv) === selectedZone);
    if (visibleServers.length) {
      const rows = h('div.list');
      const rowEls = visibleServers.map((sv) => serverRow(sv, servers, rerender));
      rowEls.forEach((r) => { rows.appendChild(r.el); activeRows.set(r.server.name, r); });
      s.appendChild(rows);
      loadStatus().then((list) => rowEls.forEach((r) => r.setStatus(list.find((x) => x.name === r.server.name))));
    }

    // Servers codex will actually see that this page does not manage: built-ins
    // and anything in config.user.toml. Read-only — config.toml is regenerated
    // on every launch, and the overlay is the supported place for hand edits.
    if (inspect && inspect.servers.length) {
      const box = h('div.skill-group');
      box.appendChild(h('div.skill-group-title', null,
        h('span', { text: tr('配置文件中的服务器') }),
        h('span.setting-desc', { text: tr('只读') })));
      const list = h('div.list');
      for (const sv of inspect.servers) {
        const row = h('div.skill-row', { class: sv.enabled ? '' : 'off' });
        row.appendChild(h('div.skill-icon', { html: icon('plug') }));
        const label = h('div.setting-label', { text: sv.name });
        label.appendChild(document.createTextNode(' '));
        label.appendChild(h('span.badge', { text: sv.source === 'user' ? tr('config.user.toml') : tr('内置') }));
        const where = sv.transport === 'http' ? `HTTP ${sv.url || ''}` : (sv.command || '');
        row.appendChild(h('div.skill-text', null, label, h('div.setting-desc', { text: where })));
        list.appendChild(row);
      }
      box.appendChild(list);
      box.appendChild(h('div.setting-desc', { text: tr('配置文件：{0}', [inspect.configPath]) }));
      box.appendChild(h('div.setting-desc', { text: tr('用户覆盖：{0}', [inspect.userConfigPath]) }));
      s.appendChild(box);
    }

    const added = new Set(servers.map((x) => x.name));
    const unconfigured = catalog.filter((tp) => !added.has(tp.name));
    const available = unconfigured.filter((tp) => connectorZone(tp) === selectedZone);
    if (unconfigured.length) {
      const hint = tr('搜索所有分区，例如「邮箱」「Notion」「Blender」');
      const search = h('input.text-input.mcp-search', { type: 'text', placeholder: hint, spellcheck: 'false', autocomplete: 'off' });
      const groups = h('div');
      const paint = (term) => {
        groups.innerHTML = '';
        const q = term.trim().toLowerCase();
        const pool = q ? unconfigured : available;
        const hit = (tp, label) => !q || [tp.name, tp.title, tp.desc, label, ...(tp.bullets || [])].join(' ').toLowerCase().includes(q);
        for (const [key, label] of CATEGORIES) {
          const items = pool.filter((tp) => tp.category === key && hit(tp, label));
          if (!items.length) continue;
          const box = h('div.skill-group');
          box.appendChild(h('div.skill-group-title', null, h('span', { text: label })));
          const grid = h('div.auto-templates');
          items.forEach((tp, i) => grid.appendChild(templateCard(tp, i, servers, rerender)));
          box.appendChild(grid);
          groups.appendChild(box);
        }
        if (!groups.childElementCount) {
          groups.appendChild(h('div.setting-desc', { text: tr('没有匹配的连接器。可以点上面的「自定义连接器」手动添加。') }));
        }
      };
      paint('');
      search.addEventListener('input', () => paint(search.value));
      const tpl = h('div.skill-group');
      tpl.appendChild(h('div.skill-group-title', null, h('span', { text: tr('连接器目录') }), h('span.setting-desc', { text: tr('点一下即可添加') })));
      tpl.appendChild(search);
      tpl.appendChild(groups);
      s.appendChild(tpl);
    }
    root.appendChild(s);
  }

  /** Regenerate config.toml and ask the engine to re-read it; new turns pick it up. */
  async function reloadNow(rerender) {
    try {
      const res = await api.mcp.reload();
      statusCache = null;
      toast(tr('已重新加载 MCP：{0} 个连接器。新会话会使用最新配置。', [res.servers.length]));
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
    rerender();
  }

  const NODE_COMMAND = /^(npx|node|npm)(\.cmd|\.exe)?$/i;
  const needsNode = (sv) => Boolean(sv && sv.enabled && sv.transport === 'stdio' && NODE_COMMAND.test(String(sv.command || '').split(/[\\/]/).pop()));

  let runtimeBanner = null;
  let runtimeProgressSeen = false;

  api.on.mcpRuntimeProgress((p) => {
    runtimeProgressSeen = true;
    const el = runtimeBanner;
    if (!el || !el.isConnected) return;
    let text = tr('正在准备连接器的运行环境…');
    if (p && p.stage === 'download') {
      const pct = p.total ? Math.min(99, Math.floor((p.received / p.total) * 100)) : null;
      text = pct === null ? tr('正在下载运行环境（只在第一次需要）…') : tr('正在下载运行环境（只在第一次需要）… {0}%', [pct]);
    } else if (p && p.stage === 'extract') {
      text = tr('正在安装运行环境…');
    }
    el.hidden = false;
    el.classList.remove('err');
    el.textContent = text;
  });

  function prepareRuntime(banner, rerender) {
    runtimeProgressSeen = false;
    api.mcp.prepare().then((res) => {
      if (runtimeBanner !== banner) return;
      if (res && res.error) {
        banner.hidden = false;
        banner.classList.add('err');
        banner.textContent = tr('运行环境没有准备好（{0}）。请检查网络后点「刷新状态」重试', [res.error]);
        return;
      }
      banner.hidden = true;
      // Something was just installed: the status the page already read is stale.
      if (runtimeProgressSeen) {
        statusCache = null;
        rerender();
      }
    }).catch(() => {});
  }

  async function loadStatus() {
    if (!statusCache) statusCache = api.mcp.status().catch(() => []);
    return statusCache;
  }

  async function persist(list) {
    const settings = await api.mcp.save(list);
    statusCache = null;
    return settings;
  }

  /** Re-read the visible rows after a startup notification or an OAuth completion. */
  function refreshActiveRows() {
    statusCache = null;
    clearTimeout(statusRefreshTimer);
    statusRefreshTimer = setTimeout(() => {
      loadStatus().then((list) => {
        for (const [name, row] of activeRows) {
          const st = list.find((x) => x.name === name);
          if (st) row.setStatus(st);
        }
      }).catch(() => {});
    }, 350);
  }

  // Startup changes arrive while the page is open; updating the badge in place
  // avoids a full reload of every server just because one of them reconnected.
  api.on.mcpStartupStatus((p) => {
    if (!p || !p.name) return;
    const row = activeRows.get(p.name);
    if (row) row.setStartup(p);
    statusCache = null;
  });

  // The browser finished the OAuth flow. `loginId` is optional on older
  // app-servers, so matching by server name is the safe common denominator.
  api.on.mcpOauthCompleted((p) => {
    if (!p || !p.name) return;
    pendingOauth.delete(p.name);
    statusCache = null;
    if (p.success) {
      toast(tr('「{0}」已登录', [p.name]));
      refreshActiveRows();
    } else {
      toast(p.error || tr('登录没有完成'), { kind: 'error' });
      refreshActiveRows();
    }
  });

  /** One catalog card: icon, name, one-liner, and the capabilities it unlocks. */
  function templateCard(tp, index, servers, rerender) {
    const needsConfig = Boolean(tp.needsSetup || tp.needsToken);
    const body = h('span.tpl-body', null,
      h('span.tpl-head', null,
        h('span.setting-label', { text: tp.title }),
      (tp.badge || needsConfig) ? h('span.badge', { text: tp.badge || tr('需要配置') }) : null),
      h('span.setting-desc', { text: tp.desc }),
      tp.bullets && tp.bullets.length
        ? h('span.tpl-bullets', null, tp.bullets.map((b) => h('i', { text: b })))
        : null);
    return h('button.auto-template', {
      type: 'button',
      style: `animation-delay:${index * 40}ms`,
      onclick: () => addTemplate(tp, servers, rerender)
    }, h('span.skill-icon', { html: icon(tp.icon) }), body);
  }

  async function addTemplate(tp, servers, rerender) {
    if (tp.oneClick === 'wecom') return connectWecom(rerender);
    const server = {
      name: tp.name, title: tp.title, zone: connectorZone(tp), transport: tp.transport,
      command: tp.command || '', args: [...(tp.args || [])], env: { ...(tp.env || {}) },
      headers: { ...(tp.headers || {}) }, url: tp.url || '', bearerToken: '', enabled: true,
      ...(tp.builtin ? { builtin: tp.builtin } : {}),
      ...(tp.approvalMode ? { approvalMode: tp.approvalMode } : {}),
      ...(tp.startupTimeoutSec ? { startupTimeoutSec: tp.startupTimeoutSec } : {}),
      ...(tp.toolTimeoutSec ? { toolTimeoutSec: tp.toolTimeoutSec } : {})
    };
    if (tp.needsToken || tp.needsSetup) {
      // Credentials first: a server added without them only shows "连接失败".
      // The steps stay on the editor page; a toast is gone before anyone has read it.
      if (tp.setup && !tp.guide) toast(tp.setup, { timeout: 9000 });
      edit(server, rerender, tp.guide, true);
      return;
    }
    if (needsNode(server)) toast(tr("正在添加「{0}」，第一次会先准备运行环境，可能要一两分钟…", [tp.title]), { timeout: 6000 });
    try {
      await persist([...servers, server]);
      toast(tp.intro || (needsNode(server) ? tr("已添加「{0}」，首次使用时会自动下载", [tp.title]) : tr('已添加「{0}」', [tp.title])),
        { timeout: tp.intro ? 10000 : undefined });
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
    // The connector is saved even when the runtime could not be prepared.
    rerender();
  }

  /**
   * Import one or more servers from the JSON other clients export. The parse
   * happens in the main process (mcp/import.cjs); this function only previews
   * the result, resolves name collisions, and saves.
   */
  async function importConfig(rerender) {
    const ta = h('textarea.text-input.connector-import-text', {
      rows: '9',
      spellcheck: 'false',
      placeholder: '{\n  "mcpServers": {\n    "my-server": { "command": "npx", "args": ["-y", "some-mcp"] }\n  }\n}'
    });
    const box = h('div.connector-import', null,
      h('div.setting-desc', { text: tr('粘贴 Claude Desktop、Claude Code、Cursor 或 VS Code 的 MCP 配置。支持一次导入多个连接器。') }),
      ta);
    const parsedOk = await dialog({ title: tr('从 JSON 导入'), content: box, confirmText: tr('解析'), cancelText: tr('取消') });
    if (!parsedOk) return;
    let parsed;
    try {
      parsed = await api.mcp.importConfig(ta.value);
    } catch (err) {
      toast(err.message, { kind: 'error' });
      return;
    }
    if (!parsed || !parsed.servers || !parsed.servers.length) {
      const why = parsed && parsed.errors && parsed.errors.length ? parsed.errors.join('、') : tr('没有找到 MCP 配置');
      toast(tr('没有可导入的连接器：{0}', [why]), { kind: 'warn' });
      return;
    }
    const preview = h('div.connector-import-list');
    for (const sv of parsed.servers) {
      preview.appendChild(h('div.connector-import-row', null,
        h('span.connector-tool-name', { text: sv.name }),
        h('span.connector-tool-desc', {
          text: sv.transport === 'stdio' ? [sv.command, ...(sv.args || [])].join(' ') : `${sv.transport.toUpperCase()} ${sv.url}`
        })));
    }
    if (parsed.errors && parsed.errors.length) {
      preview.appendChild(h('div.setting-desc', { text: tr('跳过：{0}', [parsed.errors.join('、')]) }));
    }
    const confirmed = await dialog({
      title: tr('导入 {0} 个连接器？', [parsed.servers.length]),
      content: preview,
      confirmText: tr('添加')
    });
    if (!confirmed) return;
    const settings = await api.getSettings();
    const merged = [...(settings.mcpServers || [])];
    for (const sv of parsed.servers) {
      let name = sv.name;
      let n = 2;
      while (merged.some((x) => x.name === name)) name = `${sv.name}_${n++}`;
      merged.push({ ...sv, name });
    }
    try {
      await persist(merged);
      toast(tr('已导入 {0} 个连接器，新会话中生效', [parsed.servers.length]));
      rerender();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  function edit(server, rerender, guide, isNew = false) {
    const tp = guide || (catalog.find((x) => x.name === server.name) || {}).guide || null;
    editing = { ...JSON.parse(JSON.stringify(server)), originalName: isNew ? null : server.name || null, guide: tp };
    rerender();
  }

  /**
   * 企业微信, one click: CoCode fetches WeCom's official CLI, shows its QR code,
   * and the phone scan creates and authorizes a bot. Nothing to copy or paste.
   */
  async function connectWecom(rerender) {
    const qr = h('img.wecom-qr', { alt: tr('企业微信二维码'), hidden: true });
    const status = h('div.wecom-status', { text: tr('正在准备…') });
    const note = h('div.setting-desc', { text: tr('用手机企业微信「扫一扫」。扫码后会在你的企业里自动创建一个机器人，代表你使用日程、会议、文档、表格、待办等能力；发消息、改文档这类操作默认每次先问你。') });
    const box = h('div.wecom-connect', null, h('div.wecom-qr-frame', null, qr, status), note);
    const offQr = api.on.wecomQr((p) => {
      qr.src = p.dataUrl;
      qr.hidden = false;
      status.textContent = tr('请用手机企业微信扫码（5 分钟内有效）');
    });
    const offProgress = api.on.wecomProgress((p) => {
      status.textContent = p && p.stage === 'extract' ? tr('正在安装企业微信组件…') : tr('正在下载企业微信组件（只需一次）…');
    });
    let result = null;
    const job = api.mcp.wecomConnect().then(
      () => {
        result = 'ok';
        qr.hidden = true;
        status.textContent = tr('已连接 ✓');
        const done = box.closest('.dialog');
        const btn = done && done.querySelector('.btn.primary');
        setTimeout(() => btn && btn.click(), 700);
      },
      (err) => {
        result = 'error';
        qr.hidden = true;
        status.classList.add('err');
        status.textContent = err.message;
      }
    );
    await dialog({ title: tr('连接企业微信'), content: box, confirmText: tr('完成'), cancelText: tr('取消') });
    if (!result) api.mcp.wecomCancel().catch(() => {});
    await job.catch(() => {});
    offQr();
    offProgress();
    statusCache = null;
    if (result === 'ok') toast(tr('企业微信已连接，新会话里就能用'));
    rerender();
  }

  /* Tools whose names read like they change something. Deliberately broad: a
     false positive costs one extra confirmation, a false negative loses data. */
  const WRITE_TOOL = /(create|update|delete|remove|send|write|upload|move|rename|set_|insert|patch|batch|import|clear|archive|grant|revoke|approve|submit|publish|share)/i;
  const WRITE_DESC = /(删除|发送|写入|创建|修改|更新|上传|分享|清空)/;

  function isWriteTool(tool) {
    return WRITE_TOOL.test(tool.name || '') || WRITE_DESC.test(tool.description || '');
  }

  function fmtExpiry(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function serverRow(sv, servers, rerender) {
    const wrap = h('div.connector-item');
    const row = h('div.skill-row', { class: sv.enabled ? '' : 'off' });
    row.appendChild(h('div.skill-icon', { html: icon('plug') }));
    const label = h('div.setting-label', { text: sv.title || sv.name });
    const badge = h('span.badge', { text: sv.enabled ? tr('检查中…') : tr('已关闭') });
    label.appendChild(document.createTextNode(' '));
    label.appendChild(badge);
    const desc = h('div.setting-desc', { text: describe(sv) });
    row.appendChild(h('div.skill-text', null, label, desc));

    const panel = h('div.connector-tools', { hidden: true });
    let lastStatus = null;
    let expanded = false;

    const actions = h('div.skill-actions');
    actions.appendChild(h('button.mini-btn', {
      type: 'button',
      title: tr('工具与权限'),
      html: icon('shield'),
      onclick: () => {
        expanded = !expanded;
        panel.hidden = !expanded;
        if (expanded) paintTools();
      }
    }));
    if (sv.builtin === 'wecom') {
      actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('重新扫码'), html: icon('refresh'), onclick: () => connectWecom(rerender) }));
    } else {
      actions.appendChild(h('button.mini-btn', { type: 'button', title: tr('编辑'), html: icon('pencil'), onclick: () => edit(sv, rerender) }));
    }
    actions.appendChild(h('button.mini-btn', {
      type: 'button',
      title: tr('删除'),
      html: icon('trash'),
      onclick: async () => {
        const builtin = sv.builtin === 'wecom';
        if (!(await dialog({
          title: tr("删除连接器「{0}」？", [sv.title || sv.name]),
          body: builtin ? tr('CoCode 会删掉保存在本机的授权。企业微信里的机器人不受影响，可以在企业微信「工作台 › 智能机器人」里删除。') : undefined,
          confirmText: tr('删除'),
          danger: true
        }))) return;
        const job = builtin ? api.mcp.wecomDisconnect() : persist(servers.filter((x) => x.name !== sv.name));
        await job.catch((err) => toast(err.message, { kind: 'error' }));
        statusCache = null;
        rerender();
      }
    }));
    actions.appendChild(window.Settings.toggle(sv.enabled, async (on) => {
      row.classList.toggle('off', !on);
      try {
        await persist(servers.map((x) => (x.name === sv.name ? { ...x, enabled: on } : x)));
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      rerender();
    }));
    row.appendChild(actions);
    wrap.appendChild(row);
    wrap.appendChild(panel);

    /** Patch this server and keep the in-memory copy in step with the result. */
    async function patch(patchObj, { refresh = true } = {}) {
      const merged = servers.map((x) => (x.name === sv.name ? { ...x, ...patchObj } : x));
      await persist(merged);
      Object.assign(sv, patchObj);
      if (refresh) rerender();
    }

    function toolEnabled(name) {
      if (sv.allToolsOff) return false;
      if (!Array.isArray(sv.enabledTools) || !sv.enabledTools.length) return true;
      return sv.enabledTools.includes(name);
    }

    function paintTools() {
      panel.innerHTML = '';
      const tools = (lastStatus && lastStatus.tools) || [];
      const resources = (lastStatus && lastStatus.resources) || [];
      const templates = (lastStatus && lastStatus.resourceTemplates) || [];
      const info = lastStatus && lastStatus.server;
      const head = h('div.connector-tools-head', null,
        h('span.setting-label', { text: tr('工具与权限') }),
        info ? h('span.setting-desc', {
          text: [info.name || sv.name, info.version ? `v${info.version}` : '', lastStatus.auth === 'oauth' ? tr('已登录') : ''].filter(Boolean).join(' · ')
        }) : null,
        h('span.setting-desc', {
          text: tools.length ? tr('共 {0} 个工具，取消勾选后智能体就看不到它', [tools.length]) : tr('还没有连上，先点「测试连接」')
        }));
      panel.appendChild(head);

      // Approval policy: the one switch that matters before anything else.
      const approval = h('label.connector-approval', null,
        h('span', { text: tr('写操作需要我确认') }),
        window.Settings.toggle(sv.approvalMode === 'writes' || sv.approvalMode === 'approve', async (on) => {
          try {
            await patch({ approvalMode: on ? 'writes' : '' });
            toast(on ? tr('已开启：改数据的工具每次都会先问你') : tr('已关闭：写操作不再单独确认'));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          }
        }));
      panel.appendChild(approval);
      panel.appendChild(h('div.setting-desc', { text: tr('写操作确认和自选工具列表适用于 Codex 通道；跨通道限制请使用服务端只读权限。') }));

      const allOn = h('button.btn.small', { type: 'button', text: tr('全部开启') });
      const allOff = h('button.btn.small', { type: 'button', text: tr('全部关闭') });
      panel.appendChild(h('div.connector-tools-filter', null, allOn, allOff,
        sv.allToolsOff ? h('span.setting-desc', { text: tr('工具已全部关闭') }) : null));
      for (const [button, off] of [[allOn, false], [allOff, true]]) {
        button.addEventListener('click', async () => {
          allOn.disabled = allOff.disabled = true;
          try {
            await patch({ enabledTools: [], allToolsOff: off }, { refresh: false });
            paintTools();
            if (!off) refreshActiveRows();
            toast(tr('工具设置已更新，新会话中生效'));
          } catch (err) {
            toast(err.message, { kind: 'error' });
          } finally {
            allOn.disabled = allOff.disabled = false;
          }
        });
      }
      if (tools.length) {
        const search = h('input.text-input.connector-tool-search', { type: 'text', placeholder: tr('搜索工具…'), spellcheck: 'false' });
        const onlyWrite = h('input', { type: 'checkbox' });
        panel.appendChild(h('div.connector-tools-filter', null, search,
          h('label.connector-tool-filter', null, onlyWrite, h('span', { text: tr('只看写操作') }))));
        const list = h('div.connector-tools-list');
        panel.appendChild(list);
        let showAll = false;
        const paintList = () => {
          list.innerHTML = '';
          const q = search.value.trim().toLowerCase();
          let visible = tools.filter((tool) => {
            if (onlyWrite.checked && !isWriteTool(tool)) return false;
            if (!q) return true;
            return `${tool.name} ${tool.title || ''} ${tool.description || ''}`.toLowerCase().includes(q);
          });
          const total = visible.length;
          // A server can expose 100+ tools (GitHub). Rendering every row pushes
          // the rest of the panel off-screen; search and "show more" keep it usable.
          if (!showAll && visible.length > 30) visible = visible.slice(0, 30);
          for (const tool of visible) {
            const write = isWriteTool(tool);
            const box = h('input', { type: 'checkbox', checked: toolEnabled(tool.name) });
            box.addEventListener('change', async () => {
            const keep = new Set(sv.allToolsOff ? [] : sv.enabledTools?.length ? sv.enabledTools : tools.map((t) => t.name));
            if (box.checked) keep.add(tool.name);
            else keep.delete(tool.name);
              try {
              await patch({ enabledTools: [...keep], allToolsOff: !keep.size }, { refresh: false });
              if (!keep.size) paintTools();
              } catch (err) {
                box.checked = !box.checked;
                toast(err.message, { kind: 'error' });
              }
            });
            list.appendChild(h('label.connector-tool', null, box,
              h('span.connector-tool-name', { text: tool.name }),
              write ? h('span.tool-tag.write', { text: tr('写') }) : null,
              tool.description ? h('span.connector-tool-desc', { text: tool.description }) : null));
          }
          if (!total) list.appendChild(h('div.setting-desc', { text: tr('没有匹配的工具') }));
          if (total > visible.length) {
            list.appendChild(h('button.connector-more', {
              type: 'button',
              text: tr('显示其余 {0} 个工具', [total - visible.length]),
              onclick: () => { showAll = true; paintList(); }
            }));
          }
        };
        search.addEventListener('input', () => { showAll = false; paintList(); });
        onlyWrite.addEventListener('change', () => { showAll = false; paintList(); });
        paintList();
      }

      if (resources.length || templates.length) {
        const box = h('div.connector-resources', null,
          h('div.connector-tools-head', null,
            h('span.setting-label', { text: tr('资源') }),
            h('span.setting-desc', { text: tr('共 {0} 个资源', [resources.length + templates.length]) })));
        for (const res of resources.slice(0, 20)) {
          box.appendChild(h('div.connector-resource', null,
            h('span.connector-tool-name', { text: res.name || res.uri }),
            h('span.connector-tool-desc', { text: res.uri })));
        }
        for (const tpl of templates.slice(0, 10)) {
          box.appendChild(h('div.connector-resource', null,
            h('span.connector-tool-name', { text: tpl.name || tr('资源模板') }),
            h('span.connector-tool-desc', { text: tpl.uriTemplate })));
        }
        panel.appendChild(box);
      }

      const foot = h('div.connector-tools-foot');
      const needsLogin = Boolean(lastStatus
        && sv.transport !== 'stdio'
        && (lastStatus.needsLogin || lastStatus.auth === 'notLoggedIn' || lastStatus.status === 'authenticationRequired'));
      if (needsLogin) {
        const waiting = pendingOauth.has(sv.name);
        const loginBtn = h('button.btn.small.primary', {
          type: 'button',
          text: waiting ? tr('等待浏览器授权…') : tr('用浏览器登录'),
          onclick: async () => {
            loginBtn.disabled = true;
            loginBtn.textContent = tr('正在打开浏览器…');
            try {
              const res = await api.mcp.oauthLogin({ name: sv.name, scopes: sv.scopes || [] });
              pendingOauth.set(sv.name, res.loginId || true);
              loginBtn.textContent = tr('等待浏览器授权…');
              if (res.opened === false && res.authorizationUrl) {
                toast(tr('没能自动打开浏览器，请手动打开：{0}', [res.authorizationUrl]), { timeout: 15000 });
              } else {
                toast(tr('已打开浏览器，完成授权后这里会自动更新'), { timeout: 8000 });
              }
              // Older app-servers omit loginId, so a missed notification is
              // recovered by re-reading the status after the user has had time.
              setTimeout(() => { if (pendingOauth.has(sv.name)) refreshActiveRows(); }, 10000);
            } catch (err) {
              toast(err.message, { kind: 'error' });
              loginBtn.disabled = false;
              loginBtn.textContent = tr('用浏览器登录');
            }
          }
        });
        foot.appendChild(loginBtn);
      }
      foot.appendChild(h('button.btn.small', {
        type: 'button',
        text: tr('测试连接'),
        onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          btn.textContent = tr('连接中…');
          try {
            const st = await api.mcp.test(sv.name);
            lastStatus = st;
            if (!st) toast(tr('引擎没有返回这个连接器的状态，可能还在启动'), { kind: 'warn' });
            else if (st.needsLogin) toast(tr('连上了，但需要登录'), { kind: 'warn' });
            else if (st.tools.length) toast(tr('连上了，{0} 个工具可用', [st.tools.length]));
            else toast(st.error || tr('没有拿到工具列表'), { kind: 'error' });
            rerender();
          } catch (err) {
            toast(err.message, { kind: 'error' });
          } finally {
            btn.disabled = false;
            btn.textContent = tr('测试连接');
          }
        }
      }));
      if (sv.name === 'feishu') {
        foot.appendChild(h('button.btn.small', {
          type: 'button',
          text: sv.oauth ? tr('重新授权') : tr('用浏览器授权'),
          onclick: async () => {
            const id = (sv.oauth && sv.oauth.clientId) || appIdFromArgs(sv);
            const secret = (sv.oauth && sv.oauth.clientSecret) || '';
            if (!id || !secret) {
              toast(tr('先在「编辑」里填好 App ID 和 App Secret，再来授权'));
              return;
            }
            try {
              const res = await api.mcp.oauth({ provider: 'feishu', clientId: id, clientSecret: secret });
              await patch({
                oauth: {
                  provider: 'feishu',
                  clientId: id,
                  clientSecret: secret,
                  accessToken: res.accessToken,
                  refreshToken: res.refreshToken,
                  expiresAt: Date.now() + (res.expiresIn || 7200) * 1000
                }
              });
              toast(tr('已授权，{0} 前有效', [fmtExpiry(Date.now() + (res.expiresIn || 7200) * 1000)]));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }));
      }
      if (sv.oauth && sv.oauth.refreshToken) {
        foot.appendChild(h('button.btn.small', {
          type: 'button',
          text: tr('刷新授权'),
          onclick: async () => {
            try {
              const res = await api.mcp.oauthRefresh({
                provider: sv.oauth.provider,
                clientId: sv.oauth.clientId,
                clientSecret: sv.oauth.clientSecret,
                refreshToken: sv.oauth.refreshToken
              });
              await patch({
                oauth: {
                  ...sv.oauth,
                  accessToken: res.accessToken,
                  refreshToken: res.refreshToken || sv.oauth.refreshToken,
                  expiresAt: Date.now() + (res.expiresIn || 7200) * 1000
                }
              });
              toast(tr('授权已刷新'));
            } catch (err) {
              toast(err.message, { kind: 'error' });
            }
          }
        }));
      }
      if (sv.oauth) {
        foot.appendChild(h('span.setting-desc', { text: tr('用户身份授权，{0} 过期', [fmtExpiry(sv.oauth.expiresAt)]) }));
      }
      panel.appendChild(foot);
    }

    return {
      el: wrap,
      server: sv,
      setStatus(st) {
        // Once the engine reports a stored OAuth login, the "waiting for the
        // browser" state is over even if the completion notification was missed.
        if (st && st.auth === 'oauth') pendingOauth.delete(sv.name);
        lastStatus = st;
        if (expanded) paintTools();
        if (!sv.enabled) return;
        if (!st) {
          badge.textContent = tr('新会话中生效');
          return;
        }
        // "Not logged in" is a normal state, not a crash: say so before the
        // generic failed/connected branch so the row can point at the login button.
        if (st.needsLogin || st.auth === 'notLoggedIn' || st.status === 'authenticationRequired') {
          badge.className = 'badge err';
          badge.textContent = tr('需要登录');
          desc.textContent = st.hint || tr('点开「工具与权限」用浏览器登录');
          desc.title = st.error || '';
          return;
        }
        const [kind, text] = STATUS[st.status] || ['', st.error ? tr('连接失败') : tr('可用')];
        const failed = st.error && !st.tools.length;
        badge.className = `badge ${failed ? 'err' : kind || (st.tools.length ? 'ok' : '')}`;
        badge.textContent = failed ? tr('连接失败') : st.tools.length ? tr("{0} · {1} 个工具", [text === tr('未启动') ? tr('可用') : text, st.tools.length]) : text;
        if (failed) {
          // The reason the user can act on first; the engine's own words on hover.
          desc.textContent = st.hint || st.error;
          desc.title = st.hint ? st.error : '';
        } else if (st.tools.length || (st.resources || []).length) {
          badge.title = [
            ...st.tools.map((t) => t.title || t.name),
            ...(st.resources || []).map((r) => r.name || r.uri)
          ].join('、');
        }
      },
      /** Live `mcpServer/startupStatus/updated`: a badge change without a full reload. */
      setStartup(p) {
        if (!sv.enabled || !p) return;
        if (p.status === 'starting') {
          badge.className = 'badge';
          badge.textContent = tr('连接中…');
          return;
        }
        if (p.status === 'ready') {
          badge.className = 'badge ok';
          badge.textContent = tr('已连接');
          return;
        }
        if (p.status === 'failed') {
          badge.className = 'badge err';
          badge.textContent = p.failureReason === 'reauthenticationRequired' ? tr('需要重新登录') : tr('连接失败');
          if (p.error) {
            desc.textContent = p.error;
            desc.title = p.error;
          }
          // A failure notification carries the actionable reason; re-read the
          // status so the row also gets the matching hint and auth state.
          refreshActiveRows();
          return;
        }
        if (p.status === 'cancelled') {
          badge.className = 'badge';
          badge.textContent = tr('已取消');
        }
      }
    };
  }

  /**
   * The second line of a connector row. Remote addresses often carry their
   * credential in the query string (钉钉 ?key=, 企业微信 webhook key): never on screen.
   */
  function describe(sv) {
    if (sv.builtin === 'wecom') return tr('官方开放能力 · 扫码授权');
    if (sv.builtin === 'sqlite') return tr('CoCode 内置 · {0}', [(sv.args || [])[0] || '']);
    if (sv.transport !== 'stdio') return maskUrl(sv.url);
    return [sv.command, ...(sv.args || [])].join(' ');
  }

  function maskUrl(url) {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname.length > 24 ? `${u.pathname.slice(0, 18)}…` : u.pathname}${u.search ? '?…' : ''}`;
    } catch (_) {
      return String(url || '');
    }
  }

  /**
   * Every platform offers "copy JSON config" next to the URL. Accept either: a
   * pasted `{ "mcpServers": { "x": { "url": …, "headers": … } } }` (or the inner
   * object) is unpacked into the address and headers.
   */
  function parsePastedConfig(text) {
    const raw = String(text || '').trim();
    if (!raw.startsWith('{')) return null;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch (_) {
      return null;
    }
    const pick = (o) => (o && typeof o === 'object' && typeof (o.url || o.serverUrl) === 'string' ? o : null);
    let found = pick(obj);
    const nested = obj.mcpServers || obj.servers || obj;
    if (!found && nested && typeof nested === 'object') found = Object.values(nested).map(pick).find(Boolean) || null;
    if (!found) return null;
    const headers = {};
    for (const [k, v] of Object.entries(found.headers || {})) headers[k] = String(v);
    return { url: String(found.url || found.serverUrl), headers };
  }

  /** `--app-id cli_xxx` in the args is the app id, if the user typed it there. */
  function appIdFromArgs(sv) {
    const args = sv.args || [];
    const i = args.findIndex((a) => a === '--app-id' || a === '-a');
    return i >= 0 ? String(args[i + 1] || '') : '';
  }

  // ---- Editor --------------------------------------------------------------

  function renderEditor(root, ui) {
    const sv = editing;
    const back = () => {
      editing = null;
      render(root, ui);
    };
    const s = ui.section(sv.originalName ? tr("编辑「{0}」", [sv.title || sv.name]) : tr('添加连接器'));
    if (sv.guide) s.appendChild(guideCard(sv.guide));
    const form = h('div.auto-form');

    const title = h('input.text-input', { type: 'text', value: sv.title || '', placeholder: tr('例如：浏览器操作') });
    form.appendChild(field(tr('名称'), title));
    const name = h('input.text-input', { type: 'text', value: sv.name || '', placeholder: tr('英文标识，例如 my_tools'), disabled: Boolean(sv.originalName) });
    form.appendChild(field(tr('标识'), name, tr('只能包含英文字母、数字、下划线和短横线。')));
    const zone = h('select.text-input');
    for (const [key, label] of ZONES) zone.appendChild(h('option', { value: key, text: label, selected: connectorZone(sv) === key }));
    form.appendChild(field(tr('分区'), zone));

    const seg = h('div.segmented');
    const detail = h('div.auto-form');
    [['stdio', tr('本地命令')], ['http', tr('Streamable HTTP')], ['sse', tr('SSE（旧版）')]].forEach(([k, label]) => seg.appendChild(h('button', {
      type: 'button',
      text: label,
      class: sv.transport === k ? 'active' : '',
      onclick: () => {
        sv.transport = k;
        seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.textContent === label));
        drawDetail();
      }
    })));
    if (!sv.builtin) form.appendChild(field(tr('连接方式'), seg));
    form.appendChild(detail);

    let command;
    let args;
    let env;
    let url;
    let token;
    let headers;
    let dbFile;
    function drawDetail() {
      detail.innerHTML = '';
      if (sv.builtin === 'sqlite') {
        // Built into CoCode: the only thing to choose is the database file.
        dbFile = h('input.text-input', { type: 'text', value: /^</.test((sv.args || [])[0] || '') ? '' : (sv.args || [])[0] || '', placeholder: tr('例如：/Users/你的名字/Documents/学生成绩.db') });
        const pick = h('button.btn.small', {
          type: 'button',
          text: tr('选择文件…'),
          onclick: async () => {
            const p = await api.pickDatabase().catch(() => null);
            if (p) dbFile.value = p;
          }
        });
        detail.appendChild(field(tr('数据库文件'), h('div.inline-field', null, dbFile, pick), tr('CoCode 内置，无需安装其他软件。查询用只读方式打开；修改数据时默认先问你。')));
        return;
      }
      if (sv.builtin === 'youtube') {
        token = h('input.text-input', { type: 'password', autocomplete: 'off', value: sv.bearerToken });
        detail.appendChild(field(tr('YouTube Data API 密钥'), token, tr('请使用限制为 YouTube Data API v3 的 API 密钥。无需登录 YouTube。')));
        return;
      }
      if (sv.transport !== 'stdio') {
        url = h('input.text-input', { type: 'text', value: sv.url, placeholder: tr('https://… 或直接粘贴平台给的 JSON 配置') });
        token = h('input.text-input', { type: 'password', value: sv.bearerToken, placeholder: tr('没有可以留空') });
        headers = h('textarea.text-input', { rows: '2', placeholder: tr('Header-Name: 值，每行一个') });
        headers.value = Object.entries(sv.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
        detail.appendChild(field(tr('服务地址'), url, sv.transport === 'sse'
          ? tr('SSE 是旧版远程方式。Claude / opencode 引擎可直接使用；codex 引擎可能只支持 Streamable HTTP。')
          : tr('支持 Streamable HTTP 方式的 MCP 服务。平台给的是 JSON 配置也可以整段粘贴。')));
        detail.appendChild(field(tr('访问令牌'), token, tr('会以 Authorization: Bearer 的形式发送给这个地址。')));
        detail.appendChild(field(tr('请求头'), headers, tr('有的服务要求特殊的请求头（例如腾讯文档的 Authorization 不带 Bearer），填在这里。')));
      } else {
        command = h('input.text-input', { type: 'text', value: sv.command, placeholder: tr('例如：npx') });
        args = h('input.text-input', { type: 'text', value: joinArgs(sv.args), placeholder: tr('例如：-y @playwright/mcp@latest') });
        env = h('textarea.text-input', { rows: '3', placeholder: tr('KEY=VALUE，每行一个') });
        env.value = Object.entries(sv.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
        detail.appendChild(field(tr('命令'), command));
        detail.appendChild(field(tr('参数'), args, tr('用空格分隔；包含空格的参数请加引号。')));
        detail.appendChild(field(tr('环境变量'), env, tr('有些连接器需要在这里填写密钥。')));
      }
    }
    drawDetail();

    // Advanced knobs live in a collapsed block: most people never touch them,
    // but a slow npx start or a long-running batch tool needs the same controls
    // codex exposes in config.toml.
    const startupTimeout = h('input.text-input', { type: 'number', min: '1', max: '600', value: sv.startupTimeoutSec || '', placeholder: '30' });
    const toolTimeout = h('input.text-input', { type: 'number', min: '1', max: '3600', value: sv.toolTimeoutSec || '', placeholder: tr('留空使用引擎默认值') });
    const parallelCalls = h('input', { type: 'checkbox', checked: sv.supportsParallelToolCalls === true });
    const oauthScopes = h('input.text-input', { type: 'text', value: (sv.scopes || []).join(', '), placeholder: tr('例如：read, write') });
    const advanced = h('details.connector-advanced', null,
      h('summary', { text: tr('高级设置') }),
      field(tr('启动超时（秒）'), startupTimeout, tr('连接器启动慢时调大；默认 30 秒，npx 首次安装最多 120 秒。')),
      field(tr('工具超时（秒）'), toolTimeout, tr('单次工具调用最长等待时间，留空使用引擎默认值。')),
      field(tr('OAuth 权限范围'), oauthScopes, tr('浏览器登录时申请的权限，用逗号分隔；留空由服务端决定。')),
      h('label.connector-check', null, parallelCalls, h('span', { text: tr('允许并行调用工具') })));
    form.appendChild(advanced);

    const error = h('div.form-error', { hidden: true });
    form.appendChild(error);
    const fail = (msg) => {
      error.hidden = false;
      error.textContent = msg;
    };
    const save = h('button.btn.primary', {
      type: 'button',
      text: tr('保存'),
      onclick: async () => {
        const startupText = startupTimeout.value.trim();
        const toolText = toolTimeout.value.trim();
        const startupSec = Number(startupText);
        const toolSec = Number(toolText);
        if (startupText && (!Number.isFinite(startupSec) || startupSec < 1 || startupSec > 600)) return fail(tr('启动超时请填写 1–600 秒'));
        if (toolText && (!Number.isFinite(toolSec) || toolSec < 1 || toolSec > 3600)) return fail(tr('工具超时请填写 1–3600 秒'));
        const scopeList = oauthScopes.value.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 40);
        // Carried over, not rebuilt: the editor only owns the connection fields.
        const next = {
          name: name.value.trim(),
          title: title.value.trim(),
          zone: zone.value,
          transport: sv.transport,
          enabled: sv.enabled !== false,
          command: '', args: [], env: {}, headers: {}, url: '', bearerToken: '',
          enabledTools: sv.enabledTools || [],
          allToolsOff: sv.allToolsOff === true,
          approvalMode: sv.approvalMode || '',
          ...(startupText ? { startupTimeoutSec: Math.round(startupSec) } : {}),
          ...(toolText ? { toolTimeoutSec: Math.round(toolSec) } : {}),
          ...(parallelCalls.checked ? { supportsParallelToolCalls: true } : {}),
          ...(scopeList.length ? { scopes: scopeList } : {}),
          ...(sv.oauth ? { oauth: sv.oauth } : {}),
          ...(sv.builtin ? { builtin: sv.builtin } : {})
        };
        if (!/^[\w-]{1,40}$/.test(next.name)) return fail(tr('标识只能包含英文字母、数字、下划线和短横线'));
        if (sv.builtin === 'sqlite') {
          const file = dbFile.value.trim().replace(/^["']|["']$/g, '');
          if (!file) return fail(tr('请选择数据库文件'));
          next.transport = 'stdio';
          next.command = 'cocode-sqlite';
          next.args = [file];
        } else if (sv.builtin === 'youtube') {
          next.transport = 'stdio';
          next.command = 'cocode-youtube';
          next.bearerToken = token.value.trim();
          if (!next.bearerToken) return fail(tr('请填写 YouTube Data API 密钥'));
        } else if (next.transport !== 'stdio') {
          next.url = url.value.trim();
          next.bearerToken = token.value.trim();
          for (const line of headers.value.split('\n')) {
            const m = /^\s*([A-Za-z0-9-]{1,64})\s*:\s*(.*)$/.exec(line);
            if (m) next.headers[m[1]] = m[2].trim();
            else if (line.trim()) return fail(tr("无法识别的请求头：{0}", [line.trim()]));
          }
          const pasted = parsePastedConfig(next.url);
          if (pasted) {
            next.url = pasted.url;
            Object.assign(next.headers, pasted.headers);
          }
          if (!/^https?:\/\//i.test(next.url)) return fail(tr('请填写以 http:// 或 https:// 开头的地址'));
          const preset = catalog.find((tp) => tp.name === next.name && tp.url === next.url);
          if (preset?.requiresBearer && !next.bearerToken) return fail(tr('这个连接器需要访问令牌，请按上方说明填写。'));
          const empty = Object.entries(next.headers).find(([, v]) => !v);
          if (empty) return fail(tr('请求头 {0} 还没有填值', [empty[0]]));
        } else {
          next.command = command.value.trim();
          next.args = splitArgs(args.value);
          if (!next.command) return fail(tr('请填写命令'));
          for (const line of env.value.split('\n')) {
            const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
            if (m) next.env[m[1]] = m[2].trim();
            else if (line.trim()) return fail(tr("无法识别的环境变量：{0}", [line.trim()]));
          }
          const blank = Object.entries(next.env).find(([, v]) => !v);
          if (blank) return fail(tr('环境变量 {0} 还没有填值', [blank[0]]));
          const placeholder = next.args.find((a) => /<[^<>]{1,40}>/.test(a));
          if (placeholder) return fail(tr('参数里的 {0} 还没有替换成真实内容', [placeholder]));
        }
        const settings = await api.getSettings();
        const list = settings.mcpServers || [];
        if (!sv.originalName && list.some((x) => x.name === next.name)) return fail(tr('已经有同名的连接器了'));
        const merged = sv.originalName ? list.map((x) => (x.name === sv.originalName ? next : x)) : [...list, next];
        save.disabled = true;
        try {
          await persist(merged);
          toast(tr('已保存，新会话中生效'));
          back();
        } catch (err) {
          fail(err.message);
          save.disabled = false;
        }
      }
    });
    form.appendChild(h('div.row', null, save, h('button.btn', { type: 'button', text: tr('取消'), onclick: back })));
    s.appendChild(form);
    root.appendChild(s);
  }

  function joinArgs(list) {
    return (list || []).map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ');
  }

  function splitArgs(text) {
    const out = [];
    const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(text))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
    return out;
  }

  /** Numbered setup steps shown above the form for as long as the user is filling it in. */
  function guideCard(guide) {
    const list = h('ol.connector-guide-steps');
    for (const step of guide.steps || []) list.appendChild(h('li', { text: step }));
    return h('div.connector-guide', null,
      h('div.connector-guide-title', null, h('span', { html: icon('book') }), h('span', { text: tr('怎么获取') })),
      list,
      guide.link
        ? h('button.btn.small', { type: 'button', html: tr('{0}<span>{1}</span>', [icon('globe'), esc(guide.link.text)]), onclick: () => api.openExternal(guide.link.url).catch(() => {}) })
        : null);
  }

  function field(label, control, hint) {
    return h('div.field', null, h('span.field-label', { text: label }), control, hint ? h('span.field-hint', { text: hint }) : null);
  }

  window.Connectors = { render, reset: () => { editing = null; } };
})();
