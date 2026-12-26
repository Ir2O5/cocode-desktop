'use strict';

/*
 * First-run profile: occupation, interests and age group, plus a catalogue of
 * starter actions ranked against the profile. Used by the welcome wizard, the
 * welcome screen and as a short context line for the agent.
 */
(function () {
  const tr = window.I18N.t;
  const OCCUPATIONS = [
    { id: 'student', label: tr('学生'), icon: 'cap' },
    { id: 'teacher', label: tr('教师'), icon: 'book' },
    { id: 'office', label: tr('行政 / 文员'), icon: 'briefcase' },
    { id: 'developer', label: tr('程序员 / 开发者'), icon: 'code' },
    { id: 'researcher', label: tr('科研 / 学术'), icon: 'flask' },
    { id: 'marketing', label: tr('运营 / 市场'), icon: 'megaphone' },
    { id: 'finance', label: tr('财务 / 会计'), icon: 'coins' },
    { id: 'designer', label: tr('设计 / 创意'), icon: 'palette' },
    { id: 'manager', label: tr('管理者'), icon: 'users' },
    { id: 'other', label: tr('其他'), icon: 'sparkle' }
  ];

  const INTERESTS = [
    { id: 'writing', label: tr('写作与文案'), icon: 'pen' },
    { id: 'data', label: tr('数据分析'), icon: 'chart' },
    { id: 'presentation', label: tr('演示汇报'), icon: 'slides' },
    { id: 'coding', label: tr('编程开发'), icon: 'code' },
    { id: 'research', label: tr('资料调研'), icon: 'search' },
    { id: 'learning', label: tr('学习提升'), icon: 'bookOpen' },
    { id: 'automation', label: tr('效率自动化'), icon: 'bolt' },
    { id: 'organize', label: tr('文件整理'), icon: 'folder' },
    { id: 'language', label: tr('外语翻译'), icon: 'globe' },
    { id: 'design', label: tr('设计排版'), icon: 'layout' }
  ];

  const AGES = [
    { id: 'u18', label: tr('18 岁以下') },
    { id: '18-24', label: tr('18–24 岁') },
    { id: '25-34', label: tr('25–34 岁') },
    { id: '35-44', label: tr('35–44 岁') },
    { id: '45-54', label: tr('45–54 岁') },
    { id: '55+', label: tr('55 岁及以上') }
  ];

  // Starter actions. `tags` mix occupation and interest ids.
  const ACTIONS = [
    { id: 'pdf-summary', title: tr('总结一份 PDF'), desc: tr('提炼课件、论文或资料的要点'), prompt: tr('帮我读一下这个文件夹里的 PDF，总结出 5 条核心要点，并注明页码'), tags: ['student', 'researcher', 'teacher', 'office', 'research', 'learning'] },
    { id: 'lab-report', title: tr('写一份实验报告'), desc: tr('按标准结构生成 Word 文档'), prompt: tr('帮我写一份 1500 字左右的课程实验报告，结构包括实验目的、原理、步骤、结果与分析、结论，生成 Word 文档'), tags: ['student', 'writing', 'learning'] },
    { id: 'class-ppt', title: tr('做一份展示 PPT'), desc: tr('根据资料生成演示文稿和讲稿'), prompt: tr('根据这个文件夹里的资料，帮我做一份 10 页左右的汇报 PPT，并为每页写好讲稿备注'), tags: ['student', 'teacher', 'manager', 'marketing', 'presentation'] },
    { id: 'review-plan', title: tr('制定复习计划'), desc: tr('按考试时间排出每日计划表'), prompt: tr('我还有 3 周期末考试，帮我根据这个文件夹里的课程资料制定一份每日复习计划，生成 Excel 表格'), tags: ['student', 'learning', 'u18'] },
    { id: 'polish-en', title: tr('润色英文段落'), desc: tr('修改语法、提升表达并说明修改原因'), prompt: tr('帮我润色这段英文，修改语法错误并让表达更地道，用表格列出主要修改和原因：'), tags: ['student', 'researcher', 'language', 'writing'] },
    { id: 'lesson-plan', title: tr('生成教案'), desc: tr('含教学目标、重难点和课堂环节'), prompt: tr('帮我写一份 45 分钟的课堂教案，包括教学目标、重难点、教学环节和时间安排，生成 Word 文档。课题是：'), tags: ['teacher', 'writing'] },
    { id: 'quiz', title: tr('出一套练习题'), desc: tr('附答案与解析，可直接打印'), prompt: tr('根据这个文件夹里的教学资料出一套 20 道题的练习卷（选择、填空、简答），答案和解析放在最后，生成 Word 文档'), tags: ['teacher', 'student', 'learning'] },
    { id: 'grades', title: tr('统计成绩表'), desc: tr('平均分、分数段分布和排名'), prompt: tr('帮我分析这个成绩表：计算各科平均分、最高最低分、各分数段人数和总分排名，生成一份汇总 Excel'), tags: ['teacher', 'data', 'office'] },
    { id: 'meeting-notes', title: tr('整理会议纪要'), desc: tr('提取决议、待办和负责人'), prompt: tr('帮我把这份会议记录整理成会议纪要，列出讨论要点、决议和待办事项（负责人、截止时间），生成 Word 文档'), tags: ['office', 'manager', 'writing'] },
    { id: 'notice', title: tr('起草通知公告'), desc: tr('格式规范、语气得体'), prompt: tr('帮我起草一份通知，内容是：'), tags: ['office', 'manager', 'writing'] },
    { id: 'weekly', title: tr('写周报'), desc: tr('根据工作记录生成结构化周报'), prompt: tr('根据这个文件夹里本周的工作记录，帮我写一份周报：本周完成、进行中、问题与风险、下周计划'), tags: ['office', 'developer', 'marketing', 'manager', 'writing'] },
    { id: 'excel-clean', title: tr('整理一张表格'), desc: tr('去重、统一格式、补全缺失'), prompt: tr('帮我检查这个 Excel 表格的数据问题（重复、空值、格式不统一），整理后另存为新表格，并告诉我改了哪些地方'), tags: ['office', 'finance', 'data'] },
    { id: 'expense', title: tr('汇总报销 / 账单'), desc: tr('按类别和月份统计金额'), prompt: tr('帮我把这个文件夹里的账单或报销表汇总起来，按类别和月份统计金额，生成带汇总表的 Excel'), tags: ['finance', 'office', 'data'] },
    { id: 'data-report', title: tr('数据分析报告'), desc: tr('读表格、算指标、配图表、出结论'), prompt: tr('帮我分析这个文件夹里的数据表，找出关键趋势和异常，生成一份带图表的分析报告（PPT）'), tags: ['marketing', 'researcher', 'finance', 'manager', 'data', 'presentation'] },
    { id: 'competitor', title: tr('竞品分析'), desc: tr('整理对比维度并生成报告'), prompt: tr('帮我做一份竞品分析：根据我提供的资料，从功能、价格、目标用户、优劣势几个维度对比，生成 Word 报告。竞品是：'), tags: ['marketing', 'manager', 'research'] },
    { id: 'campaign', title: tr('活动策划方案'), desc: tr('目标、流程、预算和分工'), prompt: tr('帮我写一份活动策划方案，包括活动目标、时间流程、预算表和人员分工，活动主题是：'), tags: ['marketing', 'office', 'writing'] },
    { id: 'lit-review', title: tr('文献阅读笔记'), desc: tr('批量阅读论文并整理成综述表'), prompt: tr('帮我阅读这个文件夹里的论文 PDF，为每篇整理研究问题、方法、结论和不足，汇总成一张 Excel 对比表'), tags: ['researcher', 'student', 'research'] },
    { id: 'thesis-format', title: tr('论文排版'), desc: tr('统一标题层级、图表和参考文献格式'), prompt: tr('帮我把这份论文草稿整理成规范格式：统一标题层级、段落和参考文献格式，生成 Word 文档'), tags: ['researcher', 'student', 'writing', 'design'] },
    { id: 'explain-code', title: tr('解读一个代码项目'), desc: tr('梳理结构、入口和运行方式'), prompt: tr('帮我梳理这个项目：整体架构、关键模块、入口和运行方式，并指出可以改进的地方'), tags: ['developer', 'coding'] },
    { id: 'fix-bug', title: tr('定位并修复 bug'), desc: tr('复现、找根因、修改并验证'), prompt: tr('这个项目有个问题：（描述现象）。请复现问题、定位根因、修复并运行测试验证'), tags: ['developer', 'coding'] },
    { id: 'automation-script', title: tr('写一个自动化脚本'), desc: tr('把重复操作交给脚本完成'), prompt: tr('帮我写一个脚本，自动完成这件重复的工作：'), tags: ['developer', 'automation', 'office', 'finance', 'coding'] },
    { id: 'organize-files', title: tr('整理文件夹'), desc: tr('按类型或日期归档，可撤销'), prompt: tr('帮我把这个文件夹里的文件按类型分类整理，先给我看整理方案'), tags: ['organize', 'office', 'designer', 'other', '45-54', '55+'] },
    { id: 'batch-rename', title: tr('批量重命名'), desc: tr('按规则统一文件名'), prompt: tr('帮我把这个文件夹里的文件按"日期_主题_序号"的规则批量重命名，先给我看预览'), tags: ['organize', 'designer', 'automation'] },
    { id: 'portfolio', title: tr('作品集 PPT'), desc: tr('把作品和说明排成精美演示'), prompt: tr('用这个文件夹里的图片帮我做一份作品集 PPT，每页一件作品并配上简短说明'), tags: ['designer', 'presentation', 'design'] },
    { id: 'copywriting', title: tr('写一段文案'), desc: tr('多个风格版本供挑选'), prompt: tr('帮我写 3 个不同风格的宣传文案（正式、活泼、简洁），主题是：'), tags: ['marketing', 'designer', 'writing'] },
    { id: 'translate-doc', title: tr('翻译一份文档'), desc: tr('保留结构，输出双语对照'), prompt: tr('帮我把这个文件夹里的文档翻译成中文，输出中英对照的 Word 文档'), tags: ['language', 'researcher', 'student', 'office'] },
    { id: 'learn-topic', title: tr('讲懂一个知识点'), desc: tr('用例子和类比循序渐进地讲解'), prompt: tr('用通俗的例子和类比给我讲清楚这个知识点，最后出 3 道小题检验我是否理解：'), tags: ['learning', 'student', 'u18', 'other'] }
  ];

  const byId = (list, id) => list.find((x) => x.id === id);

  /** Rank starter actions for a profile. */
  function recommend(profile, count = 4) {
    const p = profile || {};
    const interests = new Set(p.interests || []);
    return ACTIONS
      .map((a, i) => {
        let score = 0;
        if (p.occupation && a.tags.includes(p.occupation)) score += 3;
        for (const t of a.tags) if (interests.has(t)) score += 2;
        if (p.ageGroup && a.tags.includes(p.ageGroup)) score += 1;
        return { a, score, i };
      })
      .sort((x, y) => y.score - x.score || x.i - y.i)
      .slice(0, count)
      .map((x) => x.a);
  }

  /** One-line context for the agent, or '' when the profile is empty. */
  function contextLine(profile) {
    if (!profile) return '';
    const parts = [];
    const occ = byId(OCCUPATIONS, profile.occupation);
    if (occ) parts.push(tr("职业：{0}", [occ.label]));
    const ints = (profile.interests || []).map((id) => byId(INTERESTS, id)).filter(Boolean).map((x) => x.label);
    if (ints.length) parts.push(tr("关注：{0}", [ints.join('、')]));
    const age = byId(AGES, profile.ageGroup);
    if (age) parts.push(tr("年龄段：{0}", [age.label]));
    return parts.length ? tr("关于用户（来自首次使用时的自我介绍，仅用于调整讲解深度和示例）：{0}。", [parts.join('；')]) : '';
  }

  window.Personas = { OCCUPATIONS, INTERESTS, AGES, ACTIONS, recommend, contextLine };
})();
