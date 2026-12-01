/**
 * Authoritative Single Registry for BriefMark v2:
 * - 8 Categorically Distinct Macro-Topology Shells
 * - 15 Backward-Compatible Legacy Aliases (never exposed as 9th+ shells)
 * - Deterministic 10-Rule Auto-Router (poster blocks + title/kicker/subtitle only)
 * - Strict Precedence Resolver (theme / variant / accentHue / layout)
 * - Fast Per-Shell CSS Extractor + OKLCH Contrast Audit Entry
 */

import {
  SHELL_VARIANT_BASES,
  apcaLc,
  auditDerivedPalette,
  deriveShellPalette,
  serializePaletteCssVars,
  wcagContrast,
} from './color_oklch.mjs';

export { apcaLc, auditDerivedPalette, deriveShellPalette, serializePaletteCssVars, wcagContrast };

export const SHELL_CATALOG = [
  {
    id: 'swiss-ink-grid',
    name: '瑞士暴露墨网',
    reference: 'M04 Swiss Exposed Ink Grid × Hallmark 04-stat-led',
    polarity: 'light',
    readingOrder: '左上实色灌墨主值格 -> 右上纸面标题与结论 -> 全宽核心证据 -> 底部双栏实缝铺满',
    compactShape: '10列实缝墨网：3:7 顶栏 + 全宽平铺证据格（0px锐角，零阴影）',
    sheetShape: '12列实缝墨网：4:8 顶栏 + 全宽主证据 + 7:5 底部对拼',
    preferredKinds: ['fact', 'kpi'],
    fallback: '若超长 KPI 组放不进灌墨格，灌墨格显示真实节数索引并将完整指标留在正文格',
    variants: ['signal', 'slate', 'precision'],
    defaultVariant: 'signal',
    aliases: ['swiss-cold', 'swiss', 'slate', 'stripe-editorial'],
    bestFor: '高密度指标、研发周报、技术横评与精确数据快报',
    avoidFor: '长篇人文书评或暗场光学展板',
  },
  {
    id: 'broadsheet-gazette',
    name: '阔报数据专刊',
    reference: 'M09 Broadsheet Gazette (FT / NYT / Economist)',
    polarity: 'light',
    readingOrder: '双线报头旗标 -> 通栏衬线大题与红杠导语 -> 零卡片双栏独立流（数据栏 | 论述栏）',
    compactShape: '双线报头 -> 大题导语 -> 行内数据账本 -> 横线隔开的论述流（零四边卡片框）',
    sheetShape: '双线报头 -> 通栏大题 -> 7fr:5fr 独立双栏（1px 竖线分割，gap:0，零四边卡片框）',
    preferredKinds: ['table', 'bars', 'dumbbell', 'kpi'],
    fallback: '全部同侧且 n>=2 时按 ceil(n/2) 拆两栏；单块时走全宽头条特稿',
    variants: ['newsprint', 'salmon', 'economist'],
    defaultVariant: 'newsprint',
    aliases: ['nyt-broadsheet', 'ft-salmon', 'economist'],
    bestFor: '财经财报、政策解读、宏观横评与新闻调查特稿',
    avoidFor: '硬件仪器遥测与深色代码终端',
  },
  {
    id: 'folio-marginalia',
    name: '宋刻叶面旁注',
    reference: 'M01/M02 Song Block-Print & Xuan Ma × Marginalia',
    polarity: 'light',
    readingOrder: '双边版框与右侧 52px 竖排题签书脊 -> 左主文阅读流 + 右 185px 切口朱批旁注栏',
    compactShape: '外粗内细双框 + 右侧 52px 竖排书脊与朱印；旁注折为锚点后缩进朱批',
    sheetShape: 'minmax(0,1fr) | 185px 切口旁注栏 | 52px 竖排题签书脊（乌丝栏竖线分隔）',
    preferredKinds: ['sidenote', 'callout', 'quote'],
    fallback: '旁注栏按 显式旁注 -> 非横幅注释 -> 结论 -> 来源 -> 真实节索引 依次补位，绝不空栏',
    variants: ['song', 'academic'],
    defaultVariant: 'song',
    aliases: ['tufte-academic'],
    bestFor: '论文精读、读书校勘、方法论随笔与带批注的长文摘要',
    avoidFor: '街头招贴海报与多图画册',
  },
  {
    id: 'tactile-synth-deck',
    name: '硬件机壳仪器台',
    reference: 'M11 Dieter Rams / TE Hardware Chassis × 05-workbench',
    polarity: 'light',
    readingOrder: '机壳丝印铭牌条 -> 顶部内凹暗场 OLED 示波读数槽 -> 下方浅色立体模块键位舱',
    compactShape: '18px 机壳 -> 内凹暗场 OLED 槽 -> 左侧丝印编号槽 + 下方模块舱',
    sheetShape: '18px 机壳 -> 全宽内凹 OLED 槽 -> 全宽主图舱 + 底部双模块舱（8px键帽台阶）',
    preferredKinds: ['kpi(spark)', 'fact', 'kpi', 'tracker', 'quota', 'bars', 'dumbbell', 'specs'],
    fallback: '无定量证据时退至结论/副题/主标题入槽（纯文稿读数屏，零假波形与假旋钮）',
    variants: ['alloy', 'putty'],
    defaultVariant: 'alloy',
    aliases: [],
    bestFor: '硬件规格、插件遥测、压测面板、服务配额与系统巡检',
    avoidFor: '古籍人文与抒情专刊',
  },
  {
    id: 'zine-neobrutal',
    name: '硬影拼贴招贴志',
    reference: 'M05/M06 Risograph Zine & Neo-Brutalist Paste-up',
    polarity: 'light',
    readingOrder: '满宽厚框色块顶幅 -> 12列错位拼贴块（1/9 接 5/13 接 1/7+7/13，3px黑框+6px硬影）',
    compactShape: '厚框顶幅 -> 左右 20px 交替缩进错位剪贴块（保留硬影余量，零正文旋转）',
    sheetShape: '12列错位剪贴网格（3px实黑框 + 6px 6px 0 硬影，零无缝瑞士密铺）',
    preferredKinds: ['fact', 'quote', 'image'],
    fallback: '单块时为顶幅配单枚偏心剪贴块；无 kicker/badge 时省略贴纸文字',
    variants: ['two-ink', 'red-ink'],
    defaultVariant: 'two-ink',
    aliases: ['sspai-brief'],
    bestFor: '活动宣发、观点宣言、热点快评、产品发布亮点与招募卡',
    avoidFor: '传统学术讲义与极简画册',
  },
  {
    id: 'cyanotype-plate',
    name: '蓝晒蚀刻图版',
    reference: 'M14 Prussian Cyanotype Plate × Hallmark Bottom-Aligned',
    polarity: 'dark',
    readingOrder: '顶部微弱图版序号 -> 中央主标本/图解占据视觉中心 -> 次级证据登记 -> 底部三格题跋铭牌含唯一 H1',
    compactShape: '双线蚀刻框 + 四角准星 -> 居中主标本 -> 次级表 -> 底部通栏 H1 题跋栏',
    sheetShape: '双线蚀刻框 + 四角准星 -> 居中主标本 -> 底部 1.1fr|2.2fr|1.1fr 题跋栏（>12字自动通栏）',
    preferredKinds: ['annotated', 'flow', 'quadrant', 'shots', 'image', 'dumbbell', 'bars', 'table', 'kpi', 'fact'],
    fallback: '无图解时将首块排为标本版（步骤/引语/正文原样保留），零伪造比例尺与引脚',
    variants: ['prussian', 'vellum'],
    defaultVariant: 'prussian',
    aliases: ['blueprint'],
    bestFor: '架构拓扑、实图标注、四象限矩阵、CAD/工程图纸与实验标本',
    avoidFor: '纯聊天流水账与情绪海报',
  },
  {
    id: 'atelier-monograph',
    name: '画册对开专刊',
    reference: 'M10/M12 Verso/Recto Monograph & Double-Bezel × Atelier Zero',
    polarity: 'light',
    readingOrder: '左页素白标题与罗马节序(5fr) 对望 右页天鹅绒/双层同心圆角焦版(7fr) -> 交替对开流',
    compactShape: '82% 左对齐素白标题 -> 88% 右偏移焦版 -> 留白分隔的呼吸式单列（零细线网）',
    sheetShape: '5fr:7fr 素白左页对望天鹅绒/26->20px同心焦版 -> 7fr:5fr 交替对开 -> 收尾内缩版',
    preferredKinds: ['shots', 'annotated', 'image', 'quote', 'fact', 'kpi'],
    fallback: '单块时构成完整单幅对开页，下方零多余卡片；单强调色克制点题',
    variants: ['ivory', 'gallery'],
    defaultVariant: 'ivory',
    aliases: ['atelier-magazine', 'apple-keynote'],
    bestFor: '视觉作品集、新品画册、年度复盘、A/B 实拍与品牌设计评审',
    avoidFor: '高密度终端报错日志',
  },
  {
    id: 'nocturnal-obsidian',
    name: '暗室无框宽幕',
    reference: 'M16 Nocturnal Cinema Obsidian × Terminal Index-First',
    polarity: 'dark',
    readingOrder: '无框暗室宽幕主舞台（左下置 H1） -> 仅顶边 1px 镜面高光线分隔的全宽账本行 -> 底部开放等宽遥测轨',
    compactShape: '暗室无框首幕 -> 顶边 1px 高光分隔账本行 -> 底部无框等宽索引轨（零四边灰框）',
    sheetShape: '21:9 暗室无框主舞台 -> 顶边 1px 镜面高光分隔全宽行 -> 底部开放遥测轨',
    preferredKinds: ['image', 'shots', 'annotated', 'kpi', 'fact', 'code', 'terminal'],
    fallback: '无主图或指标时首幕为纯排版宽幕；零四边灰卡片笼与假光标',
    variants: ['obsidian', 'terminal'],
    defaultVariant: 'obsidian',
    aliases: ['linear-dark', 'darkroom', 'bloomberg'],
    bestFor: '代码 Diff、终端回执、故障复盘、仓库源码拆解与暗场画质评测',
    avoidFor: '传统纸媒财经与古籍校勘',
  },
];

