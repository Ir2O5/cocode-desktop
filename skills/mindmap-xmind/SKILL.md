---
name: mindmap-xmind
description: "Generate native XMind mind map files (.xmind) and hierarchical outlines: for knowledge structuring, exam prep (考研), article summaries, meeting minutes, and system architectures. Use when the user mentions 思维导图, 脑图, XMind, 知识框架, 大纲图, or mind map generation."
---

# XMind Mind Map & Outline Generator

Generates standard native `.xmind` files using bundled `office-node` and `jszip`. The output can be opened directly with a double-click in XMind (XMind Zen / 2026 / Mobile) and generates companion hierarchical Markdown outlines compatible with ProcessOn and 飞书思维导图 (Feishu Mind Map). Requires zero external software or Python dependencies.

## Key Scenarios & High-Frequency Use Cases

1. **Academic & Exam Revision Frameworks (考研 / 课程备考)**:
   - Condense dense textbook chapters, legal codes, medical knowledge points, and political topics into rigorous, hierarchically clear mind maps.
2. **Article & Research Paper Synthesis**:
   - Extract research background, core methodology, comparative experiments, and future directions into an intuitive visual tree.
3. **Meeting Minutes & Requirement Decomposition**:
   - Transform unstructured discussions into: Background & Goals, Core Consensus, Action Items (TODO), Owner, and Deadline.

## Standard Script Execution

Resolve `<skill-dir>` to the directory containing this `SKILL.md`, as reported by
skill discovery. Run its companion builder from the current workspace so relative
input and output paths refer to the user's files:

```bash
# 1. Generate native .xmind directly from a Markdown outline
office-node "<skill-dir>/xmind-builder.cjs" "大纲.md" "知识架构.xmind"
```

Or write a dynamic script in `office-node` calling the builder directly.

## Markdown Outline Specification (For Mind Map Parsing)

- `# Central Topic` (# 中心主题): Root node of the mind map (center title);
- `## Level 1 Branch` (## 一级分支): Primary logical branches surrounding the root (recommended 3–7 branches);
- `### Level 2 Node` (### 二级节点): Sub-points branching under Level 1;
- `- List Item` (- 列表项): Specific detailed points, definitions, or action items;
- Keep each node text concise (recommended within 20 Chinese characters or 10 English words) to preserve visual clarity.
