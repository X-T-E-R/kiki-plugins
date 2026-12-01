/**
 * Authoritative Catalog & Starter Presets (Single Source of Truth):
 * - 8 Categorically Distinct Structural Shells + `auto` routing policy + 15 legacy aliases lookup
 * - 26 Component Syntaxes in 19 Renderer Families (counts derived dynamically, never hardcoded)
 * - Starter presets beginning with the fixed canonical 4-block fixture (K, B, P, S)
 */

import { AUTO_ROUTING_POLICY, LEGACY_ALIAS_MAP, SHELL_CATALOG } from './themes.mjs';

export const COMPONENT_CATALOG = [
  { id: 'kpi', family: 'F1', name: 'KPI 指标卡 + 折线', syntax: '```kpi\n- label: 拦截率 | value: 94.2% | delta: +6.1pp | tone: ok | spark: [82,88,null,94.2]\n```' },
  { id: 'fact', family: 'F1', name: '单一巨量事实卡', syntax: '```fact tone=accent\nvalue: 8 / 8\nlabel: 异构宏观壳层实测通过\nsub: 零同骨架换皮\n```' },
  { id: 'bars', family: 'F2', name: '排行条形图', syntax: '```bars unit=ms\n- label: 方案 A | num: 3.2 | tone: ok | highlight: true\n- label: 方案 B | num: 28\n```' },
  { id: 'quota', family: 'F2', name: '配额阈值进度条', syntax: '```quota unit=次\n- label: 本月额度 | used: 125 | limit: 100 | warn: 80\n```' },
  { id: 'dumbbell', family: 'F3', name: '前后哑铃对比', syntax: '```dumbbell unit=ms down_is_good=true\n- label: 首字延迟 | before: 840 | after: 310\n```' },
  { id: 'catbar', family: 'F4', name: '100% 构成条', syntax: '```catbar\n- label: 通过 | count: 18 | tone: ok\n- label: 异常 | count: 2 | tone: bad\n```' },
  { id: 'tracker', family: 'F4', name: '逐项状态格子墙', syntax: '```tracker\nitems: [ok, ok, warn, bad, miss, ok]\nsummary: 6 项实测\n```' },
  { id: 'compare', family: 'F5', name: '多方案对比矩阵', syntax: '```compare\noptions: [方案 A*, 方案 B]\n延迟 | 12ms | 180ms\n```' },
  { id: 'layers', family: 'F6', name: '分层架构栈', syntax: '```layers\n词法层: Frontmatter, 围栏, 指令 {tone=accent}\n渲染层: 8 壳层 × 19 家族 {tone=ok}\n```' },
  { id: 'funnel', family: 'F6', name: '定量转化漏斗', syntax: '```funnel mode=of_first\n- label: 候选 | count: 100 | tone: neutral\n- label: 过门禁 | count: 32 | tone: ok\n```' },
  { id: 'timeline', family: 'F7', name: '时间轴复盘', syntax: '```timeline\n- time: T+0m | title: 触发告警 | detail: P99 飙升 | tone: bad\n- time: T+6m | title: 回滚恢复 | detail: 指标回稳 | tone: ok\n```' },
  { id: 'steps', family: 'F7', name: 'SOP 检查表', syntax: ':::steps[上线四步]\n1. [done] 单测与对比度审计\n2. [active] 预览取指纹\n3. [todo] 原子安装启用\n:::' },
  { id: 'table', family: 'F8', name: '无框热力/零轴表', syntax: '```table heat="得分" zero_bar="变化"\n| 项 | 变化 | 得分 |\n| --- | --- | --- |\n| 甲 | +24% | 96 |\n| 乙 | -12% | 62 |\n```' },
  { id: 'code', family: 'F9', name: '代码 Diff 与编号注解窗', syntax: '```ts title="install.ts" lines=10-14\nconst plan = await preview(dir) // <1>\nconst old = copy(dir) // [!code --]\nconst rec = await install(dir, plan.fingerprint) // [!code ++]\n```\n1. 安装前锁定目录指纹。' },
  { id: 'terminal', family: 'F9', name: '终端命令与回执窗', syntax: '```terminal title="健康检查" exit=0\n$ node --test\npass 24, fail 0\n```' },
  { id: 'files', family: 'F10', name: '目录树与改动高亮', syntax: '```files title="plugin/"\nplugin/\n├── **kimi.plugin.json** # 清单\n└── entry.mjs # 入口\n```' },
  { id: 'flow', family: 'F11', name: '自适应架构拓扑流', syntax: '```flow dir=LR\n[a: BriefMark] --编译--> [b: 离线 HTML]{tone=accent}\n[b] --门禁--> [c: 海报 PNG]{tone=ok}\n```' },
  { id: 'quote', family: 'F12', name: '大引语 / 判词卡', syntax: ':::quote[Edward Tufte]{source="p. 51"}\nGraphical excellence gives the greatest number of ideas in the shortest time.\n:::' },
  { id: 'pros-cons', family: 'F13', name: '正反红绿 PK 卡 / 首屏实证边界卡', syntax: ':::pros-cons[实证与未验边界：左列已核实真源 · 右列假设/Mock/待查]{mode=epistemic}\n+ [已实测/已核原页] 真机传感器或原书页码实证\n- [未验假设/Mock] 未接通库、模拟值或待查盲区\nverdict: 明确事实地基与未验边界\n:::' },
  { id: 'annotated', family: 'F14', name: '实图编号 Pin 标注', syntax: '```annotated src="./shot.png" caption="FIG. 01"\n- x: 20% | y: 30% | label: 标题区 | detail: 无截断\n```' },
  { id: 'shots', family: 'F14', name: '双图真实 A/B 对比', syntax: '```shots title="修复对比"\n- label: 修复前 | src: ./before.png | tone: bad\n- label: 修复后 | src: ./after.png | tone: ok\n```' },
  { id: 'quadrant', family: 'F15', name: '四象限优先级矩阵', syntax: '```quadrant x="成本" y="收益"\n- name: BriefMark | x: 25 | y: 88 | tone: ok\n- name: 重型运行时 | x: 85 | y: 30 | tone: bad\n```' },
  { id: 'specs', family: 'F16', name: '规格铭牌网格', syntax: '```specs cols=2\n- key: 面板上限 | val: 64 KiB | tag: HARD\n- key: CSP 策略 | val: connect-src none | mono: true\n```' },
  { id: 'callout', family: 'F17', name: '提示盒 / 告警横幅 / 旁注', syntax: ':::callout[核心提醒]{type=warn}\n修改源目录后请重新执行 preview -> install。\n:::' },
  { id: 'badges', family: 'F18', name: '状态徽章墙', syntax: '```badges\n[ok] CONTRAST PASS\n[accent] 8 SHELLS\n```' },
  { id: 'math', family: 'F19', name: '公式与符号说明盒', syntax: '```math kind="定义 1" num="(1)"\nLc = 114 × (Y_bg^0.56 − Y_txt^0.57) − 2.7\n---\nY_bg 与 Y_txt 为 sRGB 线性亮度。\n```' },
];

