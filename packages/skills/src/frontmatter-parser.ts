import {
  SkillFrontmatterSchema,
  type CutDeskErrorCode,
  type SkillFrontmatter,
} from '@cutdesk/shared';

/** 技能解析或校验失败的结构化错误（严禁泄露宿主机绝对路径） */
export class SkillLoadError extends Error {
  readonly code: CutDeskErrorCode;
  readonly skillId?: string;

  constructor(code: CutDeskErrorCode, message: string, skillId?: string) {
    super(message);
    this.name = 'SkillLoadError';
    this.code = code;
    this.skillId = skillId;
  }
}

export interface ParsedSkillDocument {
  frontmatter: SkillFrontmatter;
  bodyMarkdown: string;
}

/** 去除引号外部的 YAML 行尾注释（要求 # 前存在空白，避免误伤 #场景名 语义标签） */
function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

/** 去除成对单/双引号并解析轻量 YAML 标量值（带引号的值始终保留为 string） */
function parseScalar(raw: string): string | boolean | number {
  const trimmed = stripInlineComment(raw);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/** 解析单行内联数组（如 [a, b] 或 ["true", "123"]，引号内始终保留字符串类型） */
function parseInlineArray(raw: string): Array<string | boolean | number> {
  const cleaned = stripInlineComment(raw);
  const inner = cleaned.slice(1, -1).trim();
  if (!inner) return [];
  const result: Array<string | boolean | number> = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let wasQuoted = false;
  let quoteClosed = false;

  const flush = () => {
    if (wasQuoted) {
      result.push(buf);
    } else if (buf.trim()) {
      result.push(parseScalar(buf));
    }
    buf = '';
    wasQuoted = false;
    quoteClosed = false;
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        quoteClosed = true;
      } else {
        buf += ch;
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && !wasQuoted && buf.trim().length === 0) {
      buf = '';
      quote = ch;
      wasQuoted = true;
      continue;
    }
    if (ch === ',') {
      flush();
      continue;
    }
    if (quoteClosed && /\s/.test(ch)) {
      continue;
    }
    buf += ch;
  }
  flush();
  return result;
}

/** 解析内联值（标量或内联数组） */
function parseInlineValue(raw: string): unknown {
  const cleaned = stripInlineComment(raw);
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return parseInlineArray(cleaned);
  }
  return parseScalar(cleaned);
}

/** 计算行首空格缩进数 */
function getIndent(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count += 1;
  }
  return count;
}

/** 解析键值对文本（仅切分首个冒号，保留值中可能出现的冒号） */
function splitKeyValue(line: string): [string, string] | null {
  const idx = line.indexOf(':');
  if (idx <= 0) return null;
  return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
}

/** 解析任意缩进层的块状数组（支持纯标量数组、对象数组及对象内嵌块状子数组） */
function parseBlockArray(blockLines: readonly string[], baseIndent: number): unknown[] {
  const items: unknown[] = [];
  let idx = 0;

  while (idx < blockLines.length) {
    const line = blockLines[idx]!;
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ') && trimmed !== '-') {
      idx += 1;
      continue;
    }

    const rest = trimmed.slice(1).trim();
    const firstKv = rest ? splitKeyValue(rest) : null;
    if (!firstKv) {
      items.push(parseInlineValue(rest));
      idx += 1;
      continue;
    }

    const obj: Record<string, unknown> = {};
    const [firstKey, firstVal] = firstKv;
    idx += 1;

    // 收集当前数组对象项下所有更深缩进属性行
    const childLines: string[] = [];
    while (idx < blockLines.length) {
      const next = blockLines[idx]!;
      const nextIndent = getIndent(next);
      if (nextIndent <= baseIndent && next.trim().startsWith('-')) {
        break;
      }
      childLines.push(next);
      idx += 1;
    }

    if (firstVal.length > 0) {
      obj[firstKey] = parseInlineValue(firstVal);
    } else {
      // 首属性值为空时，子块首段若为列表则归属 firstKey
      const nested = parseNestedBlockLines(childLines);
      obj[firstKey] = nested;
      items.push(obj);
      continue;
    }

    Object.assign(obj, parseObjectBlock(childLines));
    items.push(obj);
  }

  return items;
}

/** 解析任意缩进层的键值对象块（字段值支持标量、内联数组与多行块状子数组） */
function parseObjectBlock(blockLines: readonly string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  let idx = 0;

  while (idx < blockLines.length) {
    const line = blockLines[idx]!;
    const indent = getIndent(line);
    const kv = splitKeyValue(line.trim());
    if (!kv) {
      idx += 1;
      continue;
    }

    const [key, val] = kv;
    if (val.length > 0) {
      obj[key] = parseInlineValue(val);
      idx += 1;
      continue;
    }

    idx += 1;
    const subLines: string[] = [];
    while (idx < blockLines.length && getIndent(blockLines[idx]!) > indent) {
      subLines.push(blockLines[idx]!);
      idx += 1;
    }
    obj[key] = parseNestedBlockLines(subLines);
  }

  return obj;
}

/** 根据子块首行形态自动分派为块数组或嵌套对象 */
function parseNestedBlockLines(subLines: readonly string[]): unknown {
  if (subLines.length === 0) return [];
  const first = subLines[0]!;
  if (first.trim().startsWith('-')) {
    return parseBlockArray(subLines, getIndent(first));
  }
  return parseObjectBlock(subLines);
}

/** 确定性解析 SKILL.md YAML Frontmatter 子集（支持标量、多行块数组、嵌套 triggers 与对象数组 references） */
function parseFrontmatterYaml(yamlText: string): Record<string, unknown> {
  const effectiveLines = yamlText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith('#');
    });
  return parseObjectBlock(effectiveLines);
}

/** 解析并校验 SKILL.md 的 Frontmatter 与 Markdown 正文 */
export function parseSkillMarkdown(rawMarkdown: string, expectedSkillId?: string): ParsedSkillDocument {
  const normalized = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!match?.[1]) {
    throw new SkillLoadError(
      'SKILL_FRONTMATTER_INVALID',
      `技能${expectedSkillId ? `「${expectedSkillId}」` : ''}缺少合法的 YAML Frontmatter 头（--- ... ---）。`,
      expectedSkillId,
    );
  }

  const rawData = parseFrontmatterYaml(match[1]);
  const parsed = SkillFrontmatterSchema.safeParse(rawData);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue ? firstIssue.path.join('.') : 'frontmatter';
    throw new SkillLoadError(
      'SKILL_FRONTMATTER_INVALID',
      `技能${expectedSkillId ? `「${expectedSkillId}」` : ''} Frontmatter 校验失败（${fieldPath}）：${firstIssue?.message ?? '格式不合法'}。`,
      expectedSkillId,
    );
  }

  if (expectedSkillId && parsed.data.id !== expectedSkillId) {
    throw new SkillLoadError(
      'SKILL_FRONTMATTER_INVALID',
      `技能目录名「${expectedSkillId}」与 Frontmatter 中的 id「${parsed.data.id}」不一致。`,
      expectedSkillId,
    );
  }

  return {
    frontmatter: parsed.data,
    bodyMarkdown: (match[2] ?? '').trim(),
  };
}
