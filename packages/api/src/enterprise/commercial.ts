export async function assertMetacticCommercial() {
  const url = process.env.MT_ADMISSION_URL;
  const token = process.env.MT_ADMISSION_TOKEN;
  let response;
  if (url && token) {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'librechat', commercial: true }),
    }).catch(() => undefined);
  }
  if (response?.ok) {
    const decision = await response.json().catch(() => null);
    if (decision?.commercial === true && decision.allowed === true) return;
  } else {
    await response?.body?.cancel().catch(() => undefined);
  }
  const status = response?.status === 403 ? 403 : 503;
  const message =
    status === 403
      ? '商业授权不可用，请联系 Metactic AI 工作人员。'
      : '商业授权校验暂不可用，请重试或联系 Metactic AI 工作人员。';
  throw Object.assign(new Error(message), { status, statusCode: status });
}