export const COMPONENT_FAMILY_COUNT = new Set(COMPONENT_CATALOG.map((c) => c.family)).size;

export const EPISTEMIC_PATTERNS = {
  frontmatter: {
    completeness_proof: 'Non-empty string naming verified reply/thread count, total pages, or platform search query when asserting scarcity/exclusivity claims.',
    strict_epistemic: 'Boolean (default false). When true, unverified scarcity claims throw BriefValidationError instead of emitting SCARCITY_CLAIM_UNVERIFIED.',
    epistemic: 'Optional frontmatter epistemic scope metadata.',
  },
  firstScreenSplit: {
    component: 'pros-cons',
    leftCue: '[已实测/已核原页]',
    rightCue: '[未验假设/Mock]',
    snippet: ':::pros-cons[实证与未验边界：左列已核实真源 · 右列假设/Mock/待查]{mode=epistemic}\n+ 真机或一手原页实证\n- 假设、Mock 或未核盲区\n:::',
  },
};

/**
 * Canonical 4-block fixture (K, B, P, S) used as:
 * - Studio's default opening document (so switching any of the 8 shells visibly rearranges the exact same evidence)
 * - Same-content 28-pair silhouette orthogonality benchmark
 */
export const CANONICAL_FOUR_BLOCK_SOURCE = `---
title: 离线简报编译引擎：异构壳层实测
kicker: BENCHMARK
date: 2026-11-24
layout: sheet
verdict: 改用 8 套独立结构壳层后，同一份源稿切换壳层会重排阅读顺序与组件形态，热编译 P95 仍低于 **5ms**。
footer_left: visual-brief v0.4
footer_right: 8 Shells · Zero Deps
---

\`\`\`kpi
- label: 热编译 P95 | value: 3.4ms | delta: -99% | tone: ok | down_is_good: true | spark: [420, 160, 38, 7.2, 3.4]
- label: 轮廓中位数 | value: 0.34 | delta: 正交达标 | tone: ok
- label: 运行依赖 | value: 0 MB | delta: 纯 Node ESM | tone: accent
\`\`\`

\`\`\`bars title="不同方案热编译耗时 (越低越好)" unit=ms
- label: BriefMark v2 | num: 3.4 | tone: ok | highlight: true
- label: 模板引擎拼接 | num: 26 | tone: neutral
- label: 完整 MDX 构建 | num: 420 | tone: bad
\`\`\`

:::pros-cons[结构壳层重构取舍]
+ 八套壳层各自拥有独立 DOM 拓扑与阅读顺序
+ 组件按媒介语法切换排版结构而非仅改配色
- 禁止依赖外部打包构建器与文档内 JS 求值
verdict: 确定性异构编译彻底消除同骨架换皮
:::

:::steps[交付验证四步]
1. [done] 全量 360 色相 OKLCH 对比度核验
2. [done] 28 组同文轮廓正交门禁过线
3. [active] 双画幅像素与边缘截断复查
4. [todo] 本机 Kiki 插件零中断热启用
:::
`;

