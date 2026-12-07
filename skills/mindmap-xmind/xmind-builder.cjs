'use strict';

/**
 * xmind-builder.cjs — Markdown 大纲转原生 XMind (.xmind) 导图生成器
 * 纯 JavaScript 编写，借助 office-runtime 内置的 jszip 打包，零外部依赖。
 *
 * 用法:
 *   office-node xmind-builder.cjs <大纲.md> [输出.xmind]
 */

const fs = require('fs');
const path = require('path');

// 优先从 office-runtime 中解析 jszip
function resolveJSZip() {
  const candidateDirs = [
    path.join(__dirname, '../../office-runtime'),
    path.join(__dirname, '../office-runtime'),
    path.join(__dirname, 'node_modules'),
    process.cwd()
  ];
  for (const dir of candidateDirs) {
    try {
      const p = require.resolve('jszip', { paths: [dir] });
      return require(p);
    } catch (_) {}
  }
  try {
    return require('jszip');
  } catch (err) {
    console.error('错误: 无法加载 jszip 模块，请使用 office-node 运行本脚本。');
    process.exit(1);
  }
}

const JSZip = resolveJSZip();

function generateId(prefix = 'topic') {
  return `${prefix}_${Math.random().toString(36).substring(2, 9)}_${Date.now().toString(36)}`;
}

/**
 * 解析 Markdown 大纲为层级树结构
 * 支持 #, ##, ###, #### 以及 - / * 无序列表
 */
function parseMarkdownToTree(mdText) {
  const lines = mdText.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim().length > 0);
  if (lines.length === 0) {
    return { title: '中心主题', children: [] };
  }

  const root = { id: generateId('root'), title: '中心主题', children: [] };
  // 维护当前层级栈: [ { level: 0, node: root }, ... ]
  const stack = [{ level: 0, node: root }];
  let rootFound = false;

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    const listMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/);

    let level = 0;
    let title = '';

    if (headingMatch) {
      const hLevel = headingMatch[1].length;
      title = headingMatch[2].trim();
      if (!rootFound && hLevel === 1) {
        root.title = title;
        rootFound = true;
        continue;
      }
      // H1 为 1 级（如果不是 root），H2 为 1 级分支，以此类推
      level = rootFound ? (hLevel - 1) : hLevel;
    } else if (listMatch) {
      const indent = listMatch[1].length;
      title = listMatch[2].trim();
      // 缩进按每 2 或 4 个空格升一级，从当前已有标题深度继续
      const baseLevel = stack.length > 1 ? stack[stack.length - 1].level : 1;
      const listDepth = Math.floor(indent / 2) + 1;
      level = Math.max(1, baseLevel + listDepth);
    } else {
      // 普通文本段落，作为当前最深节点的子内容
      title = line.trim();
      level = stack[stack.length - 1].level + 1;
    }

    if (!title) continue;

    const newNode = {
      id: generateId('node'),
      title,
      children: []
    };

    // 弹出比当前级别深或同级的节点
    while (stack.length > 1 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }

    // 加入父节点
    const parent = stack[stack.length - 1].node;
    parent.children.push(newNode);
    stack.push({ level, node: newNode });
  }

  return root;
}

/**
 * 将简单树转换为 XMind 官方 content.json 节点规范
 */
function buildXMindTopic(node) {
  const topic = {
    id: node.id || generateId('topic'),
    title: node.title || '分支'
  };

  if (node.children && node.children.length > 0) {
    topic.children = {
      attached: node.children.map(buildXMindTopic)
    };
  }

  return topic;
}

/**
 * 打包并生成 .xmind 文件
 */
async function buildXMind(mdFilePath, outFilePath) {
  const mdContent = fs.readFileSync(mdFilePath, 'utf-8');
  const tree = parseMarkdownToTree(mdContent);

  const rootTopic = buildXMindTopic(tree);
  rootTopic.structureClass = 'org.xmind.ui.map.clockwise';

  const sheet = {
    id: generateId('sheet'),
    class: 'sheet',
    title: tree.title,
    rootTopic
  };

  const contentJson = JSON.stringify([sheet], null, 2);
  const manifestJson = JSON.stringify({
    'file-entries': {
      'content.json': {}
    }
  }, null, 2);

  const metadataJson = JSON.stringify({
    creator: {
      name: 'CoCode Desktop Agent',
      version: '2026.1'
    }
  }, null, 2);

  const zip = new JSZip();
  zip.file('content.json', contentJson);
  zip.file('manifest.json', manifestJson);
  zip.file('metadata.json', metadataJson);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });

  const targetPath = outFilePath || mdFilePath.replace(/\.[^/.]+$/, '') + '.xmind';
  fs.writeFileSync(targetPath, buffer);
  console.log(`成功生成 XMind 思维导图: ${targetPath}`);
  return targetPath;
}

// 命令行直接执行
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.log('用法: office-node xmind-builder.cjs <大纲.md> [输出.xmind]');
    process.exit(0);
  }

  const inputMd = path.resolve(args[0]);
  const outputXmind = args[1] ? path.resolve(args[1]) : null;

  if (!fs.existsSync(inputMd)) {
    console.error(`错误: 找不到输入文件 ${inputMd}`);
    process.exit(1);
  }

  buildXMind(inputMd, outputXmind)
    .catch(err => {
      console.error('生成 XMind 失败:', err);
      process.exit(1);
    });
}

module.exports = { buildXMind, parseMarkdownToTree };
