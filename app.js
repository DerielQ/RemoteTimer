const urlParams = new URLSearchParams(window.location.search);
const STORAGE_PREFIX = 'stagetimer_pro_v2_';
const FB_CONFIG_KEY = STORAGE_PREFIX + 'firebase_config';
const ROOMS_INDEX_KEY = STORAGE_PREFIX + 'rooms_index';

const encodedFbCfg = urlParams.get('fbcfg');
if (encodedFbCfg) {
  try {
    const parsedFbCfg = JSON.parse(decodeURIComponent(encodedFbCfg));
    if (parsedFbCfg && parsedFbCfg.databaseURL) {
      localStorage.setItem(FB_CONFIG_KEY, JSON.stringify(parsedFbCfg));
    }
  } catch {}
}

const VIEWS = [
  { id: 'controller', label: 'Controller', desc: 'Full rundown & live controls' },
  { id: 'operator', label: 'Operator', desc: 'Large show-caller transport buttons' },
  { id: 'viewer', label: 'Viewer', desc: 'Stage confidence monitor' },
  { id: 'agenda', label: 'Agenda', desc: 'Live schedule & cues' },
  { id: 'moderator', label: 'Moderator', desc: 'Stage cues & Q&A approval' },
  { id: 'questions', label: 'Questions', desc: 'Audience Q&A submission' }
];

const DEFAULT_TIMERS = [
  { id: 't1', title: 'Keynote · Kevin', durationMs: 20 * 60 * 1000, warnSec: 180, dangerSec: 60, tag: 'CAM 1', autoStart: true },
  { id: 't2', title: 'Panel · Amara', durationMs: 30 * 60 * 1000, warnSec: 300, dangerSec: 90, tag: 'PANEL', autoStart: true },
  { id: 't3', title: 'Q&A · Joon', durationMs: 10 * 60 * 1000, warnSec: 120, dangerSec: 30, tag: 'MIC', autoStart: false }
];

let fbSdk = null;
async function loadFirebaseSdk() {
  if (fbSdk) return fbSdk;
  const [appMod, dbMod] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js')
  ]);
  fbSdk = { ...appMod, ...dbMod };
  return fbSdk;
}