export const SHELL_BY_ID = new Map(SHELL_CATALOG.map((s) => [s.id, s]));

export const LEGACY_ALIAS_MAP = {
  'swiss-cold': { shell: 'swiss-ink-grid', variant: 'signal' },
  swiss: { shell: 'swiss-ink-grid', variant: 'signal' },
  slate: { shell: 'swiss-ink-grid', variant: 'slate' },
  'stripe-editorial': { shell: 'swiss-ink-grid', variant: 'precision' },
  'nyt-broadsheet': { shell: 'broadsheet-gazette', variant: 'newsprint' },
  'ft-salmon': { shell: 'broadsheet-gazette', variant: 'salmon' },
  economist: { shell: 'broadsheet-gazette', variant: 'economist' },
  'tufte-academic': { shell: 'folio-marginalia', variant: 'academic' },
  'sspai-brief': { shell: 'zine-neobrutal', variant: 'red-ink' },
  blueprint: { shell: 'cyanotype-plate', variant: 'prussian' },
  'atelier-magazine': { shell: 'atelier-monograph', variant: 'ivory' },
  'apple-keynote': { shell: 'atelier-monograph', variant: 'gallery' },
  'linear-dark': { shell: 'nocturnal-obsidian', variant: 'obsidian' },
  darkroom: { shell: 'nocturnal-obsidian', variant: 'obsidian' },
  bloomberg: { shell: 'nocturnal-obsidian', variant: 'terminal' },
};

