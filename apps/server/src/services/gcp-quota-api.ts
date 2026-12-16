import type { SafeHttpClientPort } from '@cutdesk/providers';

export interface GcpBillingBudgetItem {
  name: string;
  displayName: string;
  amountUsd: number | null;
  currencyCode: string | null;
}

export interface GcpRemoteBillingAndMonitoring {
  billing: {
    billingEnabled: boolean | null;
    billingAccountId: string | null;
    billingAccountName: string | null;
    displayName: string | null;
    open: boolean | null;
    currencyCode: string | null;
    budgets: GcpBillingBudgetItem[];
    billingApiAvailable: boolean;
    budgetsApiAvailable: boolean;
  };
  monitoring: {
    requests24h: number | null;
    requests30d: number | null;
    monitoringApiAvailable: boolean;
  };
  warnings: string[];
}

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

/** 发起单次带 Bearer 鉴权的 GCP 只读 GET 请求并安全解包 JSON */
async function gcpGetJson<T>(
  httpClient: SafeHttpClientPort,
  url: string,
  accessToken: string,
): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  const res = await httpClient.request({
    url,
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    allowLocalService: false,
  });
  if (!res.ok) {
    let reason = `HTTP ${res.status}`;
    try {
      const errObj = JSON.parse(res.bodyText) as { error?: { message?: string } };
      if (errObj.error?.message) reason = `${reason}：${errObj.error.message}`;
    } catch (_err) {
      // 非 JSON 错误体保留 HTTP 状态码
    }
    return { ok: false, message: reason };
  }
  try {
    return { ok: true, data: JSON.parse(res.bodyText) as T };
  } catch (_err) {
    return { ok: false, message: 'GCP API 返回非 JSON 响应。' };
  }
}