function sanitizeRoom(raw) {
  const cleaned = (raw || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  return cleaned || 'DEMO-EVENT';
}

function generateRoomCodeFromName(name) {
  const base = (name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 18);
  const suffix = Math.random().toString(36).substring(2, 6).toUpperCase();
  return base ? `${base}-${suffix}` : `EVENT-${suffix}`;
}

function loadRoomsIndex() {
  try {
    const raw = localStorage.getItem(ROOMS_INDEX_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function saveRoomsIndex(indexObj) {
  try {
    localStorage.setItem(ROOMS_INDEX_KEY, JSON.stringify(indexObj));
  } catch {}
}

let roomsIndex = loadRoomsIndex();
let currentRoom = sanitizeRoom(urlParams.get('room') || localStorage.getItem(STORAGE_PREFIX + 'last_room') || 'DEMO-EVENT');
let currentView = VIEWS.some(v => v.id === urlParams.get('view')) ? urlParams.get('view') : 'controller';
let mirrorViewer = false;
let pseudoFullscreen = false;
let isRemoteApplying = false;
let isRendering = false;
let editingTimerIndex = null;
let insertAfterIndex = null;
let draggedTimerIndex = null;
let cloudSaveLabel = null;

let fbDb = null;
let fbRoomRef = null;
let fbIndexRef = null;
let fbStatus = 'local-only';

function syncRoomsIndexToCloud() {
  if (fbIndexRef && fbSdk) {
    fbSdk.set(fbIndexRef, roomsIndex).catch(() => {});
  }
}

function ensureRoomInIndex(code, customName) {
  const clean = sanitizeRoom(code);
  if (!roomsIndex[clean]) {
    roomsIndex[clean] = {
      code: clean,
      name: (customName || clean).trim(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  } else if (customName && customName.trim()) {
    roomsIndex[clean].name = customName.trim();
    roomsIndex[clean].updatedAt = Date.now();
  }
  saveRoomsIndex(roomsIndex);
  syncRoomsIndexToCloud();
}

function createInitialState(eventName) {
  const now = Date.now();
  return {
    eventName: eventName || currentRoom,
    updatedAt: now,
    activeIndex: 0,
    running: false,
    startedAt: null,
    remainingMs: DEFAULT_TIMERS[0].durationMs,
    timers: JSON.parse(JSON.stringify(DEFAULT_TIMERS)),
    messages: [
      { id: 'm1', text: 'Please wrap up', color: 'amber', bold: true, uppercase: false }
    ],
    activeMessageId: null,
    focusMessage: false,
    blackout: false,
    flashCount: 0,
    questions: []
  };
}

function roomStorageKey(room) {
  return `${STORAGE_PREFIX}state_${room}`;
}

function loadLocalState(room) {
  try {
    const raw = localStorage.getItem(roomStorageKey(room));
    const metaName = roomsIndex[room]?.name || room;
    if (!raw) return createInitialState(metaName);
    const parsed = JSON.parse(raw);
    const resolvedName = parsed.eventName && parsed.eventName !== 'Demo Event'
      ? parsed.eventName
      : metaName;
    const base = createInitialState(resolvedName);
    const mergedTimers = Array.isArray(parsed.timers) && parsed.timers.length > 0
      ? parsed.timers
      : base.timers;
    return { ...base, ...parsed, eventName: resolvedName, timers: mergedTimers };
  } catch {
    return createInitialState(roomsIndex[room]?.name || room);
  }
}

function saveLocalState(room, nextState) {
  try {
    localStorage.setItem(roomStorageKey(room), JSON.stringify(nextState));
  } catch {}
}

ensureRoomInIndex(currentRoom, roomsIndex[currentRoom]?.name || currentRoom);
let state = loadLocalState(currentRoom);

let bc = null;
function setupBroadcastChannel(room) {
  if (bc) bc.close();
  if ('BroadcastChannel' in window) {
    bc = new BroadcastChannel(`stagetimer_bc_${room}`);
    bc.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'STATE_SYNC' && ev.data.payload) {
        applyIncomingState(ev.data.payload, 'tab');
      }
    };
  }
}

window.addEventListener('storage', (e) => {
  if (e.key === roomStorageKey(currentRoom) && e.newValue) {
    try {
      applyIncomingState(JSON.parse(e.newValue), 'storage');
    } catch {}
  } else if (e.key === ROOMS_INDEX_KEY && e.newValue) {
    roomsIndex = { ...loadRoomsIndex(), ...roomsIndex };
    saveRoomsIndex(roomsIndex);
    renderRoomsModalList();
  }
});

document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    pseudoFullscreen = false;
  }
  if (currentView === 'viewer') render();
});

function getSavedFirebaseConfig() {
  try {
    const raw = localStorage.getItem(FB_CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function connectFirebase(room) {
  if (fbRoomRef && fbSdk) {
    fbSdk.off(fbRoomRef);
    fbRoomRef = null;
  }
  if (fbIndexRef && fbSdk) {
    fbSdk.off(fbIndexRef);
    fbIndexRef = null;
  }

  const cfg = getSavedFirebaseConfig();
  if (!cfg || !cfg.databaseURL) {
    fbStatus = 'local-only';
    renderHeaderStatus();
    return;
  }

  fbStatus = 'connecting';
  renderHeaderStatus();

  try {
    const sdk = await loadFirebaseSdk();
    for (const app of sdk.getApps()) {
      await sdk.deleteApp(app);
    }
    const fbApp = sdk.initializeApp(cfg);
    fbDb = sdk.getDatabase(fbApp);

    fbIndexRef = sdk.ref(fbDb, 'roomsIndex');
    sdk.onValue(fbIndexRef, (snap) => {
      const remoteIndex = snap.val();
      if (remoteIndex && typeof remoteIndex === 'object') {
        const merged = { ...remoteIndex, ...roomsIndex };
        for (const [k, remoteEntry] of Object.entries(remoteIndex)) {
          const localEntry = roomsIndex[k];
          if (!localEntry || (remoteEntry?.updatedAt || 0) >= (localEntry?.updatedAt || 0)) {
            merged[k] = remoteEntry;
          }
        }
        roomsIndex = merged;
        saveRoomsIndex(roomsIndex);
        renderRoomsModalList();
        render();
      }
    });

    fbRoomRef = sdk.ref(fbDb, `rooms/${room}/state`);
    sdk.onValue(fbRoomRef, (snapshot) => {
      const val = snapshot.val();
      if (val && typeof val.updatedAt === 'number') {
        fbStatus = 'connected';
        if (val.eventName && val.eventName !== 'Demo Event') {
          ensureRoomInIndex(room, val.eventName);
        }
        applyIncomingState(val, 'firebase');
      } else {
        fbStatus = 'connected';
        renderHeaderStatus();
      }
    }, (err) => {
      console.error('Firebase sync error:', err);
      fbStatus = 'error';
      renderHeaderStatus();
    });
  } catch (err) {
    console.error('Firebase init error:', err);
    fbStatus = 'error';
    renderHeaderStatus();
  }
}

async function saveRoomToFirebase() {
  const rawName = roomsIndex[currentRoom]?.name || state.eventName || currentRoom;
  const resolvedName = (rawName && rawName !== 'Demo Event') ? rawName : currentRoom;
  const snapshotState = {
    ...state,
    eventName: resolvedName,
    updatedAt: Date.now()
  };

  state = snapshotState;
  saveLocalState(currentRoom, snapshotState);
  ensureRoomInIndex(currentRoom, resolvedName);

  if (bc) {
    bc.postMessage({ type: 'STATE_SYNC', payload: snapshotState });
  }

  const cfg = getSavedFirebaseConfig();
  if (!cfg || !cfg.databaseURL) {
    fbStatus = 'local-only';
    cloudSaveLabel = 'Saved Locally';
    render();
    setTimeout(() => {
      cloudSaveLabel = null;
      render();
    }, 1800);
    return;
  }

  try {
    if (!fbDb || !fbRoomRef || !fbSdk) {
      await connectFirebase(currentRoom);
    }
    if (fbRoomRef && fbSdk) {
      await fbSdk.set(fbRoomRef, snapshotState);
      syncRoomsIndexToCloud();
      fbStatus = 'connected';
      cloudSaveLabel = 'Saved!';
    } else {
      fbStatus = 'error';
      cloudSaveLabel = 'Save Failed';
    }
  } catch (err) {
    console.error('Manual Firebase save error:', err);
    fbStatus = 'error';
    cloudSaveLabel = 'Save Failed';
  }

  render();
  setTimeout(() => {
    cloudSaveLabel = null;
    render();
  }, 1800);
}

function pushState(nextState) {
  nextState.updatedAt = Date.now();
  state = nextState;
  saveLocalState(currentRoom, nextState);

  if (roomsIndex[currentRoom]) {
    roomsIndex[currentRoom].updatedAt = nextState.updatedAt;
    if (nextState.eventName && nextState.eventName !== 'Demo Event') {
      roomsIndex[currentRoom].name = nextState.eventName;
    }
    saveRoomsIndex(roomsIndex);
  }

  if (bc && !isRemoteApplying) {
    bc.postMessage({ type: 'STATE_SYNC', payload: nextState });
  }

  if (fbRoomRef && fbSdk && !isRemoteApplying) {
    fbSdk.set(fbRoomRef, nextState).catch((err) => {
      console.error('Firebase push failed:', err);
      fbStatus = 'error';
      renderHeaderStatus();
    });
  }

  render();
}

function applyIncomingState(incoming, source) {
  if (!incoming || typeof incoming.updatedAt !== 'number') return;
  if (source !== 'firebase' && incoming.updatedAt <= (state.updatedAt || 0)) return;

  const prevFlash = state.flashCount || 0;
  const fallbackName = roomsIndex[currentRoom]?.name || currentRoom;
  const resolvedName = incoming.eventName && incoming.eventName !== 'Demo Event'
    ? incoming.eventName
    : fallbackName;

  const base = createInitialState(resolvedName);
  const mergedTimers = Array.isArray(incoming.timers) && incoming.timers.length > 0
    ? incoming.timers
    : base.timers;

  isRemoteApplying = true;
  state = {
    ...base,
    ...incoming,
    eventName: resolvedName,
    timers: mergedTimers
  };
  saveLocalState(currentRoom, state);
  isRemoteApplying = false;

  render();

  if ((state.flashCount || 0) > prevFlash) {
    triggerFlashVisual();
  }
}

function triggerFlashVisual() {
  const stage = document.getElementById('viewer-stage-box') || document.body;
  stage.animate(
    [
      {
        backgroundColor: '#09090b',
        boxShadow: 'inset 0 0 0 0 rgba(251, 191, 36, 0)'
      },
      {
        backgroundColor: 'rgba(251, 191, 36, 0.24)',
        boxShadow: 'inset 0 0 110px rgba(251, 191, 36, 0.65)'
      },
      {
        backgroundColor: 'rgba(239, 68, 68, 0.24)',
        boxShadow: 'inset 0 0 130px rgba(239, 68, 68, 0.7)'
      },
      {
        backgroundColor: 'rgba(251, 191, 36, 0.18)',
        boxShadow: 'inset 0 0 85px rgba(251, 191, 36, 0.45)'
      },
      {
        backgroundColor: '#09090b',
        boxShadow: 'inset 0 0 0 0 rgba(251, 191, 36, 0)'
      }
    ],
    {
      duration: 900,
      iterations: 2,
      easing: 'ease-out'
    }
  );
}

function toggleViewerFullscreen() {
  try {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      pseudoFullscreen = false;
      render();
      return;
    }
    if (pseudoFullscreen) {
      pseudoFullscreen = false;
      render();
      return;
    }
    const req = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
    if (req) {
      const promise = req.call(document.documentElement);
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => {
          pseudoFullscreen = true;
          render();
        });
      }
    } else {
      pseudoFullscreen = true;
      render();
    }
  } catch {
    pseudoFullscreen = !pseudoFullscreen;
    render();
  }
}

function syncUrlParams() {
  const params = new URLSearchParams(window.location.search);
  params.set('room', currentRoom);
  params.set('view', currentView);
  const newUrl = `${window.location.pathname}?${params.toString()}`;
  window.history.replaceState({}, '', newUrl);
  localStorage.setItem(STORAGE_PREFIX + 'last_room', currentRoom);
}

async function switchRoom(newRoomCode, customName) {
  const clean = sanitizeRoom(newRoomCode);
  const resolvedName = (customName && customName.trim()) || roomsIndex[clean]?.name || clean;
  ensureRoomInIndex(clean, resolvedName);
  currentRoom = clean;
  editingTimerIndex = null;
  insertAfterIndex = null;
  syncUrlParams();
  state = loadLocalState(currentRoom);
  if (customName && customName.trim()) {
    state = { ...state, eventName: resolvedName };
    saveLocalState(currentRoom, state);
  }
  setupBroadcastChannel(currentRoom);
  await connectFirebase(currentRoom);
  render();
}

async function createNewRoom(nameInput, codeInput, cloneCurrent) {
  const cleanName = (nameInput || '').trim() || 'Untitled Event';
  const code = codeInput && codeInput.trim()
    ? sanitizeRoom(codeInput)
    : generateRoomCodeFromName(cleanName);

  const prevRoom = currentRoom;
  const prevName = (roomsIndex[prevRoom]?.name && roomsIndex[prevRoom].name !== 'Demo Event')
    ? roomsIndex[prevRoom].name
    : (state.eventName && state.eventName !== 'Demo Event' ? state.eventName : prevRoom);
  ensureRoomInIndex(prevRoom, prevName);
  saveLocalState(prevRoom, { ...state, eventName: prevName, updatedAt: Date.now() });

  ensureRoomInIndex(code, cleanName);

  const baseState = cloneCurrent
    ? JSON.parse(JSON.stringify(state))
    : createInitialState(cleanName);

  const newState = {
    ...baseState,
    eventName: cleanName,
    running: false,
    startedAt: null,
    activeIndex: 0,
    remainingMs: baseState.timers?.[0]?.durationMs || DEFAULT_TIMERS[0].durationMs,
    activeMessageId: null,
    blackout: false,
    updatedAt: Date.now()
  };

  saveLocalState(code, newState);
  saveRoomsIndex(roomsIndex);

  if (fbDb && fbSdk) {
    await fbSdk.set(fbSdk.ref(fbDb, `rooms/${code}/state`), newState).catch(() => {});
    syncRoomsIndexToCloud();
  }

  await switchRoom(code, cleanName);
}

let pendingDeleteRoomCode = null;

function ensureDeleteModalElement() {
  let modal = document.getElementById('delete-room-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'delete-room-modal';
    modal.className = 'fixed inset-0 z-50 hidden items-center justify-center bg-black/75 p-4 backdrop-blur-sm';
    modal.innerHTML = `
      <div class="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-5 space-y-4 shadow-2xl">
        <div class="space-y-1">
          <h3 class="text-base font-bold text-white">Delete Room?</h3>
          <p class="text-xs text-zinc-400">
            Are you sure you want to delete <span id="delete-room-target" class="font-semibold text-white"></span>?
            This removes its local data and Firebase room state.
          </p>
        </div>
        <div class="flex items-center justify-end gap-2 pt-1">
          <button id="cancel-delete-room-btn" type="button" class="rounded-lg border border-zinc-700 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700">
            Cancel
          </button>
          <button id="confirm-delete-room-btn" type="button" class="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500">
            Delete Room
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    bindDeleteModalButtons();
  }
  return modal;
}

function closeDeleteRoomModal() {
  pendingDeleteRoomCode = null;
  const modal = document.getElementById('delete-room-modal');
  modal?.classList.add('hidden');
  modal?.classList.remove('flex');
}

function openDeleteRoomModal(code) {
  const clean = sanitizeRoom(code);
  if (Object.keys(roomsIndex).length <= 1) {
    alert('You need at least one room.');
    return;
  }

  pendingDeleteRoomCode = clean;
  const modal = ensureDeleteModalElement();
  const targetEl = document.getElementById('delete-room-target');
  const roomName = roomsIndex[clean]?.name;
  const label = (roomName && roomName !== 'Demo Event') ? `${roomName} (${clean})` : clean;

  if (targetEl) targetEl.textContent = label;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function bindDeleteModalButtons() {
  const cancelBtn = document.getElementById('cancel-delete-room-btn');
  const confirmBtn = document.getElementById('confirm-delete-room-btn');
  const modal = document.getElementById('delete-room-modal');

  if (cancelBtn && !cancelBtn.dataset.bound) {
    cancelBtn.dataset.bound = '1';
    cancelBtn.addEventListener('click', closeDeleteRoomModal);
  }

  if (confirmBtn && !confirmBtn.dataset.bound) {
    confirmBtn.dataset.bound = '1';
    confirmBtn.addEventListener('click', async () => {
      const codeToDelete = pendingDeleteRoomCode;
      closeDeleteRoomModal();
      if (codeToDelete) {
        await deleteRoom(codeToDelete);
      }
    });
  }

  if (modal && !modal.dataset.bound) {
    modal.dataset.bound = '1';
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeDeleteRoomModal();
    });
  }
}

async function deleteRoom(code) {
  const clean = sanitizeRoom(code);
  if (Object.keys(roomsIndex).length <= 1) {
    alert('You need at least one room.');
    return;
  }

  delete roomsIndex[clean];
  saveRoomsIndex(roomsIndex);
  localStorage.removeItem(roomStorageKey(clean));

  if (fbDb && fbSdk) {
    await fbSdk.remove(fbSdk.ref(fbDb, `rooms/${clean}`)).catch(() => {});
    syncRoomsIndexToCloud();
  }

  if (currentRoom === clean) {
    const nextCode = Object.keys(roomsIndex)[0] || 'DEMO-EVENT';
    await switchRoom(nextCode, roomsIndex[nextCode]?.name || nextCode);
  } else {
    renderRoomsModalList();
  }
}

function switchView(viewId) {
  if (!VIEWS.some(v => v.id === viewId)) return;
  currentView = viewId;
  syncUrlParams();
  render();
}

function computeRemainingMs(s, now = Date.now()) {
  const currentTimer = s.timers[s.activeIndex] || s.timers[0] || { durationMs: 0 };
  const baseRemaining = typeof s.remainingMs === 'number' ? s.remainingMs : currentTimer.durationMs;
  if (!s.running || !s.startedAt) {
    return baseRemaining;
  }
  return baseRemaining - (now - s.startedAt);
}

function formatClock(ms) {
  const neg = ms < 0;
  const totalSec = Math.floor(Math.abs(ms) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const prefix = neg ? '+' : '';
  if (hours > 0) {
    return `${prefix}${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${prefix}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatDurationShort(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatTotalWithHours(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const shortClock = formatDurationShort(safeMs);
  const totalMinutes = Math.round(safeMs / 60000);
  const hoursDec = (safeMs / 3600000).toFixed(1).replace(/\.0$/, '');
  return `${shortClock} (${hoursDec}h · ${totalMinutes}m)`;
}

function startTimer() {
  const now = Date.now();
  pushState({ ...state, running: true, startedAt: now, remainingMs: computeRemainingMs(state, now) });
}

function pauseTimer() {
  const now = Date.now();
  pushState({ ...state, running: false, startedAt: null, remainingMs: computeRemainingMs(state, now) });
}

function togglePlayPause() {
  if (state.running) pauseTimer();
  else startTimer();
}

function selectTimer(index, autoRun = false) {
  if (index < 0 || index >= state.timers.length) return;
  const t = state.timers[index];
  const now = Date.now();
  const shouldRun = autoRun || (state.running && t.autoStart !== false);
  pushState({
    ...state,
    activeIndex: index,
    running: shouldRun,
    startedAt: shouldRun ? now : null,
    remainingMs: t.durationMs
  });
}

function resetCurrentTimer() {
  const t = state.timers[state.activeIndex];
  if (!t) return;
  pushState({ ...state, running: false, startedAt: null, remainingMs: t.durationMs });
}

function adjustTime(deltaMs) {
  const now = Date.now();
  pushState({
    ...state,
    remainingMs: computeRemainingMs(state, now) + deltaMs,
    startedAt: state.running ? now : null
  });
}

function nextTimer() {
  if (state.activeIndex + 1 < state.timers.length) {
    selectTimer(state.activeIndex + 1, state.running);
  }
}

function prevTimer() {
  if (state.activeIndex - 1 >= 0) {
    selectTimer(state.activeIndex - 1, false);
  }
}

function toggleBlackout() {
  pushState({ ...state, blackout: !state.blackout });
}

function triggerFlash() {
  triggerFlashVisual();
  pushState({ ...state, flashCount: (state.flashCount || 0) + 1 });
}

function setActiveMessage(msgId, focus = false) {
  const nextId = state.activeMessageId === msgId && !focus ? null : msgId;
  pushState({ ...state, activeMessageId: nextId, focusMessage: nextId ? focus : false });
}

function addMessage(text, color = 'amber', bold = true, uppercase = false) {
  const clean = (text || '').trim();
  if (!clean) return;
  const currentMsgs = Array.isArray(state.messages) ? state.messages : [];
  pushState({
    ...state,
    messages: [
      ...currentMsgs,
      {
        id: 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
        text: clean,
        color: color || 'amber',
        bold: Boolean(bold),
        uppercase: Boolean(uppercase)
      }
    ]
  });
}

function deleteMessage(msgId) {
  const currentMsgs = Array.isArray(state.messages) ? state.messages : [];
  const nextMsgs = currentMsgs.filter(m => m.id !== msgId);
  const clearingActive = state.activeMessageId === msgId;
  pushState({
    ...state,
    messages: nextMsgs,
    activeMessageId: clearingActive ? null : state.activeMessageId,
    focusMessage: clearingActive ? false : state.focusMessage
  });
}

function addTimerItem(title, minutes, tag = 'CUE', insertIndex = null) {
  const cleanTitle = (title || 'Untitled Segment').trim();
  const mins = Math.max(0.1, Number(minutes) || 5);
  const newItem = {
    id: 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
    title: cleanTitle,
    durationMs: Math.round(mins * 60 * 1000),
    warnSec: 120,
    dangerSec: 30,
    tag: (tag || 'CUE').trim().toUpperCase() || 'CUE',
    autoStart: true
  };

  const nextTimers = [...state.timers];
  const targetIdx = typeof insertIndex === 'number' && insertIndex >= 0 && insertIndex <= nextTimers.length
    ? insertIndex
    : nextTimers.length;

  nextTimers.splice(targetIdx, 0, newItem);

  const nextActiveIdx = targetIdx <= state.activeIndex ? state.activeIndex + 1 : state.activeIndex;
  editingTimerIndex = null;
  insertAfterIndex = null;

  pushState({
    ...state,
    timers: nextTimers,
    activeIndex: nextActiveIdx
  });
}

function updateTimerItem(index, updates) {
  if (index < 0 || index >= state.timers.length) return;
  const oldTimer = state.timers[index];
  const cleanTitle = (updates.title || '').trim() || oldTimer.title;
  const mins = Math.max(0.1, Number(updates.minutes) || (oldTimer.durationMs / 60000));
  const nextDurationMs = Math.round(mins * 60 * 1000);
  const cleanTag = (updates.tag !== undefined ? updates.tag : oldTimer.tag || 'CUE').trim().toUpperCase() || 'CUE';

  const nextTimers = state.timers.map((t, i) =>
    i === index
      ? { ...t, title: cleanTitle, durationMs: nextDurationMs, tag: cleanTag }
      : t
  );

  let nextRemainingMs = state.remainingMs;
  if (index === state.activeIndex && !state.running) {
    nextRemainingMs = nextDurationMs;
  }

  editingTimerIndex = null;
  pushState({
    ...state,
    timers: nextTimers,
    remainingMs: nextRemainingMs
  });
}

function moveTimerItem(fromIndex, toIndex) {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.timers.length ||
    toIndex >= state.timers.length
  ) {
    return;
  }

  const nextTimers = [...state.timers];
  const [moved] = nextTimers.splice(fromIndex, 1);
  nextTimers.splice(toIndex, 0, moved);

  let nextActiveIdx = state.activeIndex;
  if (state.activeIndex === fromIndex) {
    nextActiveIdx = toIndex;
  } else if (fromIndex < state.activeIndex && toIndex >= state.activeIndex) {
    nextActiveIdx = state.activeIndex - 1;
  } else if (fromIndex > state.activeIndex && toIndex <= state.activeIndex) {
    nextActiveIdx = state.activeIndex + 1;
  }

  editingTimerIndex = null;
  insertAfterIndex = null;
  pushState({
    ...state,
    timers: nextTimers,
    activeIndex: nextActiveIdx
  });
}

function deleteTimerItem(index) {
  if (state.timers.length <= 1) return;
  const nextTimers = state.timers.filter((_, i) => i !== index);
  let nextIdx = state.activeIndex;
  if (index < state.activeIndex) {
    nextIdx = state.activeIndex - 1;
  } else if (index === state.activeIndex) {
    nextIdx = Math.min(state.activeIndex, nextTimers.length - 1);
  }

  editingTimerIndex = null;
  insertAfterIndex = null;
  pushState({
    ...state,
    timers: nextTimers,
    activeIndex: nextIdx,
    running: index === state.activeIndex ? false : state.running,
    startedAt: index === state.activeIndex ? null : state.startedAt,
    remainingMs: index === state.activeIndex ? nextTimers[nextIdx].durationMs : state.remainingMs
  });
}

function submitQuestion(author, questionText) {
  const q = (questionText || '').trim();
  if (!q) return;
  const item = {
    id: 'q_' + Date.now().toString(36),
    author: (author || 'Anonymous').trim(),
    question: q,
    approved: false,
    createdAt: Date.now()
  };
  pushState({ ...state, questions: [item, ...(state.questions || [])] });
}

function pushQuestionToStage(qId) {
  const found = (state.questions || []).find(q => q.id === qId);
  if (!found) return;
  const cueId = 'm_q_' + qId;
  const exists = state.messages.some(m => m.id === cueId);
  const nextMsgs = exists
    ? state.messages
    : [...state.messages, { id: cueId, text: `Q: ${found.question}`, color: 'emerald', bold: true, uppercase: false }];
  const nextQs = (state.questions || []).map(q => q.id === qId ? { ...q, approved: true } : q);
  pushState({ ...state, messages: nextMsgs, questions: nextQs, activeMessageId: cueId, focusMessage: true });
}

function renderHeaderStatus() {
  const el = document.getElementById('cloud-status-badge');
  if (!el) return;
  const map = {
    connected: { cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40', dot: 'bg-emerald-400', label: 'Cloud Synced' },
    connecting: { cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40', dot: 'bg-amber-400 animate-pulse', label: 'Connecting…' },
    error: { cls: 'bg-red-500/15 text-red-300 border-red-500/40', dot: 'bg-red-400', label: 'Sync Error' },
    'local-only': { cls: 'bg-zinc-800 text-zinc-300 border-zinc-700', dot: 'bg-zinc-400', label: 'Local / Tab Sync' }
  };
  const info = map[fbStatus] || map['local-only'];
  el.className = `inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${info.cls}`;
  el.innerHTML = `<span class="h-2 w-2 rounded-full ${info.dot}"></span><span>${info.label}</span>`;
}

function getTimerColorClass(remMs, timer) {
  if (state.blackout) return 'text-zinc-700';
  const sec = remMs / 1000;
  if (sec < 0) return 'text-red-500';
  if (sec <= (timer.dangerSec || 30)) return 'text-red-400';
  if (sec <= (timer.warnSec || 120)) return 'text-amber-400';
  return 'text-emerald-400';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderRoomsModalList() {
  const listEl = document.getElementById('rooms-list');
  const countEl = document.getElementById('rooms-count');
  if (!listEl) return;

  const entries = Object.values(roomsIndex).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (countEl) countEl.textContent = String(entries.length);

  listEl.innerHTML = entries.map(r => {
    const isCurrent = r.code === currentRoom;
    const displayName = (r.name && r.name !== 'Demo Event') ? r.name : r.code;
    return `
      <div class="flex items-center justify-between gap-2 rounded-xl border p-3 ${
        isCurrent ? 'border-emerald-500/60 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950'
      }">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="truncate text-sm font-semibold text-white">${escapeHtml(displayName)}</span>
            ${isCurrent ? `<span class="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">ACTIVE</span>` : ''}
          </div>
          <div class="font-mono text-xs text-zinc-400">${escapeHtml(r.code)}</div>
        </div>
        <div class="flex items-center gap-1.5">
          ${!isCurrent ? `
            <button data-open-room="${escapeHtml(r.code)}" class="open-room-btn rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">
              Switch
            </button>
          ` : ''}
          ${entries.length > 1 ? `
            <button data-del-room="${escapeHtml(r.code)}" class="del-room-btn rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-400 hover:border-red-900/60 hover:text-red-300">
              Delete
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.open-room-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      await switchRoom(btn.dataset.openRoom);
      closeRoomsModal();
    });
  });

  listEl.querySelectorAll('.del-room-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      openDeleteRoomModal(btn.dataset.delRoom);
    });
  });
}

function closeRoomsModal() {
  const m = document.getElementById('rooms-modal');
  m?.classList.add('hidden');
  m?.classList.remove('flex');
}

function updateClockDisplaysOnly() {
  const activeTimer = state.timers[state.activeIndex] || state.timers[0] || { title: 'Timer', durationMs: 600000, warnSec: 120, dangerSec: 30 };
  const remMs = computeRemainingMs(state);
  const formatted = formatClock(remMs);
  const colorCls = getTimerColorClass(remMs, activeTimer);

  ['ctrl-clock-digits', 'op-clock-digits', 'agenda-clock-digits', 'viewer-timer-digits'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = formatted;
    el.classList.remove('text-zinc-700', 'text-red-500', 'text-red-400', 'text-amber-400', 'text-emerald-400');
    el.classList.add(colorCls);
  });
}

function render() {
  if (isRendering) return;
  const app = document.getElementById('app');
  if (!app) return;

  const activeEl = document.activeElement;
  const focusedId = activeEl && app.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
    ? activeEl.id
    : null;
  const focusedValue = focusedId ? activeEl.value : null;
  const selStart = focusedId && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
  const selEnd = focusedId && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

  isRendering = true;
  const activeTimer = state.timers[state.activeIndex] || state.timers[0] || { title: 'Timer', durationMs: 600000, warnSec: 120, dangerSec: 30 };
  const remMs = computeRemainingMs(state);
  const activeMsg = state.messages.find(m => m.id === state.activeMessageId) || null;
  const totalShowMs = state.timers.reduce((acc, t) => acc + t.durationMs, 0);
  const rawName = roomsIndex[currentRoom]?.name || state.eventName || currentRoom;
  const roomMeta = {
    code: currentRoom,
    name: (rawName && rawName !== 'Demo Event') ? rawName : currentRoom
  };

  app.innerHTML = `
    <header class="sticky top-0 z-30 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur px-4 py-2.5">
      <div class="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2.5">
          <div class="flex items-center gap-2">
            <img src="./hourglass.png" alt="RemoteTimer logo" class="h-6 w-6 rounded object-contain" />
            <span class="font-bold tracking-tight text-white">Remote<span class="text-emerald-400">Timer</span></span>
          </div>

          <button id="open-rooms-modal-btn" class="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs hover:border-emerald-500/60 hover:bg-zinc-800">
            <span class="font-semibold text-white">${escapeHtml(roomMeta.name)}</span>
            <span class="font-mono text-[11px] text-emerald-400">${escapeHtml(currentRoom)}</span>
            <span class="text-zinc-400">▾</span>
          </button>

          <button id="open-sync-modal-btn" class="cursor-pointer">
            <span id="cloud-status-badge"></span>
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          ${VIEWS.map(v => `
            <button data-view="${v.id}" class="view-tab-btn rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              currentView === v.id
                ? 'bg-emerald-500 text-zinc-950 font-semibold'
                : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800 border border-zinc-800'
            }">${v.label}</button>
          `).join('')}
          <button id="open-outputs-modal-btn" class="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-700">
            Device Links
          </button>
        </div>
      </div>
    </header>
    <main class="flex-1 max-w-7xl w-full mx-auto p-4">
      ${renderCurrentView(activeTimer, remMs, activeMsg, totalShowMs, roomMeta)}
    </main>
  `;

  renderHeaderStatus();
  bindEvents();

  if (focusedId) {
    const restored = document.getElementById(focusedId);
    if (restored) {
      restored.focus();
      if (typeof focusedValue === 'string') restored.value = focusedValue;
      if (typeof selStart === 'number' && typeof selEnd === 'number' && restored.setSelectionRange) {
        try { restored.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }

  isRendering = false;
}

function renderCurrentView(activeTimer, remMs, activeMsg, totalShowMs, roomMeta) {
  if (currentView === 'viewer') return renderViewerView(activeTimer, remMs, activeMsg, roomMeta);
  if (currentView === 'operator') return renderOperatorView(activeTimer, remMs, activeMsg, roomMeta);
  if (currentView === 'agenda') return renderAgendaView(activeTimer, remMs, activeMsg, roomMeta);
  if (currentView === 'moderator') return renderModeratorView();
  if (currentView === 'questions') return renderQuestionsView(roomMeta);
  return renderControllerView(activeTimer, remMs, activeMsg, totalShowMs, roomMeta);
}

function renderViewerView(activeTimer, remMs, activeMsg, roomMeta) {
  const colorCls = getTimerColorClass(remMs, activeTimer);
  const showFocusMsg = activeMsg && state.focusMessage && !state.blackout;
  const isFullscreen = Boolean(document.fullscreenElement || pseudoFullscreen);

  return `
    <div id="viewer-stage-box" class="${
      isFullscreen
        ? 'fixed inset-0 z-[9999] w-screen h-screen bg-zinc-950 flex flex-col items-center justify-center p-6 text-center overflow-hidden'
        : 'min-h-[78vh] rounded-3xl border border-zinc-800 bg-zinc-950 flex flex-col items-center justify-center p-8 text-center relative overflow-hidden'
    } ${mirrorViewer ? '-scale-x-100' : ''}">
      ${!isFullscreen ? `
        <div class="viewer-chrome absolute top-5 left-6 right-6 flex items-center justify-between text-sm text-zinc-400">
          <div class="text-left">
            <div class="text-xs text-zinc-500">${escapeHtml(roomMeta.name)}</div>
            <div class="font-medium text-zinc-200">${escapeHtml(activeTimer.title)}</div>
          </div>
          ${state.blackout
            ? `<span class="font-mono text-xs uppercase tracking-widest px-2.5 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-zinc-400">BLACKOUT</span>`
            : state.running
              ? `<span class="inline-flex items-center gap-1.5 font-mono text-xs font-bold uppercase tracking-widest px-3 py-1 rounded-full bg-red-600 border border-red-400 text-white shadow-lg shadow-red-600/40"><span class="h-2 w-2 rounded-full bg-white animate-pulse"></span>LIVE</span>`
              : `<span class="font-mono text-xs uppercase tracking-widest px-2.5 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-zinc-400">PAUSED</span>`
          }
        </div>
      ` : ''}
      ${state.blackout ? `
        <div class="text-zinc-600 text-2xl font-mono uppercase tracking-widest">Screen Blackout</div>
      ` : showFocusMsg ? `
        <div class="max-w-4xl space-y-4 px-4">
          ${!isFullscreen ? `
            <div class="viewer-chrome text-xs uppercase tracking-widest text-zinc-400">Stage Message</div>
            <div class="viewer-chrome text-5xl md:text-7xl leading-tight ${
              activeMsg.color === 'red' ? 'text-red-400' : activeMsg.color === 'emerald' ? 'text-emerald-400' : 'text-amber-400'
            } ${activeMsg.bold ? 'font-extrabold' : 'font-medium'} ${activeMsg.uppercase ? 'uppercase' : ''}">
              ${escapeHtml(activeMsg.text)}
            </div>
          ` : ''}
          <div id="viewer-timer-digits" class="font-mono font-bold ${
            isFullscreen ? 'text-[22vw] leading-none' : 'text-5xl md:text-7xl'
          } ${colorCls} tabular-nums">${formatClock(remMs)}</div>
        </div>
      ` : `
        <div id="viewer-timer-digits" class="font-mono font-bold tabular-nums tracking-tight leading-none ${
          isFullscreen ? 'text-[22vw]' : 'text-[5.5rem] sm:text-[8rem] md:text-[11rem]'
        } ${colorCls}">
          ${formatClock(remMs)}
        </div>
        ${activeMsg && !isFullscreen ? `
          <div class="viewer-chrome mt-8 rounded-2xl border border-zinc-800 bg-zinc-900/90 px-6 py-4 max-w-2xl">
            <div class="text-2xl md:text-4xl ${
              activeMsg.color === 'red' ? 'text-red-400' : activeMsg.color === 'emerald' ? 'text-emerald-400' : 'text-amber-400'
            } ${activeMsg.bold ? 'font-bold' : 'font-normal'} ${activeMsg.uppercase ? 'uppercase' : ''}">
              ${escapeHtml(activeMsg.text)}
            </div>
          </div>
        ` : ''}
      `}
      <div class="absolute bottom-5 flex items-center gap-3 ${mirrorViewer ? '-scale-x-100' : ''}">
        ${!isFullscreen ? `
          <button id="viewer-mirror-btn" class="viewer-chrome rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800">
            ${mirrorViewer ? 'Unmirror (Teleprompter)' : 'Mirror Screen'}
          </button>
        ` : ''}
        <button id="viewer-fullscreen-btn" class="rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800">
          ${isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
        </button>
      </div>
    </div>
  `;
}

function renderOperatorView(activeTimer, remMs, activeMsg, roomMeta) {
  const nextT = state.timers[state.activeIndex + 1];
  return `
    <div class="max-w-3xl mx-auto space-y-6">
      <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center space-y-2">
        <div class="text-xs uppercase tracking-wider text-zinc-400">${escapeHtml(roomMeta.name)} · Segment ${state.activeIndex + 1} of ${state.timers.length}</div>
        <div class="text-xl font-semibold text-white">${escapeHtml(activeTimer.title)}</div>
        <div id="op-clock-digits" class="font-mono text-6xl md:text-7xl font-bold tabular-nums ${getTimerColorClass(remMs, activeTimer)}">${formatClock(remMs)}</div>
        ${activeMsg ? `<div class="inline-block mt-2 rounded-lg bg-amber-500/15 border border-amber-500/40 px-3 py-1 text-sm text-amber-300">Cue: ${escapeHtml(activeMsg.text)}</div>` : ''}
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <button id="op-prev-btn" class="rounded-2xl border border-zinc-700 bg-zinc-800 py-5 text-base font-semibold text-white hover:bg-zinc-700">⏮ Previous</button>
        <button id="op-play-btn" class="rounded-2xl py-5 text-base font-bold ${
          state.running ? 'bg-amber-500 text-zinc-950 hover:bg-amber-400' : 'bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
        }">${state.running ? '⏸ Pause' : '▶ Start'}</button>
        <button id="op-next-btn" class="rounded-2xl border border-zinc-700 bg-zinc-800 py-5 text-base font-semibold text-white hover:bg-zinc-700">⏭ Next</button>
        <button id="op-minus1m-btn" class="rounded-2xl border border-zinc-800 bg-zinc-900 py-4 font-mono text-sm font-semibold text-zinc-200 hover:bg-zinc-800">-1:00</button>
        <button id="op-plus1m-btn" class="rounded-2xl border border-zinc-800 bg-zinc-900 py-4 font-mono text-sm font-semibold text-zinc-200 hover:bg-zinc-800">+1:00</button>
        <button id="op-flash-btn" class="rounded-2xl border border-red-900/60 bg-red-950/50 py-4 text-sm font-semibold text-red-200 hover:bg-red-900/50">⚡ Flash Cue</button>
      </div>
      <div class="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 flex items-center justify-between">
        <div>
          <div class="text-xs uppercase text-zinc-400">Cued Next</div>
          <div class="text-sm font-medium text-zinc-200">${nextT ? `${escapeHtml(nextT.title)} (${formatDurationShort(nextT.durationMs)})` : 'End of Rundown'}</div>
        </div>
        <span class="font-mono text-xs text-zinc-400">Room: ${currentRoom}</span>
      </div>
    </div>
  `;
}

function renderAgendaView(activeTimer, remMs, activeMsg, roomMeta) {
  return `
    <div class="max-w-4xl mx-auto space-y-5">
      <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div class="text-xs uppercase tracking-wider text-emerald-400">${escapeHtml(roomMeta.name)} · Live Agenda</div>
          <h1 class="text-xl font-bold text-white mt-0.5">${escapeHtml(activeTimer.title)}</h1>
        </div>
        <div id="agenda-clock-digits" class="font-mono text-3xl font-bold tabular-nums ${getTimerColorClass(remMs, activeTimer)}">${formatClock(remMs)}</div>
      </div>
      ${activeMsg ? `<div class="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-amber-200 font-medium">Live Stage Note: ${escapeHtml(activeMsg.text)}</div>` : ''}
      <div class="space-y-2.5">
        ${state.timers.map((t, idx) => {
          const isCurrent = idx === state.activeIndex;
          const isDone = idx < state.activeIndex;
          return `
            <div class="rounded-xl border p-4 flex items-center justify-between ${
              isCurrent ? 'border-emerald-500/60 bg-emerald-950/20' : isDone ? 'border-zinc-800/60 bg-zinc-900/40 opacity-60' : 'border-zinc-800 bg-zinc-900'
            }">
              <div class="flex items-center gap-3">
                <span class="font-mono text-xs px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">#${idx + 1}</span>
                <div>
                  <div class="font-semibold text-white">${escapeHtml(t.title)}</div>
                  <div class="text-xs text-zinc-400">${escapeHtml(t.tag || 'SEGMENT')}</div>
                </div>
              </div>
              <div class="flex items-center gap-3">
                <span class="font-mono text-sm text-zinc-200">${formatDurationShort(t.durationMs)}</span>
                ${isCurrent ? `<span class="rounded-full bg-emerald-500/20 text-emerald-300 text-xs px-2.5 py-0.5 font-medium">LIVE</span>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderModeratorView() {
  const qs = state.questions || [];
  return `
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 space-y-4">
        <h2 class="text-base font-semibold text-white">Stage Messages</h2>
        <div class="flex gap-2">
          <input id="mod-msg-input" type="text" placeholder="Type message for speaker…"
            class="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none" />
          <button id="mod-send-msg-btn" class="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">Show</button>
        </div>
        <div class="space-y-2">
          ${state.messages.map(m => {
            const isShown = state.activeMessageId === m.id;
            return `
              <div class="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5">
                <span class="text-sm text-zinc-100 flex-1">${escapeHtml(m.text)}</span>
                <div class="flex items-center gap-1.5">
                  <button data-toggle-msg="${m.id}" class="toggle-msg-btn rounded-lg px-3 py-1 text-xs font-medium ${
                    isShown ? 'bg-amber-500 text-zinc-950 font-semibold' : 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                  }">${isShown ? 'On Screen' : 'Show'}</button>
                  <button data-del-msg="${m.id}" class="del-msg-btn rounded-lg px-2 py-1 text-xs text-zinc-400 hover:bg-red-950/60 hover:text-red-300" title="Delete cue">✕</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
      <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 space-y-4">
        <h2 class="text-base font-semibold text-white">Incoming Audience Questions (${qs.length})</h2>
        ${qs.length === 0 ? `<p class="text-sm text-zinc-400">No questions submitted yet.</p>` : `
          <div class="space-y-2.5">
            ${qs.map(q => `
              <div class="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5 space-y-2">
                <div class="flex items-center justify-between text-xs text-zinc-400">
                  <span class="font-medium text-zinc-200">${escapeHtml(q.author)}</span>
                  <span>${q.approved ? 'Pushed to Stage' : 'Pending'}</span>
                </div>
                <p class="text-sm text-white">${escapeHtml(q.question)}</p>
                <button data-push-q="${q.id}" class="push-q-btn rounded-lg bg-emerald-500/20 border border-emerald-500/40 px-3 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/30">
                  Push to Stage Screen
                </button>
              </div>
            `).join('')}
          </div>
        `}
      </div>
    </div>
  `;
}

function renderQuestionsView(roomMeta) {
  return `
    <div class="max-w-xl mx-auto rounded-2xl border border-zinc-800 bg-zinc-900 p-6 space-y-4">
      <div>
        <h1 class="text-xl font-bold text-white">Ask a Question</h1>
        <p class="text-xs text-zinc-400 mt-1">${escapeHtml(roomMeta.name)} · Room <span class="font-mono text-emerald-400">${currentRoom}</span></p>
      </div>
      <div class="space-y-3">
        <input id="q-author-input" type="text" placeholder="Your name (optional)"
          class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none" />
        <textarea id="q-text-input" rows="4" placeholder="Write your question…"
          class="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-3 text-sm text-white focus:border-emerald-500 focus:outline-none"></textarea>
        <button id="q-submit-btn" class="w-full rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
          Submit Question
        </button>
        <div id="q-submitted-notice" class="hidden text-xs text-emerald-400 font-medium">Question sent!</div>
      </div>
    </div>
  `;
}

function renderControllerView(activeTimer, remMs, activeMsg, totalShowMs, roomMeta) {
  return `
    <div class="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <div class="lg:col-span-7 space-y-4">
        <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-6 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <div>
              <span class="text-xs font-mono uppercase tracking-wider text-emerald-400">${escapeHtml(roomMeta.name)} · Segment #${state.activeIndex + 1}</span>
              <h1 class="text-xl font-bold text-white">${escapeHtml(activeTimer.title)}</h1>
            </div>
            <div class="flex items-center gap-2">
              <button id="ctrl-blackout-btn" class="rounded-lg border px-3 py-1.5 text-xs font-medium ${
                state.blackout ? 'border-amber-500 bg-amber-500/20 text-amber-300' : 'border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
              }">Blackout</button>
              <button id="ctrl-flash-btn" class="rounded-lg border border-red-900/60 bg-red-950/50 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-900/50">Flash</button>
            </div>
          </div>
          <div class="rounded-2xl bg-zinc-950 border border-zinc-800/90 py-8 px-4 text-center">
            <div id="ctrl-clock-digits" class="font-mono text-6xl sm:text-7xl md:text-8xl font-bold tabular-nums ${getTimerColorClass(remMs, activeTimer)}">
              ${formatClock(remMs)}
            </div>
          </div>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button id="ctrl-prev-btn" class="rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2.5 text-xs font-semibold text-white hover:bg-zinc-700">⏮ Prev</button>
            <button id="ctrl-minus1m-btn" class="rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 font-mono text-xs text-zinc-200 hover:bg-zinc-800">-1m</button>
            <button id="ctrl-play-btn" class="rounded-xl px-6 py-2.5 text-sm font-bold ${
              state.running ? 'bg-amber-500 text-zinc-950 hover:bg-amber-400' : 'bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
            }">${state.running ? '⏸ Pause' : '▶ Start'}</button>
            <button id="ctrl-reset-btn" class="rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-700">↺ Reset</button>
            <button id="ctrl-plus1m-btn" class="rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 font-mono text-xs text-zinc-200 hover:bg-zinc-800">+1m</button>
            <button id="ctrl-next-btn" class="rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2.5 text-xs font-semibold text-white hover:bg-zinc-700">Next ⏭</button>
          </div>
        </div>

        <div class="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-white">Stage Cue Messages</h2>
            <label class="inline-flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer">
              <input id="ctrl-focus-msg-chk" type="checkbox" ${state.focusMessage ? 'checked' : ''} class="rounded border-zinc-700 bg-zinc-950" />
              Focus takeover
            </label>
          </div>
          <div class="flex gap-2">
            <input id="ctrl-new-msg-input" type="text" placeholder="New cue (e.g. 2 minutes left)"
              class="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none" />
            <select id="ctrl-new-msg-color" class="rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200">
              <option value="amber">Amber</option>
              <option value="red">Red</option>
              <option value="emerald">Green</option>
            </select>
            <button id="ctrl-add-msg-btn" class="rounded-lg bg-zinc-800 border border-zinc-700 px-3 py-2 text-xs font-medium text-white hover:bg-zinc-700">+ Add</button>
          </div>
          <div class="space-y-2">
            ${state.messages.map(m => {
              const isActive = state.activeMessageId === m.id;
              return `
                <div class="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 px-3.5 py-2">
                  <span class="text-xs font-medium flex-1 ${
                    m.color === 'red' ? 'text-red-400' : m.color === 'emerald' ? 'text-emerald-400' : 'text-amber-400'
                  }">${escapeHtml(m.text)}</span>
                  <div class="flex items-center gap-1.5">
                    <button data-toggle-msg="${m.id}" class="toggle-msg-btn rounded-lg px-2.5 py-1 text-xs font-medium ${
                      isActive ? 'bg-emerald-500 text-zinc-950 font-semibold' : 'bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                    }">${isActive ? 'Showing' : 'Show'}</button>
                    <button data-del-msg="${m.id}" class="del-msg-btn rounded-lg px-2 py-1 text-xs text-zinc-400 hover:bg-red-950/60 hover:text-red-300" title="Delete cue">✕</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>

      <div class="lg:col-span-5 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-semibold text-white">Rundown Timers</h2>
            <span class="font-mono text-xs text-zinc-400">Total: ${formatTotalWithHours(totalShowMs)}</span>
          </div>
          <button id="save-firebase-btn" type="button" class="rounded-lg border border-emerald-500/50 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 transition">
            ${cloudSaveLabel ? escapeHtml(cloudSaveLabel) : 'Save Cloud'}
          </button>
        </div>

        <div class="space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-3">
          <div class="grid grid-cols-12 gap-2">
            <input id="new-timer-title" type="text" placeholder="Segment title"
              class="col-span-6 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none" />
            <input id="new-timer-mins" type="number" min="0.1" step="0.5" value="10"
              class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none" />
            <input id="new-timer-tag" type="text" placeholder="Tag" value="CUE"
              class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-2 font-mono text-xs uppercase text-white focus:border-emerald-500 focus:outline-none" />
          </div>
          <div class="flex items-center gap-2">
            <select id="new-timer-position" class="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none">
              <option value="${state.timers.length}">Position: At end (#${state.timers.length + 1})</option>
              <option value="0">Position: At top (before #1)</option>
              ${state.timers.map((t, i) => `
                <option value="${i + 1}">Position: After #${i + 1} (${escapeHtml(t.title)})</option>
              `).join('')}
            </select>
            <button id="add-timer-btn" class="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">+ Add</button>
          </div>
        </div>

        <div class="space-y-2 max-h-[62vh] overflow-y-auto pr-1">
          ${state.timers.map((t, idx) => {
            const isSelected = idx === state.activeIndex;
            const isEditing = editingTimerIndex === idx;
            const isInsertingHere = insertAfterIndex === idx;
            const minsVal = Math.round((t.durationMs / 60000) * 100) / 100;

            return `
              <div draggable="${!isEditing}" data-timer-row="${idx}" class="timer-row rounded-xl border p-3 transition ${
                isSelected ? 'border-emerald-500/70 bg-emerald-950/20' : 'border-zinc-800 bg-zinc-950/70'
              }">
                ${isEditing ? `
                  <div class="space-y-2">
                    <div class="grid grid-cols-12 gap-2">
                      <input id="edit-timer-title-${idx}" type="text" value="${escapeHtml(t.title)}" placeholder="Segment title"
                        class="col-span-6 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none" />
                      <input id="edit-timer-mins-${idx}" type="number" min="0.1" step="0.5" value="${minsVal}"
                        class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none" />
                      <input id="edit-timer-tag-${idx}" type="text" value="${escapeHtml(t.tag || 'CUE')}" placeholder="Tag"
                        class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-xs uppercase text-white focus:border-emerald-500 focus:outline-none" />
                    </div>
                    <div class="flex items-center justify-end gap-1.5">
                      <button type="button" class="cancel-edit-timer-btn rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-700">Cancel</button>
                      <button type="button" data-save-timer="${idx}" class="save-edit-timer-btn rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">Save</button>
                    </div>
                  </div>
                ` : `
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-2 min-w-0 flex-1">
                      <span class="cursor-grab text-zinc-500 hover:text-zinc-300 select-none text-xs" title="Drag to reorder">⋮⋮</span>
                      <button data-select-timer="${idx}" class="select-timer-btn min-w-0 flex-1 text-left">
                        <div class="truncate text-xs font-semibold text-white">${idx + 1}. ${escapeHtml(t.title)}</div>
                        <div class="font-mono text-[11px] text-zinc-400">${formatDurationShort(t.durationMs)} · ${escapeHtml(t.tag || 'CUE')}</div>
                      </button>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                      <button data-move-up="${idx}" ${idx === 0 ? 'disabled' : ''} class="move-up-btn rounded-md px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30 disabled:pointer-events-none" title="Move up">▲</button>
                      <button data-move-down="${idx}" ${idx === state.timers.length - 1 ? 'disabled' : ''} class="move-down-btn rounded-md px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30 disabled:pointer-events-none" title="Move down">▼</button>
                      <button data-insert-after="${idx}" class="insert-after-btn rounded-md px-1.5 py-1 text-xs text-zinc-400 hover:bg-emerald-950/60 hover:text-emerald-300" title="Insert segment below">＋</button>
                      <button data-edit-timer="${idx}" class="edit-timer-btn rounded-md px-1.5 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-amber-300" title="Edit segment">✎</button>
                      ${state.timers.length > 1 ? `
                        <button data-del-timer="${idx}" class="del-timer-btn rounded-md px-1.5 py-1 text-xs text-zinc-400 hover:bg-red-950/60 hover:text-red-300" title="Delete segment">✕</button>
                      ` : ''}
                    </div>
                  </div>
                `}
              </div>

              ${isInsertingHere ? `
                <div class="rounded-xl border border-emerald-500/50 bg-emerald-950/20 p-3 space-y-2">
                  <div class="text-[11px] font-medium text-emerald-300">Insert segment after #${idx + 1} (${escapeHtml(t.title)})</div>
                  <div class="grid grid-cols-12 gap-2">
                    <input id="inline-insert-title-${idx}" type="text" placeholder="Segment title"
                      class="col-span-6 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-white focus:border-emerald-500 focus:outline-none" />
                    <input id="inline-insert-mins-${idx}" type="number" min="0.1" step="0.5" value="5"
                      class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none" />
                    <input id="inline-insert-tag-${idx}" type="text" placeholder="Tag" value="CUE"
                      class="col-span-3 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs uppercase text-white focus:border-emerald-500 focus:outline-none" />
                  </div>
                  <div class="flex items-center justify-end gap-1.5">
                    <button type="button" class="cancel-inline-insert-btn rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-700">Cancel</button>
                    <button type="button" data-confirm-insert="${idx + 1}" class="confirm-inline-insert-btn rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">Insert Here</button>
                  </div>
                </div>
              ` : ''}
            `;
          }).join('')}
        </div>
      </div>
    </div>
  `;
}

function bindEvents() {
  bindDeleteModalButtons();
  document.querySelectorAll('.view-tab-btn').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.view)));

  document.getElementById('save-firebase-btn')?.addEventListener('click', saveRoomToFirebase);

  const roomsModal = document.getElementById('rooms-modal');
  document.getElementById('open-rooms-modal-btn')?.addEventListener('click', () => {
    renderRoomsModalList();
    roomsModal.classList.remove('hidden');
    roomsModal.classList.add('flex');
  });
  document.getElementById('close-rooms-modal')?.addEventListener('click', closeRoomsModal);
  document.getElementById('create-room-btn')?.addEventListener('click', async () => {
    const nameEl = document.getElementById('new-room-name');
    const codeEl = document.getElementById('new-room-code');
    const cloneEl = document.getElementById('clone-current-chk');
    await createNewRoom(nameEl.value, codeEl.value, cloneEl.checked);
    nameEl.value = '';
    codeEl.value = '';
    closeRoomsModal();
  });

  const syncModal = document.getElementById('sync-modal');
  document.getElementById('open-sync-modal-btn')?.addEventListener('click', () => {
    document.getElementById('modal-room-input').value = currentRoom;
    const savedCfg = getSavedFirebaseConfig();
    document.getElementById('modal-firebase-json').value = savedCfg ? JSON.stringify(savedCfg, null, 2) : '';
    syncModal.classList.remove('hidden');
    syncModal.classList.add('flex');
  });
  const closeSyncModal = () => {
    syncModal.classList.add('hidden');
    syncModal.classList.remove('flex');
  };
  document.getElementById('close-sync-modal')?.addEventListener('click', closeSyncModal);
  document.getElementById('cancel-sync-btn')?.addEventListener('click', closeSyncModal);

  document.getElementById('save-sync-btn')?.addEventListener('click', async () => {
    const nextRoom = sanitizeRoom(document.getElementById('modal-room-input').value);
    const rawJson = document.getElementById('modal-firebase-json').value.trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (!parsed.databaseURL) {
          alert('Please include "databaseURL" in your Firebase config JSON.');
          return;
        }
        localStorage.setItem(FB_CONFIG_KEY, JSON.stringify(parsed));
      } catch {
        alert('Invalid JSON format in Firebase config.');
        return;
      }
    }
    closeSyncModal();
    const existingName = roomsIndex[nextRoom]?.name;
    const resolvedName = (existingName && existingName !== 'Demo Event') ? existingName : nextRoom;
    ensureRoomInIndex(nextRoom, resolvedName);
    currentRoom = nextRoom;
    syncUrlParams();
    state = loadLocalState(currentRoom);
    setupBroadcastChannel(currentRoom);
    await connectFirebase(currentRoom);
    syncRoomsIndexToCloud();
    pushState(state);
    render();
  });

  document.getElementById('clear-firebase-btn')?.addEventListener('click', () => {
    localStorage.removeItem(FB_CONFIG_KEY);
    if (fbRoomRef && fbSdk) {
      fbSdk.off(fbRoomRef);
      fbRoomRef = null;
    }
    if (fbIndexRef && fbSdk) {
      fbSdk.off(fbIndexRef);
      fbIndexRef = null;
    }
    fbStatus = 'local-only';
    closeSyncModal();
    render();
  });

  const outputsModal = document.getElementById('outputs-modal');
  document.getElementById('open-outputs-modal-btn')?.addEventListener('click', () => {
    const list = document.getElementById('outputs-link-list');
    const label = document.getElementById('outputs-room-label');
    if (label) label.textContent = currentRoom;
    const base = `${window.location.origin}${window.location.pathname}`;
    list.innerHTML = VIEWS.map(v => {
      const url = `${base}?room=${encodeURIComponent(currentRoom)}&view=${v.id}`;
      return `
        <div class="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950 p-3">
          <div>
            <div class="text-xs font-semibold text-white">${v.label}</div>
            <div class="text-[11px] text-zinc-400">${v.desc}</div>
          </div>
          <div class="flex items-center gap-1.5">
            <button data-copy-url="${url}" class="copy-url-btn rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700">Copy</button>
            <a href="${url}" target="_blank" rel="noopener" class="rounded-lg bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400">Open</a>
          </div>
        </div>
      `;
    }).join('');
    list.querySelectorAll('.copy-url-btn').forEach(b => {
      b.addEventListener('click', () => {
        navigator.clipboard?.writeText(b.dataset.copyUrl);
        b.textContent = 'Copied!';
        setTimeout(() => (b.textContent = 'Copy'), 1200);
      });
    });
    outputsModal.classList.remove('hidden');
    outputsModal.classList.add('flex');
  });
  document.getElementById('close-outputs-modal')?.addEventListener('click', () => {
    outputsModal.classList.add('hidden');
    outputsModal.classList.remove('flex');
  });

  ['ctrl-play-btn', 'op-play-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', togglePlayPause));
  document.getElementById('ctrl-reset-btn')?.addEventListener('click', resetCurrentTimer);
  ['ctrl-prev-btn', 'op-prev-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', prevTimer));
  ['ctrl-next-btn', 'op-next-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', nextTimer));
  ['ctrl-minus1m-btn', 'op-minus1m-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', () => adjustTime(-60000)));
  ['ctrl-plus1m-btn', 'op-plus1m-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', () => adjustTime(60000)));
  document.getElementById('ctrl-blackout-btn')?.addEventListener('click', toggleBlackout);
  ['ctrl-flash-btn', 'op-flash-btn'].forEach(id => document.getElementById(id)?.addEventListener('click', triggerFlash));
  document.getElementById('viewer-mirror-btn')?.addEventListener('click', () => {
    mirrorViewer = !mirrorViewer;
    render();
  });
  document.getElementById('viewer-fullscreen-btn')?.addEventListener('click', toggleViewerFullscreen);

  const submitNewTimer = () => {
    const titleEl = document.getElementById('new-timer-title');
    const minsEl = document.getElementById('new-timer-mins');
    const tagEl = document.getElementById('new-timer-tag');
    const posEl = document.getElementById('new-timer-position');
    const pos = posEl ? Number(posEl.value) : state.timers.length;
    addTimerItem(titleEl.value, minsEl.value, tagEl ? tagEl.value : 'CUE', pos);
    titleEl.value = '';
  };
  document.getElementById('add-timer-btn')?.addEventListener('click', submitNewTimer);
  document.getElementById('new-timer-title')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitNewTimer();
    }
  });

  document.querySelectorAll('.select-timer-btn').forEach(btn =>
    btn.addEventListener('click', () => selectTimer(Number(btn.dataset.selectTimer), false))
  );
  document.querySelectorAll('.move-up-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveUp);
      moveTimerItem(idx, idx - 1);
    })
  );
  document.querySelectorAll('.move-down-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveDown);
      moveTimerItem(idx, idx + 1);
    })
  );
  document.querySelectorAll('.edit-timer-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      editingTimerIndex = Number(btn.dataset.editTimer);
      insertAfterIndex = null;
      render();
      document.getElementById(`edit-timer-title-${editingTimerIndex}`)?.focus();
    })
  );
  document.querySelectorAll('.cancel-edit-timer-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      editingTimerIndex = null;
      render();
    })
  );
  document.querySelectorAll('.save-edit-timer-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.saveTimer);
      const titleVal = document.getElementById(`edit-timer-title-${idx}`)?.value;
      const minsVal = document.getElementById(`edit-timer-mins-${idx}`)?.value;
      const tagVal = document.getElementById(`edit-timer-tag-${idx}`)?.value;
      updateTimerItem(idx, { title: titleVal, minutes: minsVal, tag: tagVal });
    })
  );
  document.querySelectorAll('.insert-after-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.insertAfter);
      insertAfterIndex = insertAfterIndex === idx ? null : idx;
      editingTimerIndex = null;
      render();
      if (insertAfterIndex !== null) {
        document.getElementById(`inline-insert-title-${idx}`)?.focus();
      }
    })
  );
  document.querySelectorAll('.cancel-inline-insert-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      insertAfterIndex = null;
      render();
    })
  );
  document.querySelectorAll('.confirm-inline-insert-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const targetPos = Number(btn.dataset.confirmInsert);
      const rowIdx = targetPos - 1;
      const titleVal = document.getElementById(`inline-insert-title-${rowIdx}`)?.value;
      const minsVal = document.getElementById(`inline-insert-mins-${rowIdx}`)?.value;
      const tagVal = document.getElementById(`inline-insert-tag-${rowIdx}`)?.value;
      addTimerItem(titleVal, minsVal, tagVal, targetPos);
    })
  );
  document.querySelectorAll('.del-timer-btn').forEach(btn =>
    btn.addEventListener('click', () => deleteTimerItem(Number(btn.dataset.delTimer)))
  );

  document.querySelectorAll('.timer-row').forEach(row => {
    row.addEventListener('dragstart', (e) => {
      draggedTimerIndex = Number(row.dataset.timerRow);
      row.classList.add('opacity-50');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragend', () => {
      draggedTimerIndex = null;
      row.classList.remove('opacity-50', 'border-emerald-400');
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (draggedTimerIndex !== null && Number(row.dataset.timerRow) !== draggedTimerIndex) {
        row.classList.add('border-emerald-400');
      }
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('border-emerald-400');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('border-emerald-400');
      const targetIndex = Number(row.dataset.timerRow);
      if (draggedTimerIndex !== null && draggedTimerIndex !== targetIndex) {
        moveTimerItem(draggedTimerIndex, targetIndex);
      }
      draggedTimerIndex = null;
    });
  });

  document.getElementById('ctrl-focus-msg-chk')?.addEventListener('change', (e) => pushState({ ...state, focusMessage: e.target.checked }));

  const submitNewCueMsg = () => {
    const inp = document.getElementById('ctrl-new-msg-input');
    const colEl = document.getElementById('ctrl-new-msg-color');
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) {
      inp.focus();
      return;
    }
    addMessage(text, colEl ? colEl.value : 'amber', true, false);
    inp.value = '';
    document.getElementById('ctrl-new-msg-input')?.focus();
  };

  document.getElementById('ctrl-add-msg-btn')?.addEventListener('click', submitNewCueMsg);
  document.getElementById('ctrl-new-msg-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitNewCueMsg();
    }
  });

  document.getElementById('mod-send-msg-btn')?.addEventListener('click', () => {
    const inp = document.getElementById('mod-msg-input');
    const text = inp.value.trim();
    if (!text) return;
    const id = 'm_' + Date.now().toString(36);
    pushState({
      ...state,
      messages: [...state.messages, { id, text, color: 'amber', bold: true, uppercase: false }],
      activeMessageId: id,
      focusMessage: true
    });
    inp.value = '';
  });
  document.querySelectorAll('.toggle-msg-btn').forEach(btn => btn.addEventListener('click', () => setActiveMessage(btn.dataset.toggleMsg, state.focusMessage)));
  document.querySelectorAll('.del-msg-btn').forEach(btn => btn.addEventListener('click', () => deleteMessage(btn.dataset.delMsg)));

  document.getElementById('q-submit-btn')?.addEventListener('click', () => {
    const author = document.getElementById('q-author-input')?.value;
    const qText = document.getElementById('q-text-input')?.value;
    if (!qText || !qText.trim()) return;
    submitQuestion(author, qText);
    document.getElementById('q-text-input').value = '';
    const notice = document.getElementById('q-submitted-notice');
    if (notice) notice.classList.remove('hidden');
  });
  document.querySelectorAll('.push-q-btn').forEach(btn => btn.addEventListener('click', () => pushQuestionToStage(btn.dataset.pushQ)));
}

setInterval(() => {
  if (!state.running) return;
  updateClockDisplaysOnly();
}, 250);

syncUrlParams();
setupBroadcastChannel(currentRoom);
render();
connectFirebase(currentRoom);