export const AUTO_ROUTING_POLICY = {
  mode: 'auto',
  description: 'Deterministic 10-priority first-match classifier over normalized poster block kinds and NFKC-lowercased title/kicker/subtitle (excludes code bodies, URLs, paths, and ::deep-dive::).',
  rules: [
    { priority: 1, shell: 'zine-neobrutal', predicate: 'title/kicker/subtitle contains campaign|manifesto|festival|活动|宣言|招募' },
    { priority: 2, shell: 'broadsheet-gazette', predicate: '(finance|earnings|policy|财报|宏观|政策) in title corpus AND (table|bars|dumbbell|kpi) in poster' },
    { priority: 3, shell: 'tactile-synth-deck', predicate: '(hardware|synth|telemetry|硬件|仪器|遥测) in title corpus AND (specs|tracker|quota|kpi) in poster' },
    { priority: 4, shell: 'cyanotype-plate', predicate: 'flow|annotated|quadrant present in poster' },
    { priority: 5, shell: 'nocturnal-obsidian', predicate: 'code|terminal|files present in poster' },
    { priority: 6, shell: 'atelier-monograph', predicate: '(showcase|portfolio|catalogue|作品集|展览|图录) in title corpus OR (shots|image) in poster' },
    { priority: 7, shell: 'folio-marginalia', predicate: '(book|essay|书评|读书|校勘|随笔) in title corpus OR quote OR callout.placement=sidenote' },
    { priority: 8, shell: 'tactile-synth-deck', predicate: 'specs|tracker|quota present in poster' },
    { priority: 9, shell: 'swiss-ink-grid', predicate: 'fact|kpi|bars|dumbbell|catbar|funnel present in poster' },
    { priority: 10, shell: 'broadsheet-gazette', predicate: 'Fallback reading edition' },
  ],
};