export const STUDIO_PRESETS = [
  {
    id: 'canonical-four-block',
    label: '标准四块 · 同文切换八壳层',
    theme: '',
    layout: 'sheet',
    source: CANONICAL_FOUR_BLOCK_SOURCE,
  },
  {
    id: 'gazette-macro',
    label: '阔报专刊 · 财经与宏观横评',
    theme: 'broadsheet-gazette',
    variant: 'salmon',
    layout: 'sheet',
    source: `---
title: 算力推理成本年报：边缘端单价下行 64%
kicker: FINANCE BRIEF
date: 2026-11-24
theme: broadsheet-gazette
variant: salmon
layout: sheet
verdict: 批处理调度与量化权重普及后，同等吞吐下每百万 Token 推理成本从 **1.40 美元**降至 **0.50 美元**。
footer_left: MACRO DESK
footer_right: 样本 n=12 供应商
---

\`\`\`kpi
- label: 百万 Token 均价 | value: $0.50 | delta: -64% | tone: ok | down_is_good: true | spark: [1.4, 1.12, 0.86, 0.62, 0.5]
- label: 首字延迟中位 | value: 280ms | delta: -41% | tone: ok | down_is_good: true
- label: 满载可用率 | value: 99.6% | delta: +0.4pp | tone: accent
\`\`\`

\`\`\`bars title="主流推理档位单价 (USD / 1M tok)" unit=$
- label: 量化轻量档 | num: 0.24 | tone: ok | highlight: true
- label: 均衡主力档 | num: 0.50 | tone: neutral
- label: 旗舰慢思档 | num: 2.80 | tone: warn
\`\`\`

:::pros-cons[自建池与按量网关取舍]
+ 峰谷错峰让固定机柜利用率抬升至 78%
+ 关键链路延迟方差缩小一半
- 冷门时段仍需承担基础算力折旧
verdict: 日调用量超过两千万 Token 后自建更稳
:::

:::quote[Financial Desk]{source="Q4 成本复盘"}
Price drops rarely stay linear: once memory bandwidth stops being the bottleneck, scheduling discipline dominates unit economics.
:::
`,
  },
  {
    id: 'synth-telemetry',
    label: '硬件仪器台 · 插件遥测与配额',
    theme: 'tactile-synth-deck',
    variant: 'alloy',
    layout: 'sheet',
    source: `---
title: 插件宿主运行时遥测与配额巡检
kicker: TELEMETRY DECK
date: 2026-11-24
theme: tactile-synth-deck
variant: alloy
layout: sheet
verdict: 24 项运行时探针中 **23 项正常**、1 项预警，面板沙箱保持零外部连接与 64 KiB 体积红线内。
footer_left: KIKI HOST 0.4.3
footer_right: ALLOY CHASSIS
---

\`\`\`kpi
- label: 热重载耗时 | value: 184ms | delta: -32ms | tone: ok | down_is_good: true | spark: [260, 230, 216, 198, 184]
- label: 内存常驻 | value: 42 MB | delta: 稳定 | tone: accent
\`\`\`

\`\`\`quota title="本周期硬配额占用" unit=KiB
- label: 面板文档体积 | used: 18 | limit: 64 | warn: 48 | warn_label: 警戒线
- label: 单资源脚本 | used: 24 | limit: 512 | warn: 384 | warn_label: 警戒线
\`\`\`

\`\`\`tracker title="24 项宿主探针状态"
items: [ok, ok, ok, ok, ok, ok, ok, warn, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok]
summary: 23/24 正常
\`\`\`

\`\`\`specs title="隔离边界铭牌" cols=2
- key: iframe 沙箱 | val: 无 scripts | tag: HARD
- key: 子进程执行 | val: execFile shell:false | mono: true
\`\`\`
`,
  },
  {
    id: 'obsidian-arch',
    label: '暗室宽幕 · 代码变更与排障',
    theme: 'nocturnal-obsidian',
    variant: 'obsidian',
    layout: 'sheet',
    source: `---
title: 单真源插件热安装链路改造记录
kicker: POSTMORTEM
date: 2026-11-24
theme: nocturnal-obsidian
variant: obsidian
layout: sheet
verdict: 彻底剥离手改配置与软链拷贝，改由目录指纹预览后原子安装，切换过程对在线会话 **0 中断**。
footer_left: kiki-visual-brief
footer_right: ESM · ZERO SYMLINK
---

\`\`\`kpi
- label: 切换停顿 | value: 0 ms | delta: 零中断 | tone: ok
- label: 契约断言 | value: 100% | delta: deepEqual | tone: accent
\`\`\`

\`\`\`ts title="entry.mjs" lines=40-44
const compiled = compileBriefMark(source, { themeOverride }) // <1>
const legacy = exec(rawCmd) // [!code --]
const out = await execFile(python, args, { shell: false }) // [!code ++]
return { output: JSON.stringify(out) } // [!code highlight]
\`\`\`
1. 面板编译请求纯内存执行，严禁触碰磁盘路径。

\`\`\`terminal title="热安装校验回执" exit=0
$ node scripts/sync_kiki_plugin.mjs
{"ok":true,"count":28}
$ node --test scripts/test_brief_compiler_and_plugin.test.mjs
pass 24, fail 0
\`\`\`
`,
  },
];

