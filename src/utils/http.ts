/**
 * Safely parses an HTTP fetch Response as JSON, gracefully catching HTML gateway
 * timeouts (502/504) or proxy error pages instead of throwing raw SyntaxError
 * ("Unexpected token '<', \"<html> <h\"... is not valid JSON").
 */
export async function safeParseJsonResponse<T = Record<string, unknown>>(
  res: Response,
  fallbackErrorAr = 'تعذّر قراءة استجابة الخادم.'
): Promise<{ ok: boolean; status: number; data: T | null; errorMessage: string | null }> {
  const rawText = await res.text();
  const trimmed = rawText.trim();

  if (!trimmed) {
    return {
      ok: false,
      status: res.status,
      data: null,
      errorMessage: res.ok
        ? fallbackErrorAr
        : `استجابة فارغة من الخادم (HTTP ${res.status}). يرجى إعادة المحاولة.`,
    };
  }

  const looksLikeHtml =
    trimmed.startsWith('<') ||
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed);

  if (looksLikeHtml) {
    if (res.status === 504 || /504|gateway time-?out/i.test(trimmed)) {
      return {
        ok: false,
        status: res.status,
        data: null,
        errorMessage:
          'انتهت مهلة انتظار الخادم أثناء جلب البيانات الفضائية (504). تم تحسين السرعة — يرجى إعادة المحاولة الآن.',
      };
    }
    if (res.status === 502 || res.status === 503 || /502|503|bad gateway|service unavailable/i.test(trimmed)) {
      return {
        ok: false,
        status: res.status,
        data: null,
        errorMessage:
          'الخادم يُعيد التشغيل أو الخدمة الفضائية مشغولة مؤقتاً (502/503). انتظر بضع ثوانٍ ثم أعد المحاولة.',
      };
    }
    return {
      ok: false,
      status: res.status,
      data: null,
      errorMessage: `${fallbackErrorAr} (أعاد الخادم صفحة HTML بدلاً من JSON · HTTP ${res.status}).`,
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as T;
    if (!res.ok) {
      const errObj = parsed as { error?: unknown; code?: unknown } | null;
      const codePrefix =
        errObj && typeof errObj.code === 'string' && errObj.code ? `[${errObj.code}] ` : '';
      const msg =
        errObj && typeof errObj.error === 'string' && errObj.error
          ? `${codePrefix}${errObj.error}`
          : `${fallbackErrorAr} (HTTP ${res.status})`;
      return { ok: false, status: res.status, data: parsed, errorMessage: msg };
    }
    return { ok: true, status: res.status, data: parsed, errorMessage: null };
  } catch {
    return {
      ok: false,
      status: res.status,
      data: null,
      errorMessage: `${fallbackErrorAr} (تنسيق استجابة غير صالح · HTTP ${res.status}).`,
    };
  }
}