export function listAllValidThemeIds() {
  return ['auto', ...SHELL_CATALOG.map((s) => s.id), ...Object.keys(LEGACY_ALIAS_MAP)];
}

export function listAllValidVariants() {
  const out = [];
  for (const s of SHELL_CATALOG) {
    for (const v of s.variants) {
      if (!out.includes(v)) out.push(v);
    }
  }
  return out;
}

/**
 * Resolve a single theme/shell/alias string into `{ shell, aliasVariant, isAuto }` or `null` if unknown.
 */
export function resolveThemeToken(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return null;
  if (key === 'auto') return { shell: null, aliasVariant: null, isAuto: true };
  if (SHELL_BY_ID.has(key)) return { shell: key, aliasVariant: null, isAuto: false };
  if (LEGACY_ALIAS_MAP[key]) {
    return {
      shell: LEGACY_ALIAS_MAP[key].shell,
      aliasVariant: LEGACY_ALIAS_MAP[key].variant,
      isAuto: false,
    };
  }
  return null;
}

/**
 * Legacy helper kept for callers expecting string shell resolution.
 */
export function resolveThemeId(raw, fallback = 'swiss-ink-grid') {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return fallback;
  const tok = resolveThemeToken(key);
  if (!tok) return null;
  return tok.isAuto ? 'auto' : tok.shell;
}

