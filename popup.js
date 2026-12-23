const loginStatusEl = document.getElementById('login-status');
const clientStatusEl = document.getElementById('client-status');
const userRowEl = document.getElementById('user-row');
const userNameEl = document.getElementById('user-name');
const openLikesBtn = document.getElementById('open-likes-btn');
const refreshBtn = document.getElementById('refresh-btn');

function setStatus(el, text, ok) {
  el.textContent = text;
  el.className = `value ${ok ? 'ok' : 'warn'}`;
}

async function loadStatus(forceRefresh = false) {
  loginStatusEl.textContent = '확인 중...';
  clientStatusEl.textContent = '확인 중...';
  loginStatusEl.className = 'value';
  clientStatusEl.className = 'value';

  chrome.runtime.sendMessage(
    { type: forceRefresh ? 'REFRESH_CREDENTIALS' : 'GET_AUTH_STATUS' },
    (res) => {
      if (chrome.runtime.lastError || !res?.ok) {
        setStatus(loginStatusEl, '오류', false);
        setStatus(clientStatusEl, '오류', false);
        return;
      }

      const { loggedIn, hasClientId, user } = res.data;
      setStatus(loginStatusEl, loggedIn ? '연결됨' : '로그인 필요', loggedIn);
      setStatus(
        clientStatusEl,
        hasClientId ? '감지됨' : 'SoundCloud 탭에서 자동 감지',
        hasClientId
      );

      if (user?.username) {
        userRowEl.style.display = 'flex';
        userNameEl.textContent = user.username;
      } else {
        userRowEl.style.display = 'none';
      }
    }
  );
}

openLikesBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://soundcloud.com/you/likes' });
});

refreshBtn.addEventListener('click', () => {
  loadStatus(true);
});

loadStatus(false);