/** 查询指定小时窗口内的 Vertex AI Cloud Monitoring 请求计数（0 扣费） */
async function queryVertexRequestCount(
  httpClient: SafeHttpClientPort,
  projectId: string,
  accessToken: string,
  windowHours: number,
  nowMs: number,
): Promise<{ ok: true; count: number } | { ok: false; message: string }> {
  const query = new URLSearchParams({
    filter:
      'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.labels.service="aiplatform.googleapis.com"',
    'interval.startTime': new Date(nowMs - windowHours * 3600 * 1000).toISOString(),
    'interval.endTime': new Date(nowMs).toISOString(),
    'aggregation.alignmentPeriod': `${Math.max(3600, windowHours * 3600)}s`,
    'aggregation.perSeriesAligner': 'ALIGN_SUM',
    'aggregation.crossSeriesReducer': 'REDUCE_SUM',
  });
  const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries?${query.toString()}`;
  const res = await gcpGetJson<{
    timeSeries?: Array<{ points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }> }>;
  }>(httpClient, url, accessToken);
  if (!res.ok) return res;

  let total = 0;
  for (const series of res.data.timeSeries ?? []) {
    for (const point of series.points ?? []) {
      const v = point.value;
      if (typeof v?.int64Value === 'string') total += Number(v.int64Value) || 0;
      else if (typeof v?.doubleValue === 'number') total += v.doubleValue;
    }
  }
  return { ok: true, count: Math.round(total) };
}

/** 0 扣费并发拉取 Cloud Billing（billingInfo / account / budgets）与 Cloud Monitoring（24h / 30d） */
export async function fetchGcpBillingAndMonitoring(params: {
  httpClient: SafeHttpClientPort;
  projectId: string;
  accessToken: string;
  fallbackBillingAccountId: string | null;
  nowMs: number;
}): Promise<GcpRemoteBillingAndMonitoring> {
  const { httpClient, projectId, accessToken, fallbackBillingAccountId, nowMs } = params;
  const warnings: string[] = [];

  const [billingInfoRes, mon24hRes, mon30dRes] = await Promise.all([
    gcpGetJson<{ billingAccountName?: string; billingEnabled?: boolean }>(
      httpClient,
      `https://cloudbilling.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/billingInfo`,
      accessToken,
    ),
    queryVertexRequestCount(httpClient, projectId, accessToken, 24, nowMs),
    queryVertexRequestCount(httpClient, projectId, accessToken, 24 * 30, nowMs),
  ]);

  const billing: GcpRemoteBillingAndMonitoring['billing'] = {
    billingEnabled: null,
    billingAccountId: null,
    billingAccountName: null,
    displayName: null,
    open: null,
    currencyCode: null,
    budgets: [],
    billingApiAvailable: false,
    budgetsApiAvailable: false,
  };

  if (billingInfoRes.ok) {
    billing.billingApiAvailable = true;
    billing.billingEnabled = billingInfoRes.data.billingEnabled ?? null;
    billing.billingAccountName = billingInfoRes.data.billingAccountName ?? null;
    if (billing.billingAccountName) {
      billing.billingAccountId = billing.billingAccountName.replace(/^billingAccounts\//, '');
    }
  } else {
    warnings.push(`Cloud Billing 账单信息读取受限（${billingInfoRes.message}）。`);
  }

  billing.billingAccountId = billing.billingAccountId ?? fallbackBillingAccountId;

  if (billing.billingAccountId) {
    const encodedAcc = encodeURIComponent(billing.billingAccountId);
    const [accountRes, budgetsRes] = await Promise.all([
      gcpGetJson<{ displayName?: string; open?: boolean; currencyCode?: string }>(
        httpClient,
        `https://cloudbilling.googleapis.com/v1/billingAccounts/${encodedAcc}`,
        accessToken,
      ),
      gcpGetJson<{
        budgets?: Array<{
          name?: string;
          displayName?: string;
          amount?: { specifiedAmount?: { currencyCode?: string; units?: string; nanos?: number } };
          budgetFilter?: { projects?: string[] };
        }>;
      }>(
        httpClient,
        `https://billingbudgets.googleapis.com/v1/billingAccounts/${encodedAcc}/budgets`,
        accessToken,
      ),
    ]);

    if (accountRes.ok) {
      billing.displayName = accountRes.data.displayName ?? null;
      billing.open = accountRes.data.open ?? null;
      billing.currencyCode = accountRes.data.currencyCode ?? null;
    } else {
      warnings.push(`Billing Account 详情读取受限（${accountRes.message}）。`);
    }

    if (budgetsRes.ok) {
      billing.budgetsApiAvailable = true;
      for (const b of budgetsRes.data.budgets ?? []) {
        const filterProjects = b.budgetFilter?.projects;
        if (
          filterProjects &&
          filterProjects.length > 0 &&
          !filterProjects.some((p) => p === `projects/${projectId}` || p.endsWith(`/${projectId}`))
        ) {
          continue;
        }
        const spec = b.amount?.specifiedAmount;
        const amountUsd =
          spec && (spec.units !== undefined || spec.nanos !== undefined)
            ? round6(Number(spec.units ?? 0) + Number(spec.nanos ?? 0) / 1e9)
            : null;
        billing.budgets.push({
          name: b.name ?? '',
          displayName: b.displayName ?? '未命名预算',
          amountUsd,
          currencyCode: spec?.currencyCode ?? billing.currencyCode,
        });
      }
    } else {
      warnings.push(`Billing Budgets 预算列表读取受限（${budgetsRes.message}）。`);
    }
  }

  if (!mon24hRes.ok) warnings.push(`Cloud Monitoring 24h 用量读取受限（${mon24hRes.message}）。`);
  if (!mon30dRes.ok) warnings.push(`Cloud Monitoring 30d 用量读取受限（${mon30dRes.message}）。`);

  return {
    billing,
    monitoring: {
      requests24h: mon24hRes.ok ? mon24hRes.count : null,
      requests30d: mon30dRes.ok ? mon30dRes.count : null,
      monitoringApiAvailable: mon24hRes.ok || mon30dRes.ok,
    },
    warnings,
  };
}