function buildTitleCorpus(meta) {
  const raw = [meta?.title || '', meta?.kicker || '', meta?.subtitle || '']
    .join(' ')
    .normalize('NFKC')
    .toLowerCase();
  // Exclude URLs and file paths (absolute, dot-relative, and bare slash-delimited relative paths)
  return raw
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, ' ')
    .replace(/(?:^|[\s(["'])(?:[a-z]:[\\/]|\/|\.\.?\/)[^\s"'<>)\]]+/gi, ' ')
    .replace(/\b[\w.-]+(?:[\\/][\w.-]+)+(?:[\\/])?/gi, ' ')
    .replace(/\b[\w.-]+\.(?:brief\.mdx?|mdx?|html?|json|mjs|cjs|tsx?|jsx?|py|css|png|jpe?g|webp|svg)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchKeywords(corpus, enWords, zhWords) {
  for (const w of enWords) {
    const rx = new RegExp(`\\b${w}\\b`, 'i');
    if (rx.test(corpus)) return w;
  }
  for (const w of zhWords) {
    if (corpus.includes(w)) return w;
  }
  return null;
}

/**
 * Exact 10-rule first-match auto-router over poster blocks + title/kicker/subtitle.
 */
export function classifyAutoShell(posterBlocks, meta) {
  const corpus = buildTitleCorpus(meta);
  const kinds = new Set();
  let hasSidenote = false;
  for (const b of posterBlocks || []) {
    if (!b || b.slot === 'deep-dive') continue;
    const k = b.kind || b.type;
    if (k) kinds.add(k);
    if (k === 'callout' && b.placement === 'sidenote') hasSidenote = true;
  }
  const hasAny = (...ks) => ks.filter((k) => kinds.has(k));

  // Priority 1
  const kw1 = matchKeywords(corpus, ['campaign', 'manifesto', 'festival'], ['活动', '宣言', '招募']);
  if (kw1) {
    return { shell: 'zine-neobrutal', rule: 1, reason: `Auto P1: title keyword "${kw1}"`, evidence: { keyword: kw1 } };
  }

  // Priority 2
  const kw2 = matchKeywords(corpus, ['finance', 'earnings', 'policy'], ['财报', '宏观', '政策']);
  const k2 = hasAny('table', 'bars', 'dumbbell', 'kpi');
  if (kw2 && k2.length > 0) {
    return { shell: 'broadsheet-gazette', rule: 2, reason: `Auto P2: "${kw2}" + ${k2.join('/')}`, evidence: { keyword: kw2, kinds: k2 } };
  }

  // Priority 3
  const kw3 = matchKeywords(corpus, ['hardware', 'synth', 'telemetry'], ['硬件', '仪器', '遥测']);
  const k3 = hasAny('specs', 'tracker', 'quota', 'kpi');
  if (kw3 && k3.length > 0) {
    return { shell: 'tactile-synth-deck', rule: 3, reason: `Auto P3: "${kw3}" + ${k3.join('/')}`, evidence: { keyword: kw3, kinds: k3 } };
  }

  // Priority 4
  const k4 = hasAny('flow', 'annotated', 'quadrant');
  if (k4.length > 0) {
    return { shell: 'cyanotype-plate', rule: 4, reason: `Auto P4: diagram block ${k4.join('/')}`, evidence: { kinds: k4 } };
  }

  // Priority 5
  const k5 = hasAny('code', 'terminal', 'files');
  if (k5.length > 0) {
    return { shell: 'nocturnal-obsidian', rule: 5, reason: `Auto P5: code/terminal block ${k5.join('/')}`, evidence: { kinds: k5 } };
  }

  // Priority 6
  const kw6 = matchKeywords(corpus, ['showcase', 'portfolio', 'catalogue'], ['作品集', '展览', '图录']);
  const k6 = hasAny('shots', 'image');
  if (kw6 || k6.length > 0) {
    return {
      shell: 'atelier-monograph',
      rule: 6,
      reason: `Auto P6: ${[kw6 ? `"${kw6}"` : '', k6.join('/')].filter(Boolean).join(' + ')}`,
      evidence: { keyword: kw6 || undefined, kinds: k6 },
    };
  }

  // Priority 7
  const kw7 = matchKeywords(corpus, ['book', 'essay'], ['书评', '读书', '校勘', '随笔']);
  const k7 = [...hasAny('quote'), ...(hasSidenote ? ['sidenote'] : [])];
  if (kw7 || k7.length > 0) {
    return {
      shell: 'folio-marginalia',
      rule: 7,
      reason: `Auto P7: ${[kw7 ? `"${kw7}"` : '', k7.join('/')].filter(Boolean).join(' + ')}`,
      evidence: { keyword: kw7 || undefined, kinds: k7 },
    };
  }

  // Priority 8
  const k8 = hasAny('specs', 'tracker', 'quota');
  if (k8.length > 0) {
    return { shell: 'tactile-synth-deck', rule: 8, reason: `Auto P8: telemetry/spec block ${k8.join('/')}`, evidence: { kinds: k8 } };
  }

  // Priority 9
  const k9 = hasAny('fact', 'kpi', 'bars', 'dumbbell', 'catbar', 'funnel');
  if (k9.length > 0) {
    return { shell: 'swiss-ink-grid', rule: 9, reason: `Auto P9: quantitative block ${k9.join('/')}`, evidence: { kinds: k9 } };
  }

  // Priority 10
  return { shell: 'broadsheet-gazette', rule: 10, reason: 'Auto P10: reading edition fallback', evidence: {} };
}

export function parseStrictAccentHue(raw, failFn) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') {
    failFn('accentHue', `accentHue must be a finite number in [0, 360], got boolean "${raw}"`);
  }
  const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  if (!Number.isFinite(num) || num < 0 || num > 360) {
    failFn('accentHue', `accentHue must be a finite number in [0, 360], got "${raw}"`);
  }
  return num === 360 ? 0 : num;
}

/**
 * Authoritative Request Resolver obeying LOCKED_SPEC §5 precedence:
 * - theme: explicit override > document > plugin default > auto
 * - literal "auto" override forces classification even over explicit frontmatter
 * - variant: explicit override > applicable document variant (only if doc resolved to same shell!) > selected alias variant > shell default
 * - accentHue: explicit override > document > null (shell palette default)
 * - layout: explicit override > document > defaultLayout > auto (hasSplitSlots ? sheet : compact)
 */
export function resolveBriefThemeRequest({
  themeOverride,
  variantOverride,
  accentHueOverride,
  layoutOverride,
  docTheme,
  docVariant,
  docAccentHue,
  docLayout,
  defaultTheme = 'auto',
  defaultLayout = 'auto',
  posterBlocks = [],
  meta = {},
  hasSplitSlots = false,
  onError,
}) {
  const fail = (field, msg) => {
    if (onError) onError(field, msg);
    throw new Error(`[block:frontmatter].${field}: ${msg}`);
  };

  const cleanStr = (v) => (v === undefined || v === null ? '' : String(v).trim().toLowerCase());

  const ovThemeStr = cleanStr(themeOverride);
  const docThemeStr = cleanStr(docTheme);
  const defThemeStr = cleanStr(defaultTheme) || 'auto';

  let requestedTheme = 'auto';
  let requestedSource = 'default';
  if (ovThemeStr) {
    requestedTheme = ovThemeStr;
    requestedSource = 'override';
  } else if (docThemeStr) {
    requestedTheme = docThemeStr;
    requestedSource = 'document';
  } else {
    requestedTheme = defThemeStr;
    requestedSource = 'default';
  }

  const tok = resolveThemeToken(requestedTheme);
  if (!tok) {
    fail('theme', `unknown theme/shell "${requestedTheme}". Valid shells: ${SHELL_CATALOG.map((s) => s.id).join(', ')} (or "auto")`);
  }

  let resolvedShell;
  let aliasVariant = tok.aliasVariant;
  let reason = '';
  let autoDecision = null;

  if (tok.isAuto) {
    autoDecision = classifyAutoShell(posterBlocks, meta);
    resolvedShell = autoDecision.shell;
    reason = autoDecision.reason;
  } else {
    resolvedShell = tok.shell;
    reason = aliasVariant
      ? `Legacy alias "${requestedTheme}" -> ${resolvedShell} (${aliasVariant})`
      : `Explicit ${requestedSource} shell "${resolvedShell}"`;
  }

  const shellEntry = SHELL_BY_ID.get(resolvedShell);

  // Determine whether document variant applies to the resolved shell
  const docTok = docThemeStr ? resolveThemeToken(docThemeStr) : null;
  const docAppliesToShell =
    !ovThemeStr ||
    (docTok && !docTok.isAuto && docTok.shell === resolvedShell) ||
    (!docThemeStr && requestedSource !== 'override');

  const ovVarStr = cleanStr(variantOverride);
  const docVarStr = cleanStr(docVariant);

  let resolvedVariant;
  if (ovVarStr) {
    if (!shellEntry.variants.includes(ovVarStr)) {
      fail('variant', `invalid variant "${ovVarStr}" for shell "${resolvedShell}". Allowed: ${shellEntry.variants.join(', ')}`);
    }
    resolvedVariant = ovVarStr;
  } else if (docVarStr && docAppliesToShell) {
    if (!shellEntry.variants.includes(docVarStr)) {
      fail('variant', `invalid variant "${docVarStr}" for shell "${resolvedShell}". Allowed: ${shellEntry.variants.join(', ')}`);
    }
    resolvedVariant = docVarStr;
  } else if (aliasVariant) {
    resolvedVariant = aliasVariant;
  } else {
    resolvedVariant = shellEntry.defaultVariant;
  }

  // Validate document variant even if overridden when no shell override occurred? Only validate active request + explicit override.
  // Accent hue resolution: explicit override > document > null
  const hasOvHue = accentHueOverride !== undefined && accentHueOverride !== null && accentHueOverride !== '';
  const hasDocHue = docAccentHue !== undefined && docAccentHue !== null && docAccentHue !== '';
  const accentHue = hasOvHue
    ? parseStrictAccentHue(accentHueOverride, fail)
    : hasDocHue
      ? parseStrictAccentHue(docAccentHue, fail)
      : null;

  // Validate derived palette at exact requested hue
  const palette = deriveShellPalette(resolvedShell, resolvedVariant, accentHue);

  // Independent layout resolution
  const ovLayStr = cleanStr(layoutOverride);
  const docLayStr = cleanStr(docLayout);
  const defLayStr = cleanStr(defaultLayout) || 'auto';
  const rawLayout = ovLayStr || docLayStr || defLayStr || 'auto';
  if (rawLayout !== 'auto' && rawLayout !== 'compact' && rawLayout !== 'sheet') {
    fail('layout', `layout must be compact, sheet, or auto (got "${rawLayout}")`);
  }
  const layout = rawLayout === 'auto' ? (hasSplitSlots ? 'sheet' : 'compact') : rawLayout;

  return {
    requestedTheme,
    requestedSource,
    shell: resolvedShell,
    variant: resolvedVariant,
    accentHue,
    layout,
    requestedLayout: rawLayout,
    reason,
    autoDecision,
    palette,
  };
}

/**
 * Extract only the shared base header plus the active shell's CSS section from `assets/brief-themes.css`.
 */
export function extractShellCss(fullShellsCss, shellId) {
  const sections = String(fullShellsCss || '').split(/(?=\/\*\s*====\s*SHELL:)/);
  const kept = [];
  if (sections[0] && sections[0].trim()) kept.push(sections[0].trim());
  const marker = `SHELL: ${shellId}`;
  for (let i = 1; i < sections.length; i++) {
    if (sections[i].includes(marker)) {
      kept.push(sections[i].trim());
    }
  }
  return kept.join('\n\n');
}

/**
 * Programmatic contrast audit across ALL 8 shells x ALL variants (default hue + optional hue sweep).
 */
export function auditAllShellPalettes({ sweepAllHues = false } = {}) {
  const failures = [];
  let totalChecks = 0;
  const results = {};

  for (const s of SHELL_CATALOG) {
    results[s.id] = {};
    for (const v of s.variants) {
      const hues = sweepAllHues ? Array.from({ length: 361 }, (_, i) => i) : [null];
      for (const h of hues) {
        const pal = deriveShellPalette(s.id, v, h);
        const audit = auditDerivedPalette(pal);
        totalChecks += audit.totalChecks;
        if (!audit.ok) failures.push(...audit.failures);
        if (h === null) results[s.id][v] = audit;
      }
    }
  }

  return {
    ok: failures.length === 0,
    totalChecks,
    passedChecks: totalChecks - failures.length,
    failures,
    results,
  };
}

// Backward-compatible alias exports
export const THEME_CATALOG = SHELL_CATALOG;
export const THEME_ALIASES = LEGACY_ALIAS_MAP;
export function extractThemeCss(fullCss, themeId) {
  const tok = resolveThemeToken(themeId);
  const shellId = tok && tok.shell ? tok.shell : 'swiss-ink-grid';
  return extractShellCss(fullCss, shellId);
}
