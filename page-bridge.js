(() => {
  const REQ_EVENT = '__scms_page_fetch_req__';
  const RES_EVENT = '__scms_page_fetch_res__';
  const ALLOWED_ORIGIN = 'https://api-v2.soundcloud.com';

  function isAllowedApiUrl(rawUrl) {
    try {
      return new URL(rawUrl).origin === ALLOWED_ORIGIN;
    } catch {
      return false;
    }
  }

  window.addEventListener(REQ_EVENT, async (event) => {
    let payload;
    try {
      payload = JSON.parse(event.detail);
    } catch {
      return;
    }

    const { requestId, url, method = 'GET', headers = {}, body = null } = payload || {};
    if (!requestId || typeof url !== 'string' || !isAllowedApiUrl(url)) {
      window.dispatchEvent(
        new CustomEvent(RES_EVENT, {
          detail: JSON.stringify({
            requestId,
            ok: false,
            status: 0,
            error: '허용되지 않은 API URL입니다.',
          }),
        })
      );
      return;
    }

    try {
      const response = await window.fetch(url, {
        method,
        headers,
        body,
        credentials: 'include',
      });
      const text = await response.text().catch(() => '');
      window.dispatchEvent(
        new CustomEvent(RES_EVENT, {
          detail: JSON.stringify({
            requestId,
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            text,
          }),
        })
      );
    } catch (err) {
      window.dispatchEvent(
        new CustomEvent(RES_EVENT, {
          detail: JSON.stringify({
            requestId,
            ok: false,
            status: 0,
            error: err?.message || '네트워크 오류가 발생했습니다.',
          }),
        })
      );
    }
  });
})();
