export const DEFAULT_GITHUB_REPO_SLUG = 'cutdesk/cutdesk';

export interface UpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt: string | null;
  message: string;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/** 规范化并解析 SemVer 2.0.0 版本号（兼容 v 前缀与预发布后缀） */
function parseSemver(raw: string): ParsedSemver {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('+')[0] ?? '';
  const dashIdx = cleaned.indexOf('-');
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';

  const segments = corePart.split('.');
  const major = Number(segments[0] ?? 0);
  const minor = Number(segments[1] ?? 0);
  const patch = Number(segments[2] ?? 0);

  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    throw new Error(`非法 SemVer 版本号："${raw}"`);
  }

  return {
    major,
    minor,
    patch,
    prerelease: prePart ? prePart.split('.').filter((item) => item.length > 0) : [],
  };
}

/** 比较两个 SemVer 2.0.0 版本号：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const va = parseSemver(a);
  const vb = parseSemver(b);

  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;

  // 同主次修订号时，正式版高于预发布版
  if (va.prerelease.length === 0 && vb.prerelease.length === 0) return 0;
  if (va.prerelease.length === 0) return 1;
  if (vb.prerelease.length === 0) return -1;

  const maxLen = Math.max(va.prerelease.length, vb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const partA = va.prerelease[i];
    const partB = vb.prerelease[i];
    if (partA === undefined) return -1;
    if (partB === undefined) return 1;
    if (partA === partB) continue;

    const numA = /^\d+$/.test(partA) ? Number(partA) : null;
    const numB = /^\d+$/.test(partB) ? Number(partB) : null;
    if (numA !== null && numB !== null) {
      return numA > numB ? 1 : -1;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return partA > partB ? 1 : -1;
  }

  return 0;
}

interface GitHubLatestReleasePayload {
  tag_name?: string;
  html_url?: string;
  published_at?: string;
}

/** 查询 GitHub Releases API 检测是否有新版本（出错优雅降级不崩主进程） */
export async function checkLatestGitHubRelease(
  currentVersion: string,
  repoSlug: string = DEFAULT_GITHUB_REPO_SLUG,
  fetchImpl: typeof fetch = fetch,
): Promise<UpdateCheckResult> {
  const normalizedCurrent = currentVersion.trim().replace(/^[vV]/, '');
  const trimmedSlug = repoSlug.trim();
  const fallbackReleasesUrl = `https://github.com/${trimmedSlug}/releases`;
  const endpoint = `https://api.github.com/repos/${trimmedSlug}/releases/latest`;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `CutDesk-Desktop/${normalizedCurrent}`,
      },
      signal: AbortSignal.timeout(8000),
    });

    if (response.status === 404) {
      return {
        ok: true,
        currentVersion: normalizedCurrent,
        latestVersion: normalizedCurrent,
        hasUpdate: false,
        releaseUrl: fallbackReleasesUrl,
        publishedAt: null,
        message: '当前仓库尚未发布正式 Release 版本。',
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        currentVersion: normalizedCurrent,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: fallbackReleasesUrl,
        publishedAt: null,
        message: `检查更新失败（GitHub API 返回 HTTP ${response.status}）。`,
      };
    }

    const payload = (await response.json()) as GitHubLatestReleasePayload;
    const rawTag = payload.tag_name?.trim();
    if (!rawTag) {
      return {
        ok: false,
        currentVersion: normalizedCurrent,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: payload.html_url ?? fallbackReleasesUrl,
        publishedAt: payload.published_at ?? null,
        message: 'GitHub Release 响应缺少版本号 tag_name。',
      };
    }

    const latestVersion = rawTag.replace(/^[vV]/, '');
    const hasUpdate = compareSemver(latestVersion, normalizedCurrent) > 0;
    return {
      ok: true,
      currentVersion: normalizedCurrent,
      latestVersion,
      hasUpdate,
      releaseUrl: payload.html_url ?? fallbackReleasesUrl,
      publishedAt: payload.published_at ?? null,
      message: hasUpdate
        ? `发现新版本 v${latestVersion}（当前 v${normalizedCurrent}），可前往 GitHub Releases 下载更新。`
        : `当前已是最新版本 v${normalizedCurrent}。`,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      currentVersion: normalizedCurrent,
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: fallbackReleasesUrl,
      publishedAt: null,
      message: `检查更新网络异常，已忽略：${detail}`,
    };
  }
}
