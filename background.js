const STORAGE_KEY_CLIENT_ID = 'sc_client_id';
const STORAGE_KEY_APP_VERSION = 'sc_app_version';
const STORAGE_KEY_USER = 'sc_cached_user';

let cachedClientId = null;
let cachedAppVersion = null;

// Passively capture SoundCloud's active client_id and app_version from web app requests.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    try {
      const url = new URL(details.url);
      const cid = url.searchParams.get('client_id');
      const appVer = url.searchParams.get('app_version');
      const updates = {};

      if (cid && cid !== cachedClientId) {
        cachedClientId = cid;
        updates[STORAGE_KEY_CLIENT_ID] = cid;
      }
      if (appVer && appVer !== cachedAppVersion) {
        cachedAppVersion = appVer;
        updates[STORAGE_KEY_APP_VERSION] = appVer;
      }
      if (Object.keys(updates).length > 0) {
        chrome.storage.local.set(updates);
      }
    } catch {
      // Ignore malformed URLs
    }
  },
  { urls: ['https://api-v2.soundcloud.com/*'] }
);

async function getOAuthToken() {
  const direct = await chrome.cookies.get({
    url: 'https://soundcloud.com',
    name: 'oauth_token',
  });
  if (direct?.value) return direct.value;

  const all = await chrome.cookies.getAll({
    domain: 'soundcloud.com',
    name: 'oauth_token',
  });
  return all.find((c) => c.value)?.value || null;
}

async function extractClientIdFromWebBundles() {
  const homeRes = await fetch('https://soundcloud.com', { credentials: 'omit' });
  if (!homeRes.ok) {
    throw new Error('SoundCloud 페이지를 불러오지 못했습니다.');
  }
  const html = await homeRes.text();
  const scriptMatches = [
    ...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
  ].map((m) => m[1]);

  const candidates = scriptMatches.slice(-6).reverse();
  for (const scriptUrl of candidates) {
    try {
      const jsRes = await fetch(scriptUrl);
      if (!jsRes.ok) continue;
      const jsText = await jsRes.text();
      const match =
        jsText.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/) ||
        jsText.match(/client_id=([a-zA-Z0-9]{32})/);
      if (match?.[1]) {
        cachedClientId = match[1];
        await chrome.storage.local.set({ [STORAGE_KEY_CLIENT_ID]: cachedClientId });
        return cachedClientId;
      }
    } catch {
      // Try next bundle
    }
  }
  return null;
}

async function ensureClientId(forceRefresh = false) {
  if (!forceRefresh && cachedClientId) return cachedClientId;

  if (!forceRefresh) {
    const stored = await chrome.storage.local.get([
      STORAGE_KEY_CLIENT_ID,
      STORAGE_KEY_APP_VERSION,
    ]);
    if (stored[STORAGE_KEY_APP_VERSION]) {
      cachedAppVersion = stored[STORAGE_KEY_APP_VERSION];
    }
    if (stored[STORAGE_KEY_CLIENT_ID]) {
      cachedClientId = stored[STORAGE_KEY_CLIENT_ID];
      return cachedClientId;
    }
  }

  const extracted = await extractClientIdFromWebBundles();
  if (!extracted) {
    throw new Error(
      'SoundCloud client_id를 찾지 못했습니다. SoundCloud 페이지를 새로고침하거나 스크롤한 뒤 다시 시도해주세요.'
    );
  }
  return extracted;
}

async function getCredentials(forceRefresh = false) {
  const oauthToken = await getOAuthToken();
  if (!oauthToken) {
    await chrome.storage.local.remove(STORAGE_KEY_USER);
    throw new Error('SoundCloud에 로그인되어 있지 않습니다. 먼저 로그인해주세요.');
  }
  const clientId = await ensureClientId(forceRefresh);
  return {
    oauthToken,
    clientId,
    appVersion: cachedAppVersion || null,
  };
}

async function getAuthStatus() {
  const oauthToken = await getOAuthToken();
  let clientId = cachedClientId;
  if (!clientId) {
    try {
      clientId = await ensureClientId(false);
    } catch {
      clientId = null;
    }
  }

  let user = null;
  if (oauthToken) {
    const stored = await chrome.storage.local.get([STORAGE_KEY_USER]);
    user = stored[STORAGE_KEY_USER] || null;
  } else {
    await chrome.storage.local.remove(STORAGE_KEY_USER);
  }

  return {
    loggedIn: Boolean(oauthToken),
    hasClientId: Boolean(clientId),
    user,
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_CREDENTIALS':
        return await getCredentials(Boolean(message.forceRefresh));

      case 'SAVE_CACHED_USER':
        if (message.user?.id) {
          await chrome.storage.local.set({
            [STORAGE_KEY_USER]: {
              id: message.user.id,
              username: message.user.username || '',
              permalinkUrl: message.user.permalinkUrl || '',
            },
          });
        }
        return { saved: true };

      case 'GET_AUTH_STATUS':
        return await getAuthStatus();

      case 'REFRESH_CREDENTIALS':
        cachedClientId = null;
        await chrome.storage.local.remove(STORAGE_KEY_CLIENT_ID);
        return await getAuthStatus();

      default:
        throw new Error(`알 수 없는 요청입니다: ${message?.type}`);
    }
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err?.message || '요청 처리 중 오류가 발생했습니다.',
      })
    );

  return true;
});