export function queryCatalog(filter = {}) {
  const section = String(filter.section || 'all').toLowerCase();
  const query = String(filter.query || '').trim().toLowerCase();
  const out = {};

  if (section === 'all' || section === 'themes') {
    const aliasHit = query && LEGACY_ALIAS_MAP[query] ? LEGACY_ALIAS_MAP[query] : null;
    const filteredShells = query
      ? SHELL_CATALOG.filter((s) => {
          if (aliasHit && s.id === aliasHit.shell) return true;
          const hay = [
            s.id,
            s.name,
            s.reference,
            s.readingOrder,
            s.bestFor,
            ...s.variants,
            ...s.aliases,
          ].join(' ').toLowerCase();
          return hay.includes(query);
        })
      : SHELL_CATALOG;

    out.themes = filteredShells.map((s) => ({
      id: s.id,
      name: s.name,
      readingOrder: s.readingOrder,
      compactShape: s.compactShape,
      sheetShape: s.sheetShape,
      preferredKinds: s.preferredKinds,
      fallback: s.fallback,
      variants: s.variants,
      defaultVariant: s.defaultVariant,
      aliases: s.aliases,
    }));
    out.routingPolicy = AUTO_ROUTING_POLICY;
    out.aliases = aliasHit
      ? { [query]: aliasHit }
      : LEGACY_ALIAS_MAP;
    if (aliasHit) {
      out.matchedAlias = { alias: query, ...aliasHit };
    }
  }

  if (section === 'all' || section === 'components') {
    out.componentCount = COMPONENT_CATALOG.length;
    out.familyCount = COMPONENT_FAMILY_COUNT;
    out.epistemicPatterns = EPISTEMIC_PATTERNS;
    out.components = query
      ? COMPONENT_CATALOG.filter((c) => `${c.id} ${c.family} ${c.name} ${c.syntax}`.toLowerCase().includes(query))
      : COMPONENT_CATALOG;
  }

  if (section === 'all' || section === 'presets') {
    out.presets = STUDIO_PRESETS.map((p) => ({
      id: p.id,
      label: p.label,
      theme: p.theme || 'auto',
      variant: p.variant || '',
      layout: p.layout,
    }));
  }

  return out;
}
