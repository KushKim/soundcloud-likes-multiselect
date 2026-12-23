(() => {
  const API_V2_BASE = 'https://api-v2.soundcloud.com';
  const MAX_PLAYLIST_TRACKS = 500;
  const REQ_EVENT = '__scms_page_fetch_req__';
  const RES_EVENT = '__scms_page_fetch_res__';

  const RESERVED_SEGMENTS = new Set([
    'you',
    'sets',
    'likes',
    'reposts',
    'followers',
    'following',
    'albums',
    'tracks',
    'playlists',
    'comments',
    'recommended',
    'popular-tracks',
    'discover',
    'stream',
    'upload',
    'messages',
    'notifications',
    'settings',
    'search',
    'tags',
    'charts',
    'stations',
  ]);

  const selectedTracks = new Map(); // normalizedUrl -> { permalinkUrl, title, artist }
  const trackCache = new Map(); // normalizedUrl -> { id, title, artist, permalinkUrl }
  const pendingPageFetches = new Map();

  let cachedCredentials = null;
  let cachedMe = null;
  let reqSeq = 0;

  let lastToggledUrl = null;
  let lastPathname = '';
  let activePageMode = null; // 'likes' | 'playlist' | null
  let activePlaylistContext = null; // { id, title, permalinkUrl, pathname } | null
  let observer = null;
  let scanScheduled = false;
  let prefetchedForSession = false;

  let barEl = null;
  let modalBackdropEl = null;
  let modalKeydownHandler = null;

  window.addEventListener(RES_EVENT, (event) => {
    let payload;
    try {
      payload = JSON.parse(event.detail);
    } catch {
      return;
    }
    const pending = pendingPageFetches.get(payload?.requestId);
    if (!pending) return;
    pendingPageFetches.delete(payload.requestId);
    pending.resolve(payload);
  });

  function sendRuntimeMessage(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!response) {
          reject(new Error('확장 프로그램 백그라운드 응답이 없습니다.'));
          return;
        }
        if (!response.ok) {
          reject(new Error(response.error || '요청 처리에 실패했습니다.'));
          return;
        }
        resolve(response.data);
      });
    });
  }

  function pageFetch(url, options = {}) {
    return new Promise((resolve, reject) => {
      const requestId = `scms_${Date.now()}_${++reqSeq}`;
      const timer = setTimeout(() => {
        if (pendingPageFetches.has(requestId)) {
          pendingPageFetches.delete(requestId);
          reject(new Error('API 요청 시간이 초과되었습니다.'));
        }
      }, 20000);

      pendingPageFetches.set(requestId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
      });

      window.dispatchEvent(
        new CustomEvent(REQ_EVENT, {
          detail: JSON.stringify({
            requestId,
            url,
            method: options.method || 'GET',
            headers: options.headers || {},
            body: options.body ?? null,
          }),
        })
      );
    });
  }

  async function ensureCredentials(forceRefresh = false) {
    if (!forceRefresh && cachedCredentials) return cachedCredentials;
    cachedCredentials = await sendRuntimeMessage({
      type: 'GET_CREDENTIALS',
      forceRefresh,
    });
    return cachedCredentials;
  }

  function extractCaptchaUrl(errText) {
    try {
      const parsed = JSON.parse(errText);
      if (
        typeof parsed?.url === 'string' &&
        parsed.url.includes('captcha-delivery.com')
      ) {
        return parsed.url;
      }
    } catch {
      // Not JSON
    }
    return null;
  }

  async function apiV2Fetch(pathOrUrl, options = {}, retryCount = 0) {
    const { oauthToken, clientId, appVersion } = await ensureCredentials(
      retryCount > 0
    );

    const url = pathOrUrl.startsWith('http')
      ? new URL(pathOrUrl)
      : new URL(
          `${API_V2_BASE}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`
        );

    if (!url.searchParams.has('client_id')) {
      url.searchParams.set('client_id', clientId);
    }
    if (appVersion && !url.searchParams.has('app_version')) {
      url.searchParams.set('app_version', appVersion);
    }

    const headers = {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Authorization: `OAuth ${oauthToken}`,
      ...(options.headers || {}),
    };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await pageFetch(url.toString(), {
      method: options.method || 'GET',
      headers,
      body: options.body ?? null,
    });

    if (res.status === 0 && res.error) {
      throw new Error(res.error);
    }

    if (res.status === 401 && retryCount === 0) {
      cachedCredentials = null;
      return apiV2Fetch(pathOrUrl, options, 1);
    }

    if (!res.ok) {
      const errText = res.text || '';
      const captchaUrl = res.status === 403 ? extractCaptchaUrl(errText) : null;
      if (captchaUrl) {
        const err = new Error(
          'SoundCloud 보안 확인(CAPTCHA)이 필요합니다. 아래 링크에서 확인을 완료한 뒤 다시 시도해주세요.'
        );
        err.status = 403;
        err.captchaUrl = captchaUrl;
        throw err;
      }

      const err = new Error(
        `SoundCloud API 오류 (${res.status}): ${errText || res.statusText}`
      );
      err.status = res.status;
      err.body = errText;
      throw err;
    }

    return res.text ? JSON.parse(res.text) : null;
  }

  async function getCurrentUser(force = false) {
    if (!force && cachedMe) return cachedMe;
    cachedMe = await apiV2Fetch('/me');
    if (cachedMe?.id) {
      sendRuntimeMessage({
        type: 'SAVE_CACHED_USER',
        user: {
          id: cachedMe.id,
          username: cachedMe.username,
          permalinkUrl: cachedMe.permalink_url,
        },
      }).catch(() => {});
    }
    return cachedMe;
  }

  function normalizeApiTrackUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, 'https://soundcloud.com');
      return `https://soundcloud.com${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      return rawUrl;
    }
  }

  async function getMyPlaylists() {
    const me = await getCurrentUser();
    const playlists = [];
    let nextUrl = `/users/${me.id}/playlists?limit=100&offset=0`;

    while (nextUrl) {
      const data = await apiV2Fetch(nextUrl);
      for (const pl of data?.collection || []) {
        if (pl && pl.kind === 'playlist' && (!pl.user_id || pl.user_id === me.id)) {
          playlists.push({
            id: pl.id,
            title: pl.title,
            trackCount: pl.track_count ?? (pl.tracks ? pl.tracks.length : 0),
            sharing: pl.sharing || (pl.public ? 'public' : 'private'),
            artworkUrl: pl.artwork_url || pl.tracks?.[0]?.artwork_url || null,
            permalinkUrl: pl.permalink_url,
            lastModified: pl.last_modified || pl.created_at || '',
          });
        }
      }
      nextUrl = data?.next_href || null;
    }

    playlists.sort((a, b) =>
      (b.lastModified || '').localeCompare(a.lastModified || '')
    );
    return playlists;
  }

  async function getPlaylistFull(playlistId) {
    return await apiV2Fetch(`/playlists/${playlistId}?representation=full`);
  }

  async function prefetchLikesMap(maxPages = 3) {
    const me = await getCurrentUser();
    let nextUrl = `/users/${me.id}/track_likes?limit=100`;
    let page = 0;

    while (nextUrl && page < maxPages) {
      const data = await apiV2Fetch(nextUrl);
      for (const item of data?.collection || []) {
        const track = item?.track;
        if (track?.id && track?.permalink_url) {
          const norm = normalizeApiTrackUrl(track.permalink_url);
          trackCache.set(norm, {
            id: track.id,
            title: track.title || '',
            artist: track.user?.username || '',
            artworkUrl: track.artwork_url || track.user?.avatar_url || null,
            permalinkUrl: norm,
          });
        }
      }
      nextUrl = data?.next_href || null;
      page += 1;
    }
  }

  async function resolveTracksByUrls(urls) {
    const unique = [...new Set((urls || []).map(normalizeApiTrackUrl))];
    const concurrency = 4;

    for (let i = 0; i < unique.length; i += concurrency) {
      const chunk = unique.slice(i, i + concurrency);
      await Promise.all(
        chunk.map(async (permalinkUrl) => {
          try {
            const resolved = await apiV2Fetch(
              `/resolve?url=${encodeURIComponent(permalinkUrl)}`
            );
            if (resolved?.kind === 'track' && resolved?.id) {
              trackCache.set(permalinkUrl, {
                id: resolved.id,
                title: resolved.title || '',
                artist: resolved.user?.username || '',
                artworkUrl: resolved.artwork_url || resolved.user?.avatar_url || null,
                permalinkUrl,
              });
            }
          } catch (err) {
            // Surface auth/CAPTCHA blocks immediately; skip deleted/private tracks individually.
            if (err?.status === 401 || err?.status === 403) {
              throw err;
            }
          }
        })
      );
    }
  }

  async function sendPlaylistMutation(path, method, baseFields, trackIds) {
    try {
      return await apiV2Fetch(path, {
        method,
        body: JSON.stringify({
          playlist: {
            ...baseFields,
            tracks: trackIds,
          },
        }),
      });
    } catch (err) {
      if (err?.status === 400 || err?.status === 422) {
        return await apiV2Fetch(path, {
          method,
          body: JSON.stringify({
            playlist: {
              ...baseFields,
              tracks: trackIds.map((id) => ({ id })),
            },
          }),
        });
      }
      throw err;
    }
  }

  async function addTracksToPlaylist({ playlistId, trackIds, dedupe = true }) {
    const cleanIds = [...new Set((trackIds || []).map(Number).filter(Boolean))];
    if (cleanIds.length === 0) {
      throw new Error('추가할 트랙이 선택되지 않았습니다.');
    }

    const playlist = await getPlaylistFull(playlistId);
    const existingIds = (playlist?.tracks || [])
      .map((t) => (typeof t === 'number' ? t : t?.id))
      .filter(Boolean);

    const existingSet = new Set(existingIds);
    const toAdd = dedupe
      ? cleanIds.filter((id) => !existingSet.has(id))
      : cleanIds;

    if (toAdd.length === 0) {
      return {
        playlistId,
        playlistTitle: playlist.title,
        permalinkUrl: playlist.permalink_url,
        addedCount: 0,
        skippedCount: cleanIds.length,
        totalCount: existingIds.length,
      };
    }

    const mergedIds = [...existingIds, ...toAdd];
    if (mergedIds.length > MAX_PLAYLIST_TRACKS) {
      throw new Error(
        `SoundCloud 플레이리스트는 최대 ${MAX_PLAYLIST_TRACKS}곡까지만 담을 수 있습니다. (현재 ${existingIds.length}곡 + 추가 ${toAdd.length}곡 = ${mergedIds.length}곡)`
      );
    }

    const updated = await sendPlaylistMutation(
      `/playlists/${playlistId}`,
      'PUT',
      {},
      mergedIds
    );

    return {
      playlistId,
      playlistTitle: updated?.title || playlist.title,
      permalinkUrl: updated?.permalink_url || playlist.permalink_url,
      addedCount: toAdd.length,
      skippedCount: cleanIds.length - toAdd.length,
      totalCount: mergedIds.length,
    };
  }

  async function removeTracksFromPlaylist({ playlistId, trackIds }) {
    const removeSet = new Set((trackIds || []).map(Number).filter(Boolean));
    if (removeSet.size === 0) {
      throw new Error('제거할 트랙이 선택되지 않았습니다.');
    }

    const playlist = await getPlaylistFull(playlistId);
    const existingIds = (playlist?.tracks || [])
      .map((t) => (typeof t === 'number' ? t : t?.id))
      .filter(Boolean);

    const remainingIds = existingIds.filter((id) => !removeSet.has(id));
    const removedCount = existingIds.length - remainingIds.length;

    if (removedCount === 0) {
      return {
        playlistId,
        playlistTitle: playlist.title,
        permalinkUrl: playlist.permalink_url,
        removedCount: 0,
        remainingCount: existingIds.length,
      };
    }

    const updated = await sendPlaylistMutation(
      `/playlists/${playlistId}`,
      'PUT',
      {},
      remainingIds
    );

    return {
      playlistId,
      playlistTitle: updated?.title || playlist.title,
      permalinkUrl: updated?.permalink_url || playlist.permalink_url,
      removedCount,
      remainingCount: remainingIds.length,
    };
  }

  async function createPlaylistWithTracks({ title, sharing = 'private', trackIds }) {
    const trimmed = (title || '').trim();
    if (!trimmed) {
      throw new Error('플레이리스트 제목을 입력해주세요.');
    }
    const cleanIds = [...new Set((trackIds || []).map(Number).filter(Boolean))];
    if (cleanIds.length === 0) {
      throw new Error('추가할 트랙이 선택되지 않았습니다.');
    }
    if (cleanIds.length > MAX_PLAYLIST_TRACKS) {
      throw new Error(
        `플레이리스트는 한 번에 최대 ${MAX_PLAYLIST_TRACKS}곡까지만 추가할 수 있습니다.`
      );
    }

    const created = await sendPlaylistMutation(
      '/playlists',
      'POST',
      {
        title: trimmed,
        sharing: sharing === 'public' ? 'public' : 'private',
      },
      cleanIds
    );

    return {
      playlist: {
        id: created.id,
        title: created.title,
        trackCount: created.track_count ?? cleanIds.length,
        sharing: created.sharing || sharing,
        permalinkUrl: created.permalink_url,
      },
      addedCount: cleanIds.length,
    };
  }

  function getPageMode(pathname = window.location.pathname) {
    if (
      /^\/you\/likes\/?$/i.test(pathname) ||
      /^\/[^/]+\/likes\/?$/i.test(pathname)
    ) {
      return 'likes';
    }
    if (/^\/[^/]+\/sets\/[^/]+\/?$/i.test(pathname)) {
      return 'playlist';
    }
    return null;
  }

  function normalizeTrackUrl(rawHref) {
    try {
      const url = new URL(rawHref, window.location.origin);
      if (url.origin !== window.location.origin) return null;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length !== 2) return null;
      if (RESERVED_SEGMENTS.has(parts[0]) || RESERVED_SEGMENTS.has(parts[1])) {
        return null;
      }
      return `https://soundcloud.com/${parts[0]}/${parts[1]}`;
    } catch {
      return null;
    }
  }

  function extractTrackFromCard(card) {
    const preferredSelectors = [
      'a.playableTile__heading',
      'a.audibleTile__heading',
      'a.soundTitle__title',
      'a.trackItem__trackTitle',
    ];

    for (const sel of preferredSelectors) {
      const link = card.querySelector(sel);
      if (link) {
        const permalinkUrl = normalizeTrackUrl(link.getAttribute('href'));
        if (permalinkUrl) {
          const artistEl = card.querySelector(
            '.playableTile__usernameHeading, .audibleTile__usernameHeading, .soundTitle__usernameText, .soundTitle__username, .trackItem__username'
          );
          return {
            permalinkUrl,
            title: (link.textContent || '').trim(),
            artist: (artistEl?.textContent || '').trim(),
          };
        }
      }
    }

    const anchors = card.querySelectorAll('a[href^="/"]');
    for (const a of anchors) {
      if (
        a.classList.contains('soundTitle__username') ||
        a.classList.contains('playableTile__usernameHeading') ||
        a.classList.contains('audibleTile__usernameHeading') ||
        a.classList.contains('trackItem__username')
      ) {
        continue;
      }
      const permalinkUrl = normalizeTrackUrl(a.getAttribute('href'));
      if (permalinkUrl) {
        return {
          permalinkUrl,
          title: (a.textContent || '').trim() || permalinkUrl.split('/').pop(),
          artist: '',
        };
      }
    }

    return null;
  }

  function findTrackCards() {
    if (activePageMode === 'playlist') {
      const primary = document.querySelectorAll('.trackList__item');
      if (primary.length > 0) {
        return Array.from(primary);
      }
      const fallback = document.querySelectorAll(
        'ul.trackList__list > li, .listenDetails__trackList li'
      );
      return Array.from(fallback).filter((li) => Boolean(extractTrackFromCard(li)));
    }

    const primary = document.querySelectorAll('.badgeList__item, .soundList__item');
    if (primary.length > 0) {
      return Array.from(primary);
    }

    const listItems = document.querySelectorAll(
      '.lazyLoadingList__list > li, .userNetworkTabs li, main li'
    );
    return Array.from(listItems).filter((li) => Boolean(extractTrackFromCard(li)));
  }

  function createCheckSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M3.2 8.4L6.4 11.4L12.8 4.8');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2.2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  function syncCardVisual(card, permalinkUrl) {
    const btn = card.querySelector('.scms-checkbox-btn');
    const checked = selectedTracks.has(permalinkUrl);
    if (btn) {
      btn.classList.toggle('is-checked', checked);
      btn.setAttribute('aria-pressed', checked ? 'true' : 'false');
    }
    card.classList.toggle('scms-card-selected', checked);
  }

  function syncCardVisualByUrl(permalinkUrl) {
    const cards = findTrackCards();
    for (const card of cards) {
      const url = card.dataset.scmsUrl || extractTrackFromCard(card)?.permalinkUrl;
      if (url === permalinkUrl) {
        syncCardVisual(card, url);
      }
    }
  }

  function toggleTrackSelection(trackInfo, forceState = null) {
    const exists = selectedTracks.has(trackInfo.permalinkUrl);
    const nextState = forceState === null ? !exists : forceState;
    if (nextState) {
      selectedTracks.set(trackInfo.permalinkUrl, trackInfo);
    } else {
      selectedTracks.delete(trackInfo.permalinkUrl);
    }
  }

  function handleCheckboxClick(event, card, trackInfo) {
    event.preventDefault();
    event.stopPropagation();

    const currentlyChecked = selectedTracks.has(trackInfo.permalinkUrl);
    const targetState = !currentlyChecked;

    if (event.shiftKey && lastToggledUrl) {
      const cards = findTrackCards();
      const ordered = cards
        .map((el) => ({ el, info: extractTrackFromCard(el) }))
        .filter((item) => item.info);
      const idxA = ordered.findIndex(
        (item) => item.info.permalinkUrl === lastToggledUrl
      );
      const idxB = ordered.findIndex(
        (item) => item.info.permalinkUrl === trackInfo.permalinkUrl
      );
      if (idxA !== -1 && idxB !== -1) {
        const start = Math.min(idxA, idxB);
        const end = Math.max(idxA, idxB);
        for (let i = start; i <= end; i += 1) {
          if (ordered[i].el.classList.contains('scms-row-removed')) continue;
          toggleTrackSelection(ordered[i].info, targetState);
          syncCardVisual(ordered[i].el, ordered[i].info.permalinkUrl);
        }
        lastToggledUrl = trackInfo.permalinkUrl;
        updateFloatingBar();
        return;
      }
    }

    toggleTrackSelection(trackInfo, targetState);
    syncCardVisual(card, trackInfo.permalinkUrl);
    lastToggledUrl = trackInfo.permalinkUrl;
    updateFloatingBar();
  }

  function injectCheckboxes() {
    if (activePageMode === 'likes') {
      // OK
    } else if (activePageMode === 'playlist' && activePlaylistContext) {
      // OK
    } else {
      return;
    }

    const isPlaylist = activePageMode === 'playlist';
    const cards = findTrackCards();
    for (const card of cards) {
      if (card.classList.contains('scms-row-removed')) continue;
      const trackInfo = extractTrackFromCard(card);
      if (!trackInfo) continue;

      const host = isPlaylist
        ? card
        : card.querySelector(
            '.playableTile__artwork, .audibleTile__artwork, .sound__artwork'
          ) || card;

      if (!host.classList.contains('scms-card-relative')) {
        host.classList.add('scms-card-relative');
      }
      if (isPlaylist) {
        card.classList.add('scms-playlist-row');
      }

      let btn = host.querySelector(':scope > .scms-checkbox-btn');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `scms-checkbox-btn${
          isPlaylist ? ' scms-checkbox-inline' : ''
        }`;
        btn.title = isPlaylist
          ? '플레이리스트에서 제거할 곡 선택 (Shift+클릭 범위 선택)'
          : '플레이리스트 추가용 선택 (Shift+클릭 범위 선택)';
        btn.setAttribute('aria-label', `${trackInfo.title || '트랙'} 선택`);
        btn.appendChild(createCheckSvg());
        btn.addEventListener('click', (e) => {
          const latestInfo = extractTrackFromCard(card) || trackInfo;
          handleCheckboxClick(e, card, latestInfo);
        });
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        host.appendChild(btn);
      }

      card.dataset.scmsUrl = trackInfo.permalinkUrl;
      syncCardVisual(card, trackInfo.permalinkUrl);
    }
  }

  function removeInjectedCheckboxes() {
    document.querySelectorAll('.scms-checkbox-btn').forEach((el) => el.remove());
    document
      .querySelectorAll('.scms-card-selected')
      .forEach((el) => el.classList.remove('scms-card-selected'));
    document
      .querySelectorAll('.scms-playlist-row')
      .forEach((el) => el.classList.remove('scms-playlist-row'));
  }

  function syncAllVisibleCards() {
    const cards = findTrackCards();
    for (const card of cards) {
      const url = card.dataset.scmsUrl || extractTrackFromCard(card)?.permalinkUrl;
      if (url) syncCardVisual(card, url);
    }
  }

  function selectAllVisible() {
    const cards = findTrackCards();
    for (const card of cards) {
      if (card.classList.contains('scms-row-removed')) continue;
      const info = extractTrackFromCard(card);
      if (info) {
        selectedTracks.set(info.permalinkUrl, info);
      }
    }
    syncAllVisibleCards();
    updateFloatingBar();
  }

  function clearSelection() {
    selectedTracks.clear();
    lastToggledUrl = null;
    syncAllVisibleCards();
    updateFloatingBar();
  }

  function ensureFloatingBar() {
    if (barEl) return barEl;

    barEl = document.createElement('div');
    barEl.className = 'scms-bar';
    barEl.innerHTML = `
      <span class="scms-bar-count" data-role="count">0곡 선택됨</span>
      <button type="button" class="scms-btn scms-btn-ghost" data-role="select-all">보이는 곡 전체 선택</button>
      <button type="button" class="scms-btn scms-btn-ghost" data-role="clear">선택 해제</button>
      <button type="button" class="scms-btn scms-btn-primary" data-role="action">플레이리스트에 추가</button>
    `;

    barEl
      .querySelector('[data-role="select-all"]')
      .addEventListener('click', selectAllVisible);
    barEl
      .querySelector('[data-role="clear"]')
      .addEventListener('click', clearSelection);
    barEl.querySelector('[data-role="action"]').addEventListener('click', () => {
      if (activePageMode === 'playlist') {
        openRemoveConfirmModal();
      } else {
        openPlaylistModal();
      }
    });

    document.body.appendChild(barEl);
    return barEl;
  }

  function updateFloatingBar() {
    const canShow =
      activePageMode === 'likes' ||
      (activePageMode === 'playlist' && Boolean(activePlaylistContext));

    if (!canShow) {
      if (barEl) barEl.classList.remove('is-visible');
      return;
    }

    const bar = ensureFloatingBar();
    const count = selectedTracks.size;
    bar.querySelector('[data-role="count"]').textContent = `${count}곡 선택됨`;

    const actionBtn = bar.querySelector('[data-role="action"]');
    if (activePageMode === 'playlist') {
      actionBtn.textContent = '플레이리스트에서 제거';
      actionBtn.className = 'scms-btn scms-btn-danger';
    } else {
      actionBtn.textContent = '플레이리스트에 추가';
      actionBtn.className = 'scms-btn scms-btn-primary';
    }

    bar.classList.toggle('is-visible', count > 0);
  }

  function showToast(
    message,
    type = 'success',
    linkUrl = null,
    linkLabel = '보기',
    actionBtnLabel = null,
    onActionClick = null
  ) {
    const existing = document.querySelector('.scms-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = `scms-toast is-${type}`;
    toast.textContent = message;

    if (linkUrl) {
      const a = document.createElement('a');
      a.href = linkUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = linkLabel;
      toast.appendChild(a);
    }

    if (actionBtnLabel && onActionClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scms-toast-action';
      btn.textContent = actionBtnLabel;
      btn.addEventListener('click', onActionClick);
      toast.appendChild(btn);
    }

    document.body.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 6500);
  }

  async function resolveSelectedTrackIds() {
    const entries = Array.from(selectedTracks.values());
    const missingUrls = entries
      .filter((item) => !trackCache.has(item.permalinkUrl))
      .map((item) => item.permalinkUrl);

    if (missingUrls.length > 0) {
      await resolveTracksByUrls(missingUrls);
    }

    const resolvedIds = [];
    const failedTitles = [];
    for (const item of entries) {
      const cached = trackCache.get(item.permalinkUrl);
      if (cached?.id) {
        resolvedIds.push(cached.id);
      } else {
        failedTitles.push(item.title || item.permalinkUrl);
      }
    }

    return { resolvedIds, failedTitles };
  }

  function closeModal() {
    if (modalKeydownHandler) {
      document.removeEventListener('keydown', modalKeydownHandler);
      modalKeydownHandler = null;
    }
    if (modalBackdropEl) {
      modalBackdropEl.remove();
      modalBackdropEl = null;
    }
  }

  function attachModalEscapeHandler() {
    if (modalKeydownHandler) {
      document.removeEventListener('keydown', modalKeydownHandler);
    }
    modalKeydownHandler = (e) => {
      if (e.key === 'Escape') {
        closeModal();
      }
    };
    document.addEventListener('keydown', modalKeydownHandler);
  }

  function renderSelectedPreviewList(
    containerEl,
    existingTrackIdSet,
    onRemoveTrack
  ) {
    containerEl.innerHTML = '';
    if (selectedTracks.size === 0) {
      containerEl.innerHTML = '<div class="scms-preview-empty">선택된 트랙이 없습니다.</div>';
      return;
    }

    for (const item of selectedTracks.values()) {
      const row = document.createElement('div');
      row.className = 'scms-preview-row';

      const infoWrap = document.createElement('div');
      infoWrap.className = 'scms-preview-info';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'scms-preview-title';
      titleSpan.textContent = item.title || item.permalinkUrl;
      infoWrap.appendChild(titleSpan);

      if (item.artist) {
        const artistSpan = document.createElement('span');
        artistSpan.className = 'scms-preview-artist';
        artistSpan.textContent = item.artist;
        infoWrap.appendChild(artistSpan);
      }

      const cached = trackCache.get(item.permalinkUrl);
      const isDuplicate =
        Boolean(existingTrackIdSet) &&
        Boolean(cached?.id) &&
        existingTrackIdSet.has(cached.id);

      if (isDuplicate) {
        const dupBadge = document.createElement('span');
        dupBadge.className = 'scms-dup-badge';
        dupBadge.textContent = '이미 있음';
        row.appendChild(infoWrap);
        row.appendChild(dupBadge);
      } else {
        row.appendChild(infoWrap);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'scms-preview-remove';
      removeBtn.title = '선택에서 제외';
      removeBtn.setAttribute('aria-label', `${item.title || '트랙'} 선택 제외`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => onRemoveTrack(item.permalinkUrl));

      row.appendChild(removeBtn);
      containerEl.appendChild(row);
    }
  }

  async function openPlaylistModal() {
    if (selectedTracks.size === 0) return;
    closeModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'scms-modal-backdrop';
    backdrop.innerHTML = `
      <div class="scms-modal" role="dialog" aria-modal="true" aria-label="플레이리스트에 추가">
        <div class="scms-modal-header">
          <h3 class="scms-modal-title" data-role="modal-title">선택한 ${selectedTracks.size}곡을 플레이리스트에 추가</h3>
          <button type="button" class="scms-modal-close" aria-label="닫기">&times;</button>
        </div>
        <div class="scms-preview-section">
          <button type="button" class="scms-preview-toggle" data-role="preview-toggle">
            <span data-role="preview-label">선택한 트랙 목록 (${selectedTracks.size}곡)</span>
            <span data-role="preview-arrow">▾</span>
          </button>
          <div class="scms-preview-list" data-role="preview-list"></div>
        </div>
        <div class="scms-tabs">
          <button type="button" class="scms-tab is-active" data-tab="existing">기존 플레이리스트</button>
          <button type="button" class="scms-tab" data-tab="create">새 플레이리스트 만들기</button>
        </div>
        <div class="scms-modal-body">
          <div data-panel="existing">
            <input type="text" class="scms-input" data-role="search" placeholder="플레이리스트 검색..." />
            <div class="scms-playlist-list" data-role="list">
              <div class="scms-empty">플레이리스트를 불러오는 중...</div>
            </div>
            <div class="scms-dup-summary" data-role="dup-summary" style="display:none;"></div>
            <label class="scms-checkbox-row">
              <input type="checkbox" data-role="dedupe" checked />
              <span>이미 플레이리스트에 있는 트랙은 건너뛰기</span>
            </label>
          </div>
          <div data-panel="create" style="display:none;">
            <label class="scms-field-label" for="scms-new-title">새 플레이리스트 제목</label>
            <input id="scms-new-title" type="text" class="scms-input" data-role="new-title" placeholder="예: 2026 개러지 믹스" />
            <span class="scms-field-label">공개 설정</span>
            <div class="scms-radio-group">
              <label><input type="radio" name="scms-sharing" value="private" checked /> 비공개 (Private)</label>
              <label><input type="radio" name="scms-sharing" value="public" /> 공개 (Public)</label>
            </div>
          </div>
          <div class="scms-status-msg" data-role="error" style="display:none;"></div>
        </div>
        <div class="scms-modal-footer">
          <button type="button" class="scms-btn scms-btn-ghost" data-role="cancel">취소</button>
          <button type="button" class="scms-btn scms-btn-primary" data-role="submit" disabled>추가하기</button>
        </div>
      </div>
    `;

    modalBackdropEl = backdrop;
    document.body.appendChild(backdrop);
    attachModalEscapeHandler();

    let activeTab = 'existing';
    let playlists = [];
    let selectedPlaylistId = null;
    let submitting = false;
    let previewExpanded = true;
    const playlistTrackIdsCache = new Map(); // playlistId -> Set<trackId>

    const modalTitleEl = backdrop.querySelector('[data-role="modal-title"]');
    const previewToggleBtn = backdrop.querySelector('[data-role="preview-toggle"]');
    const previewLabelEl = backdrop.querySelector('[data-role="preview-label"]');
    const previewArrowEl = backdrop.querySelector('[data-role="preview-arrow"]');
    const previewListEl = backdrop.querySelector('[data-role="preview-list"]');
    const closeBtn = backdrop.querySelector('.scms-modal-close');
    const cancelBtn = backdrop.querySelector('[data-role="cancel"]');
    const submitBtn = backdrop.querySelector('[data-role="submit"]');
    const searchInput = backdrop.querySelector('[data-role="search"]');
    const listEl = backdrop.querySelector('[data-role="list"]');
    const dupSummaryEl = backdrop.querySelector('[data-role="dup-summary"]');
    const dedupeCheckbox = backdrop.querySelector('[data-role="dedupe"]');
    const newTitleInput = backdrop.querySelector('[data-role="new-title"]');
    const errorEl = backdrop.querySelector('[data-role="error"]');
    const tabs = backdrop.querySelectorAll('.scms-tab');
    const existingPanel = backdrop.querySelector('[data-panel="existing"]');
    const createPanel = backdrop.querySelector('[data-panel="create"]');

    function setError(msg, captchaUrl = null) {
      errorEl.innerHTML = '';
      if (!msg) {
        errorEl.style.display = 'none';
        return;
      }
      errorEl.style.display = 'block';
      const span = document.createElement('span');
      span.textContent = msg;
      errorEl.appendChild(span);

      if (captchaUrl) {
        const link = document.createElement('a');
        link.href = captchaUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'scms-captcha-link';
        link.textContent = '보안 확인 창 열기';
        errorEl.appendChild(link);
      }
    }

    function updateDuplicateSummary() {
      if (activeTab !== 'existing' || !selectedPlaylistId) {
        dupSummaryEl.style.display = 'none';
        return;
      }
      const existingSet = playlistTrackIdsCache.get(selectedPlaylistId);
      if (!existingSet) {
        dupSummaryEl.style.display = 'block';
        dupSummaryEl.textContent = '이미 담긴 곡 여부를 확인 중...';
        return;
      }

      let resolvedCount = 0;
      let dupCount = 0;
      for (const item of selectedTracks.values()) {
        const cached = trackCache.get(item.permalinkUrl);
        if (cached?.id) {
          resolvedCount += 1;
          if (existingSet.has(cached.id)) dupCount += 1;
        }
      }

      const newCount = resolvedCount - dupCount;
      dupSummaryEl.style.display = 'block';
      if (selectedTracks.size === 0) {
        dupSummaryEl.textContent = '선택된 트랙이 없습니다.';
      } else if (dupCount > 0) {
        dupSummaryEl.textContent = dedupeCheckbox.checked
          ? `이미 담긴 곡 ${dupCount}곡 제외 → 신규 ${newCount}곡 추가 예정`
          : `이미 담긴 곡 ${dupCount}곡 포함 → 총 ${resolvedCount}곡 추가 예정`;
      } else {
        dupSummaryEl.textContent = `중복 없이 ${resolvedCount}곡 모두 새로 추가됩니다.`;
      }
    }

    function refreshPreviewAndCounts() {
      const count = selectedTracks.size;
      modalTitleEl.textContent = `선택한 ${count}곡을 플레이리스트에 추가`;
      previewLabelEl.textContent = `선택한 트랙 목록 (${count}곡)`;
      const existingSet =
        activeTab === 'existing' && selectedPlaylistId
          ? playlistTrackIdsCache.get(selectedPlaylistId) || null
          : null;
      renderSelectedPreviewList(previewListEl, existingSet, (url) => {
        selectedTracks.delete(url);
        syncCardVisualByUrl(url);
        updateFloatingBar();
        refreshPreviewAndCounts();
        updateSubmitState();
      });
      updateDuplicateSummary();
    }

    function updateSubmitState() {
      if (submitting || selectedTracks.size === 0) {
        submitBtn.disabled = true;
        return;
      }
      if (activeTab === 'existing') {
        submitBtn.disabled = !selectedPlaylistId;
        submitBtn.textContent = '추가하기';
      } else {
        submitBtn.disabled = !newTitleInput.value.trim();
        submitBtn.textContent = '만들고 추가하기';
      }
    }

    async function inspectPlaylistDuplicates(playlistId) {
      updateDuplicateSummary();
      try {
        if (!playlistTrackIdsCache.has(playlistId)) {
          const pl = await getPlaylistFull(playlistId);
          const ids = new Set(
            (pl?.tracks || [])
              .map((t) => (typeof t === 'number' ? t : t?.id))
              .filter(Boolean)
          );
          playlistTrackIdsCache.set(playlistId, ids);
        }
        // Resolve any selected tracks missing from cache so duplicate badges are accurate.
        const missing = Array.from(selectedTracks.values())
          .filter((item) => !trackCache.has(item.permalinkUrl))
          .map((item) => item.permalinkUrl);
        if (missing.length > 0) {
          await resolveTracksByUrls(missing);
        }
      } catch (err) {
        if (err?.captchaUrl) {
          setError(err.message, err.captchaUrl);
        }
      }
      if (modalBackdropEl === backdrop && selectedPlaylistId === playlistId) {
        refreshPreviewAndCounts();
      }
    }

    function renderPlaylistList(filterText = '') {
      const q = filterText.trim().toLowerCase();
      const filtered = q
        ? playlists.filter((p) => (p.title || '').toLowerCase().includes(q))
        : playlists;

      if (filtered.length === 0) {
        listEl.innerHTML = `<div class="scms-empty">${
          playlists.length === 0
            ? '생성된 플레이리스트가 없습니다. "새 플레이리스트 만들기"를 이용해보세요.'
            : '검색 결과가 없습니다.'
        }</div>`;
        return;
      }

      listEl.innerHTML = '';
      for (const pl of filtered) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `scms-playlist-item${
          pl.id === selectedPlaylistId ? ' is-selected' : ''
        }`;

        const nameWrap = document.createElement('span');
        nameWrap.className = 'scms-playlist-name';
        nameWrap.textContent = pl.title;

        const badge = document.createElement('span');
        badge.className = 'scms-badge';
        badge.textContent = pl.sharing === 'private' ? '비공개' : '공개';
        nameWrap.appendChild(badge);

        const meta = document.createElement('span');
        meta.className = 'scms-playlist-meta';
        meta.textContent = `${pl.trackCount}곡`;

        item.appendChild(nameWrap);
        item.appendChild(meta);
        item.addEventListener('click', () => {
          selectedPlaylistId = pl.id;
          renderPlaylistList(searchInput.value);
          updateSubmitState();
          refreshPreviewAndCounts();
          inspectPlaylistDuplicates(pl.id);
        });
        listEl.appendChild(item);
      }
    }

    previewToggleBtn.addEventListener('click', () => {
      previewExpanded = !previewExpanded;
      previewListEl.style.display = previewExpanded ? 'flex' : 'none';
      previewArrowEl.textContent = previewExpanded ? '▾' : '▸';
    });

    dedupeCheckbox.addEventListener('change', updateDuplicateSummary);

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        activeTab = tab.dataset.tab;
        tabs.forEach((t) => t.classList.toggle('is-active', t === tab));
        existingPanel.style.display = activeTab === 'existing' ? 'block' : 'none';
        createPanel.style.display = activeTab === 'create' ? 'block' : 'none';
        setError('');
        refreshPreviewAndCounts();
        updateSubmitState();
        if (activeTab === 'create') newTitleInput.focus();
      });
    });

    searchInput.addEventListener('input', () => renderPlaylistList(searchInput.value));
    newTitleInput.addEventListener('input', updateSubmitState);
    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    submitBtn.addEventListener('click', async () => {
      if (submitting || selectedTracks.size === 0) return;
      submitting = true;
      setError('');
      submitBtn.textContent = '트랙 처리 중...';
      updateSubmitState();

      try {
        const { resolvedIds, failedTitles } = await resolveSelectedTrackIds();
        if (resolvedIds.length === 0) {
          throw new Error(
            '선택한 트랙의 ID를 확인하지 못했습니다. 삭제되었거나 비공개 트랙일 수 있습니다.'
          );
        }

        if (activeTab === 'existing') {
          const result = await addTracksToPlaylist({
            playlistId: selectedPlaylistId,
            trackIds: resolvedIds,
            dedupe: dedupeCheckbox.checked,
          });

          const skippedMsg =
            result.skippedCount > 0 ? ` (중복 ${result.skippedCount}곡 건너뜀)` : '';
          const failMsg =
            failedTitles.length > 0 ? ` / ${failedTitles.length}곡 확인 실패` : '';
          closeModal();
          clearSelection();
          showToast(
            `'${result.playlistTitle}'에 ${result.addedCount}곡 추가 완료${skippedMsg}${failMsg}`,
            'success',
            result.permalinkUrl,
            '플레이리스트 열기'
          );
        } else {
          const sharing =
            backdrop.querySelector('input[name="scms-sharing"]:checked')?.value ||
            'private';
          const result = await createPlaylistWithTracks({
            title: newTitleInput.value.trim(),
            sharing,
            trackIds: resolvedIds,
          });
          closeModal();
          clearSelection();
          showToast(
            `새 플레이리스트 '${result.playlist.title}' 생성 및 ${result.addedCount}곡 추가 완료`,
            'success',
            result.playlist.permalinkUrl,
            '플레이리스트 열기'
          );
        }
      } catch (err) {
        setError(
          err?.message || '플레이리스트 업데이트 중 오류가 발생했습니다.',
          err?.captchaUrl || null
        );
        submitting = false;
        updateSubmitState();
      }
    });

    refreshPreviewAndCounts();

    try {
      playlists = await getMyPlaylists();
      renderPlaylistList();
    } catch (err) {
      listEl.innerHTML = '';
      setError(
        err?.message || '플레이리스트 목록을 불러오지 못했습니다.',
        err?.captchaUrl || null
      );
    }
  }

  async function openRemoveConfirmModal() {
    if (selectedTracks.size === 0 || !activePlaylistContext) return;
    closeModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'scms-modal-backdrop';
    backdrop.innerHTML = `
      <div class="scms-modal" role="dialog" aria-modal="true" aria-label="플레이리스트에서 제거">
        <div class="scms-modal-header">
          <h3 class="scms-modal-title" data-role="modal-title">플레이리스트에서 ${selectedTracks.size}곡 제거</h3>
          <button type="button" class="scms-modal-close" aria-label="닫기">&times;</button>
        </div>
        <div class="scms-modal-body">
          <p class="scms-confirm-desc" data-role="desc"></p>
          <div class="scms-preview-list scms-preview-list-tall" data-role="preview-list"></div>
          <div class="scms-status-msg" data-role="error" style="display:none;"></div>
        </div>
        <div class="scms-modal-footer">
          <button type="button" class="scms-btn scms-btn-ghost" data-role="cancel">취소</button>
          <button type="button" class="scms-btn scms-btn-danger" data-role="submit">제거하기</button>
        </div>
      </div>
    `;

    modalBackdropEl = backdrop;
    document.body.appendChild(backdrop);
    attachModalEscapeHandler();

    let submitting = false;
    const modalTitleEl = backdrop.querySelector('[data-role="modal-title"]');
    const descEl = backdrop.querySelector('[data-role="desc"]');
    const previewListEl = backdrop.querySelector('[data-role="preview-list"]');
    const errorEl = backdrop.querySelector('[data-role="error"]');
    const closeBtn = backdrop.querySelector('.scms-modal-close');
    const cancelBtn = backdrop.querySelector('[data-role="cancel"]');
    const submitBtn = backdrop.querySelector('[data-role="submit"]');

    function setError(msg, captchaUrl = null) {
      errorEl.innerHTML = '';
      if (!msg) {
        errorEl.style.display = 'none';
        return;
      }
      errorEl.style.display = 'block';
      const span = document.createElement('span');
      span.textContent = msg;
      errorEl.appendChild(span);
      if (captchaUrl) {
        const link = document.createElement('a');
        link.href = captchaUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'scms-captcha-link';
        link.textContent = '보안 확인 창 열기';
        errorEl.appendChild(link);
      }
    }

    function refreshPreview() {
      const count = selectedTracks.size;
      modalTitleEl.textContent = `플레이리스트에서 ${count}곡 제거`;
      descEl.textContent = `'${activePlaylistContext.title}' 플레이리스트에서 아래 ${count}곡을 제거합니다.`;
      submitBtn.disabled = submitting || count === 0;
      renderSelectedPreviewList(previewListEl, null, (url) => {
        selectedTracks.delete(url);
        syncCardVisualByUrl(url);
        updateFloatingBar();
        refreshPreview();
      });
    }

    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    submitBtn.addEventListener('click', async () => {
      if (submitting || selectedTracks.size === 0) return;
      submitting = true;
      setError('');
      submitBtn.disabled = true;
      submitBtn.textContent = '제거 중...';

      try {
        const targetUrls = new Set(selectedTracks.keys());
        const { resolvedIds } = await resolveSelectedTrackIds();
        if (resolvedIds.length === 0) {
          throw new Error('제거할 트랙의 ID를 확인하지 못했습니다.');
        }

        const result = await removeTracksFromPlaylist({
          playlistId: activePlaylistContext.id,
          trackIds: resolvedIds,
        });

        for (const card of findTrackCards()) {
          const url = card.dataset.scmsUrl || extractTrackFromCard(card)?.permalinkUrl;
          if (url && targetUrls.has(url)) {
            card.classList.add('scms-row-removed');
            card.classList.remove('scms-card-selected');
            const btn = card.querySelector('.scms-checkbox-btn');
            if (btn) btn.remove();
          }
        }

        closeModal();
        clearSelection();
        showToast(
          `'${result.playlistTitle}'에서 ${result.removedCount}곡 제거 완료 (남은 ${result.remainingCount}곡)`,
          'success',
          null,
          null,
          '페이지 새로고침',
          () => window.location.reload()
        );
      } catch (err) {
        setError(
          err?.message || '트랙 제거 중 오류가 발생했습니다.',
          err?.captchaUrl || null
        );
        submitting = false;
        submitBtn.textContent = '제거하기';
        refreshPreview();
      }
    });

    refreshPreview();
  }

  async function prefetchLikesIfNeeded() {
    if (prefetchedForSession) return;
    prefetchedForSession = true;
    try {
      await prefetchLikesMap(3);
    } catch {
      prefetchedForSession = false;
    }
  }

  async function initPlaylistPageContext(pathname) {
    activePlaylistContext = null;
    try {
      const setUrl = `https://soundcloud.com${pathname.replace(/\/+$/, '')}`;
      const [me, resolved] = await Promise.all([
        getCurrentUser(),
        apiV2Fetch(`/resolve?url=${encodeURIComponent(setUrl)}`),
      ]);
      if (window.location.pathname !== pathname) return;
      if (resolved?.kind === 'playlist' && resolved?.user_id === me.id) {
        activePlaylistContext = {
          id: resolved.id,
          title: resolved.title,
          permalinkUrl: resolved.permalink_url,
          pathname,
        };
        for (const track of resolved.tracks || []) {
          if (track?.id && track?.permalink_url) {
            const norm = normalizeApiTrackUrl(track.permalink_url);
            trackCache.set(norm, {
              id: track.id,
              title: track.title || '',
              artist: track.user?.username || '',
              artworkUrl: track.artwork_url || track.user?.avatar_url || null,
              permalinkUrl: norm,
            });
          }
        }
        scheduleScan();
      }
    } catch {
      activePlaylistContext = null;
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      injectCheckboxes();
      updateFloatingBar();
    });
  }

  function cleanupPageUi() {
    if (barEl) barEl.classList.remove('is-visible');
    closeModal();
    removeInjectedCheckboxes();
  }

  function isIgnoredMutation(mutation) {
    const target = mutation.target;
    if (target instanceof Element) {
      if (
        target.closest('.scms-bar, .scms-modal-backdrop, .scms-toast, .playControls')
      ) {
        return true;
      }
    }
    if (mutation.addedNodes.length === 0) return true;
    for (const node of mutation.addedNodes) {
      if (
        node instanceof Element &&
        !node.classList.contains('scms-checkbox-btn') &&
        !node.closest('.scms-bar, .scms-modal-backdrop, .scms-toast, .playControls')
      ) {
        return false;
      }
    }
    return true;
  }

  function startObserver() {
    if (observer) observer.disconnect();
    observer = new MutationObserver((mutations) => {
      if (
        activePageMode !== 'likes' &&
        !(activePageMode === 'playlist' && activePlaylistContext)
      ) {
        return;
      }
      if (mutations.every(isIgnoredMutation)) return;
      scheduleScan();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  function handleRouteCheck() {
    const currentPath = window.location.pathname;
    if (currentPath === lastPathname) return;

    lastPathname = currentPath;
    activePageMode = getPageMode(currentPath);
    activePlaylistContext = null;
    selectedTracks.clear();
    lastToggledUrl = null;
    cleanupPageUi();

    if (activePageMode === 'likes') {
      prefetchLikesIfNeeded();
      scheduleScan();
    } else if (activePageMode === 'playlist') {
      initPlaylistPageContext(currentPath);
    }
  }

  startObserver();
  handleRouteCheck();

  window.addEventListener('popstate', handleRouteCheck);
  setInterval(handleRouteCheck, 500);
})();
