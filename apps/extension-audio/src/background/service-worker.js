/**
 * service-worker.js — ТОЛЬКО оркестрация. Здесь не живёт запись.
 *
 * Service worker в MV3 эфемерен: браузер вправе выгрузить его в любой момент.
 * Отсюда два запрета, нарушение которых ломает всё остальное:
 *
 *   1. Состояние записи НЕ хранится в глобальных переменных этого файла.
 *      Единственный источник правды — chrome.storage.local (быстрый статус)
 *      и журнал в offscreen-документе (что реально легло на диск).
 *
 *   2. chrome.alarms НЕ используется как способ «удержать worker живым».
 *      Это карго-культ: alarm будит worker, но не делает его владельцем
 *      MediaStream. Владелец потока — offscreen-документ, и живёт он по
 *      собственным правилам.
 *
 * Владение потоком: offscreen document. Роль worker'а — получить stream ID по
 * жесту пользователя, передать его вниз и отвечать на вопросы UI.
 *
 * Порядок вызовов для tabCapture (важно): сначала ensureOffscreen, потом
 * chrome.tabCapture.getMediaStreamId. Stream ID живёт «несколько секунд»
 * (доклад Chrome, обращение 07.09.2026, developer.chrome.com/docs/extensions/
 * reference/api/tabCapture), поэтому offscreen должен быть готов принять
 * ID немедленно. Обратный порядок даёт гонку с медленным `chrome.offscreen.
 * createDocument`.
 *
 * Разрешение микрофона (важно): в MV3 offscreen document невидим и не может
 * показать UA-prompt для микрофона — Chrome отклоняет запрос как
 * «Permission dismissed». Поэтому первый старт открывает видимую страницу
 * src/permission/permission.html, где UA-prompt показывается по нажатию
 * пользователя. Разрешение персистится для origin расширения и живёт до
 * очистки данных сайта.
 */

import { getByPath } from '../shared/settings-schema.js';
import { sourceTypeFromUrl } from '../ingest/source-type.js';
import { buildSnapshot } from '../shared/build-info.js';
import { ENTRY, PERM } from '../shared/strings.js';
import { ENTRY_COMMAND, ENTRY_MENU_ID, PENDING_ENTRY_KEY, hasRecordingConsent } from '../shared/record-entry.js';

// Момент старта ЭТОГО экземпляра service worker'а. performance.now() при
// получении START = сколько worker уже живёт: малое значение = холодный старт.
const SW_BOOT = { wall: Date.now(), timeOrigin: performance.timeOrigin };

let volatileLevels = null;

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const PERMISSION_PATH = 'src/permission/permission.html';
const STATE_KEY = 'ironmemo.captureState.v1';
const MIC_PERMISSION_KEY = 'ironmemo.micPermissionGranted';
const RECOVERY_KEY = 'ironmemo.recovery.v1';
const SETTINGS_KEY = 'ironmemo.settings.v1';

// ─────────────────────────────────────────────────── состояние ──

async function getState() {
  const r = await chrome.storage.local.get(STATE_KEY);
  return r[STATE_KEY] ?? { status: 'idle', sessionId: null, startedAt: null, error: null };
}

async function setState(patch) {
  const next = { ...(await getState()), ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  await updateBadge(next);
  return next;
}

async function updateBadge(state) {
  const map = {
    recording:      { text: 'REC', color: '#ef5f6b' },
    paused:         { text: '||',  color: '#f0a238' },
    starting:       { text: '…',   color: '#4f7cff' },
    awaiting_perm:  { text: '?',   color: '#f0a238' },
    error:          { text: '!',   color: '#ef5f6b' },
  };
  const b = map[state.status];
  await chrome.action.setBadgeText({ text: b?.text ?? '' });
  if (b) await chrome.action.setBadgeBackgroundColor({ color: b.color });
}

// ────────────────────────────────────────────── разрешение микрофона ──

async function getMicPermission() {
  const r = await chrome.storage.local.get(MIC_PERMISSION_KEY);
  return r[MIC_PERMISSION_KEY] ?? { granted: false };
}

// P300-32: a Start without the microphone grant waits for the permission page's answer. Chrome stops an idle MV3
// service worker (~30 s without events) while the user reads that page, so the wait lives in TWO places: `permWait`
// in the worker that opened the page, and `captureState.perm` ({tabId, targetTabId, via, at}) for a worker started
// later. The answer that reaches a new worker continues the same Start within PERM_WAIT_MS, as the first worker would.
// Measured on the owner's 2.2.5 (2026-12-30): «Allow» came 84.6 s after Start; the new worker ignored the answer and
// the state stayed `awaiting_perm` with no button in the popup until a browser restart.
const PERM_WAIT_MS = 5 * 60 * 1000;
let permWait = null; // { resolve, reject, timer, tabId, onRemoved } — only in the worker that opened the page

function settlePermWait(granted, error = null) {
  const w = permWait;
  if (!w) return false;
  permWait = null;
  clearTimeout(w.timer);
  chrome.tabs.onRemoved.removeListener(w.onRemoved);
  if (granted) w.resolve({ granted: true, tabId: w.tabId });
  else w.reject(new Error(error || 'NotAllowedError: Permission denied'));
  return true;
}

async function focusTab(tabId) {
  if (tabId == null) return false;
  try {
    const t = await chrome.tabs.update(tabId, { active: true });
    if (t?.windowId != null) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Открыть видимую страницу запроса разрешения (или вернуть на передний план уже открытую) и ждать ответа
 * permission.js (MIC_PERMISSION_RESULT). Отклоняется, если пользователь закрыл страницу, ответил «нет» или не ответил
 * за PERM_WAIT_MS.
 */
async function requestMicPermissionInteractively({ targetTabId = null, via = 'popup', reuseTabId = null } = {}) {
  let tabId = null;
  if (reuseTabId != null) {
    const t = await chrome.tabs.get(reuseTabId).catch(() => null);
    if (t?.url?.startsWith(chrome.runtime.getURL(PERMISSION_PATH)) && await focusTab(t.id)) tabId = t.id;
  }
  if (tabId == null) tabId = (await chrome.tabs.create({ url: chrome.runtime.getURL(PERMISSION_PATH), active: true })).id;
  await setState({ status: 'awaiting_perm', error: null, perm: { tabId, targetTabId, via, at: Date.now() }, lastPermTabId: tabId });
  // Every entry (popup Start, menu, shortcut) brings an open page forward instead of calling this twice
  // (startOrFocus, startFromEntry), so there is at most one wait; each callback below acts on its OWN wait only.
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, tabId, timer: null, onRemoved: null };
    w.onRemoved = (closedId) => {
      if (closedId !== tabId) return;
      // The page closes itself 2.5 s after a grant, and that answer has arrived by then: only a close without a
      // grant ends the wait.
      getMicPermission().then((p) => { if (!p.granted && permWait === w) settlePermWait(false, PERM.closed); }, () => {});
    };
    w.timer = setTimeout(() => { if (permWait === w) settlePermWait(false, PERM.timedOut); }, PERM_WAIT_MS);
    permWait = w;
    chrome.tabs.onRemoved.addListener(w.onRemoved);
  });
}

/** The permission page's answer: to the waiting Start if this worker has it, otherwise from `captureState.perm`. */
async function onMicPermissionResult(msg) {
  const error = msg?.granted ? null : String(msg?.error || 'NotAllowedError: Permission denied');
  if (settlePermWait(!!msg?.granted, error)) return { ok: true, resumed: !!msg?.granted };
  const s = await getState();
  if (s.status !== 'awaiting_perm') return { ok: true, resumed: false }; // e.g. the page opened from Settings
  if (!msg?.granted) {
    await setState({ status: 'error', error: translateError(error), errorRaw: error, perm: null });
    return { ok: true, resumed: false };
  }
  if (s.perm && Date.now() - s.perm.at <= PERM_WAIT_MS) {
    // The same Start continues (its tab was resolved before the permission step and kept in `perm`).
    startCapture({ tabId: s.perm.targetTabId, via: s.perm.via, resumedAfterPermission: true }).catch(() => {});
    return { ok: true, resumed: true };
  }
  await setState({ status: 'idle', error: null, perm: null, permNotice: { kind: 'granted-later', at: Date.now() } });
  return { ok: true, resumed: false, pressStart: true };
}

/**
 * An `awaiting_perm` whose worker is gone: keep it while its page is open and the wait is not over (a grant still
 * continues the Start); otherwise end it, so the popup never waits for an answer that cannot come.
 */
async function reconcilePerm(s) {
  if (s.status !== 'awaiting_perm' || permWait) return s;
  const tabOpen = s.perm?.tabId != null && !!(await chrome.tabs.get(s.perm.tabId).catch(() => null));
  if (tabOpen && s.perm && Date.now() - s.perm.at <= PERM_WAIT_MS) return s;
  if ((await getMicPermission()).granted) {
    return setState({ status: 'idle', error: null, perm: null, permNotice: { kind: 'granted-later', at: Date.now() } });
  }
  return setState({ status: 'error', error: tabOpen ? PERM.timedOut : PERM.closed, perm: null });
}

/** Start; while a permission page waits, Start brings that page forward instead of starting a second time. */
async function startOrFocus(msg) {
  const s = await reconcilePerm(await getState());
  if (s.status === 'awaiting_perm' && await focusTab(s.perm?.tabId)) return s;
  return startCapture(msg);
}

// ──────────────────────────────────────── offscreen document ──

async function ensureOffscreen({ purpose = 'capture' } = {}) {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  if (existing.length) return { existed: true };

  // Two honest reasons for the same document: capture (streams + playback) and, at browser
  // start, the check of an interrupted recording — that one only runs a Worker (WORKERS).
  const spec = purpose === 'recovery'
    ? { reasons: ['WORKERS'],
        justification: 'Проверка записи, прерванной сбоем: чтение файлов в OPFS и декодирование в Worker '
                     + '(createSyncAccessHandle и AudioDecoder недоступны в service worker).' }
    : { reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
        justification: 'Запись микрофона и звука вкладки, воспроизведение возвращаемого звука вкладки '
                     + 'и потоковая запись сегментов на диск. Service worker для этого не подходит: '
                     + 'он эфемерен и не имеет доступа к MediaStream.' };
  await chrome.offscreen.createDocument({ url: OFFSCREEN_PATH, ...spec });
  return { existed: false };
}

async function closeOffscreenIfIdle() {
  const s = await getState();
  if (s.status !== 'idle' && s.status !== 'error') return;
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) await chrome.offscreen.closeDocument().catch(() => {});
}

// ───────────────────────────────────────────────── команды ──

async function startCapture({ tabId, clickedAt = null, via = 'popup', resumedAfterPermission = false } = {}) {
  // Замер холодного старта (PLAN-CHANGES B3): каждая ступень — с меткой времени.
  // swAgeMs — сколько service worker жил к моменту START; < ~200 мс = холодный.
  // P300-28d: `entry` says which entry started the recording (popup Start, context menu, shortcut); it lands in the
  // capture report's timeline with the rest of the timings.
  const T = { clickedAt, receivedAt: Date.now(), swAgeMs: Math.round(performance.now()), swBootWall: SW_BOOT.wall, marks: {},
              entry: { via } };
  // P300-32: a Start continued by a NEW worker after the permission page's answer says so in its timeline
  if (resumedAfterPermission) T.entry.resumedAfterPermission = true;
  const mark = (name) => { T.marks[name] = Date.now() - T.receivedAt; };
  const reuseTabId = (await getState()).lastPermTabId ?? null; // a permission page left open is brought forward
  await setState({ status: 'starting', error: null, perm: null, permNotice: null });
  mark('stateStarting');
  // P300-23c: which build creates this recording. Bounded (1 s) and never rejects; awaited after the offscreen
  // document is ready, so it overlaps that step and never sits between the tab stream ID and START.
  const buildP = buildSnapshot();
  try {
    let settings = (await chrome.storage.local.get('ironmemo.settings.v1'))['ironmemo.settings.v1'] ?? {};
    mark('settingsLoaded');
    const savedMode = settings?.source?.mode ?? 'mic+tab';
    // P300-28d: «Record this tab» (menu or shortcut) is a request for THAT tab's audio, so it records the tab even
    // under «Microphone only»; the microphone stays as set. Only this recording changes, not the saved setting, and
    // the capture report says so (startTimings.entry: savedMode → usedMode).
    const mode = (via === 'menu' || via === 'shortcut') && savedMode === 'mic' ? 'mic+tab' : savedMode;
    if (mode !== savedMode) {
      settings = { ...settings, source: { ...(settings.source ?? {}), mode } };
      T.entry.savedMode = savedMode;
      T.entry.usedMode = mode;
    }
    const needsMic = mode === 'mic' || mode === 'mic+tab';
    const needsTab = mode === 'tab' || mode === 'mic+tab';

    // P300-24: the tab to capture is the one that is active when Start arrives — the tab the user opened the popup
    // on. It is resolved BEFORE the microphone step: on a new install that step opens the permission page as the
    // active tab, and the page is still active when the grant comes back (it closes itself 2.5 s later).
    const targetTab = !needsTab ? null : tabId
      ? await chrome.tabs.get(tabId)
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

    // ── 1. Разрешение микрофона, если нужно ──
    //
    // Не пытаемся дать offscreen шанс попросить самому: он невидим, и Chrome
    // молча отклонит с "Permission dismissed". Видимая страница — единственный
    // способ увидеть UA-prompt.
    if (needsMic) {
      const perm = await getMicPermission();
      mark('permissionChecked');
      if (!perm.granted) {
        await requestMicPermissionInteractively({ targetTabId: targetTab?.id ?? null, via, reuseTabId });
        mark('permissionGranted');
        // Дошли сюда — значит granted; повторный старт не нужен, продолжаем.
      }
    }

    // ── 2. Offscreen СНАЧАЛА, tabCapture ID ПОТОМ ──
    //
    // Stream ID из tabCapture живёт несколько секунд. Если offscreen ещё не
    // создан, ID устареет пока chrome.offscreen.createDocument доедет до конца.
    const off = await ensureOffscreen();
    T.offscreenExisted = off.existed;
    mark('offscreenReady');
    const build = await buildP;
    mark('buildCaptured');

    // ── 3. Захват звука вкладки (если нужен) — под user gesture ──
    let streamId = null;
    // I4a: source_type for the IronMemo API is derived from the captured tab's host HERE (the
    // only place the URL is known) and only the ENUM is persisted — the host itself is not
    // (ADR-008 «Уточнения» 7: storing it would be extra data to disclose). Mic-only = dictaphone.
    let sourceType = 'dictaphone';
    if (needsTab) {
      const tab = targetTab;
      if (!tab) throw new Error('Не найдена активная вкладка для захвата звука.');
      if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url ?? '')) {
        throw new Error('Звук служебных страниц браузера захватить нельзя. Откройте обычный сайт.');
      }
      sourceType = sourceTypeFromUrl(tab.url ?? '');
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      mark('streamIdObtained');
    }

    // ── 4. START в offscreen — сразу, пока streamId ещё жив ──
    const sessionId = crypto.randomUUID();
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'START', sessionId, streamId, settings, startTimings: T, sourceType, build,
    });
    mark('offscreenStarted');
    if (!res?.ok) throw new Error(res?.error ?? 'Offscreen-документ не подтвердил старт.');
    T.totalMs = Date.now() - T.receivedAt;
    T.clickToRecordingMs = clickedAt ? Date.now() - clickedAt : null;

    const now = Date.now();
    return await setState({
      status: 'recording', sessionId, startedAt: now,
      mediaElapsedMs: 0, lastResumedAt: now,
      appliedReport: res.appliedReport ?? null, startTimings: T,
      lastStopped: null, // I4b: the popup's «Transcribe with IronMemo →» line refers to the LAST stopped recording
      // P300-28d: the captured tab's id (a number, no URL) tells «this tab is already recorded» from «another tab is»
      tabId: needsTab ? targetTab.id : null, entryNotice: null, perm: null,
    });
  } catch (e) {
    const raw = String(e?.message ?? e);
    // Раскрываем известные ошибки в понятный человеку текст. Оригинал — в поле errorRaw.
    const msg = translateError(raw);
    await setState({ status: 'error', error: msg, errorRaw: raw, tabId: null, perm: null });
    await closeOffscreenIfIdle();
    throw e;
  }
}

function translateError(raw) {
  // P300-32: the microphone outcomes in English, like the rest of the popup (they were the last Russian lines there)
  if (/Permission dismissed/i.test(raw)) return PERM.dismissed;
  if (/NotAllowedError/i.test(raw)) return PERM.denied;
  if (/NotFoundError/i.test(raw)) return PERM.noMic;
  if (/streamId/i.test(raw) || /stream.*expired/i.test(raw)) {
    return 'Идентификатор захвата вкладки истёк. Попробуйте ещё раз.';
  }
  // P300-28d: the tab was not chosen for IronMemo, or it moved to another site since (Chrome clears the right then)
  if (/Chrome pages cannot be captured|has not been invoked for the current page/i.test(raw)) {
    return ENTRY.notCapturable(chrome.i18n.getMessage('menuRecordThisTab') || 'Record this tab with IronMemo');
  }
  return raw;
}

async function stopCapture() {
  volatileLevels = null;
  const prev = await getState();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP' })
    .catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
  const next = await setState({
    status: 'idle', sessionId: null, startedAt: null, progress: null, lastWarning: null, lastInfo: null,
    mediaElapsedMs: null, lastResumedAt: null, tabId: null, entryNotice: null,
    lastResult: res?.result ?? null, error: res?.ok ? null : (res?.error ?? null),
    // I4b task 4: the popup offers one line «Transcribe with IronMemo →» for the recording that just stopped
    lastStopped: prev?.sessionId && res?.ok ? { sessionId: prev.sessionId, at: Date.now() } : null,
  });
  await closeOffscreenIfIdle();
  return next;
}

async function pauseCapture() {
  const s = await getState();
  if (s.status !== 'recording') return s;
  const now = Date.now();
  const elapsed = (s.mediaElapsedMs ?? 0) + (s.lastResumedAt ? now - s.lastResumedAt : 0);
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'PAUSE' });
  return setState({ status: 'paused', mediaElapsedMs: elapsed, lastResumedAt: null });
}

async function resumeCapture() {
  const s = await getState();
  if (s.status !== 'paused') return s;
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'RESUME' });
  return setState({ status: 'recording', lastResumedAt: Date.now() });
}

async function checkMicPermission() {
  return getMicPermission();
}

async function openPermissionPage() {
  const url = chrome.runtime.getURL(PERMISSION_PATH);
  await chrome.tabs.create({ url, active: true });
  return { ok: true };
}

// ─────────────────────────────────────────── маршрутизация ──

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target && msg.target !== 'background') return false;

  (async () => {
    try {
      switch (msg.type) {
        case 'GET_STATE':          return sendResponse({ ok: true, state: await reconcilePerm(await getState()) });
        case 'GET_LEVELS':         return sendResponse({ ok: true, levels: volatileLevels });
        case 'START':              return sendResponse({ ok: true, state: await startOrFocus(msg) });
        case 'STOP':               return sendResponse({ ok: true, state: await stopCapture() });
        case 'PAUSE':              return sendResponse({ ok: true, state: await pauseCapture() });
        case 'RESUME':             return sendResponse({ ok: true, state: await resumeCapture() });
        case 'GET_MIC_PERMISSION': return sendResponse({ ok: true, permission: await checkMicPermission() });
        case 'OPEN_PERMISSION':    return sendResponse(await openPermissionPage());
        // P300-32: one handler for both cases — the worker that waits, or a new one (see onMicPermissionResult)
        case 'MIC_PERMISSION_RESULT': return sendResponse(await onMicPermissionResult(msg));
        case 'OFFSCREEN_EVENT': {
          // 'error' во время записи НЕ переводит статус в error: запись идёт (на паузе
          // по устройству или продолжается без вкладки). Текст показывается как lastWarning.
          if (msg.event === 'error') {
            const s = await getState();
            if (s.status === 'recording' || s.status === 'paused') await setState({ lastWarning: msg.error, lastWarningAt: Date.now() });
            else await setState({ status: 'error', error: msg.error });
          }
          if (msg.event === 'warning') await setState({ lastWarning: msg.error, lastWarningAt: Date.now() });
          if (msg.event === 'info') await setState({ lastInfo: msg.info ?? null, lastInfoAt: Date.now() });
          if (msg.event === 'progress') await setState({ progress: msg.progress, progressAt: Date.now() });
          if (msg.event === 'levels') { volatileLevels = msg.levels; return sendResponse({ ok: true }); }
          if (msg.event === 'fatal') {
            // Offscreen already stopped the session (write failure). Files are kept; status = error.
            const s = await getState();
            await setState({ status: 'error', error: msg.error, errorRaw: JSON.stringify(msg.fatal ?? null),
                             sessionId: null, startedAt: null, progress: null, lastResult: msg.result ?? null,
                             mediaElapsedMs: null, lastResumedAt: null, tabId: null,
                             stoppedByFatal: { sessionId: s.sessionId, at: Date.now(), fatal: msg.fatal ?? null } });
            await closeOffscreenIfIdle();
          }
          return sendResponse({ ok: true });
        }
        case 'RECOVER_SESSION': return sendResponse(await recoverSession(msg.sessionId, { manual: true, opts: msg.opts }));
        case 'GET_RECOVERY':    return sendResponse({ ok: true, recovery: (await chrome.storage.local.get(RECOVERY_KEY))[RECOVERY_KEY] ?? null });
        case 'DEBUG_OFFSCREEN': {
          // Test bench only: forward a DEBUG command to the offscreen document.
          const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'DEBUG', what: msg.what, role: msg.role, sampleRate: msg.sampleRate });
          return sendResponse({ ok: true, result: r });
        }
        case 'OFFSCREEN_STATUS': {
          const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STATUS' }).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
          return sendResponse({ ok: true, result: r });
        }
        default: return sendResponse({ ok: false, error: `Неизвестная команда: ${msg.type}` });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message ?? e) });
    }
  })();

  return true;
});

// ─────────────────────── P300-28d: «Record this tab» — the context-menu item and the keyboard shortcut ──
//
// Both are user gestures ON a tab: before the event reaches this worker, Chrome gives the extension the right to
// capture exactly that tab (kTabCaptureForTab) — in any window, and for a background tab right-clicked in the tab
// strip (measured in P300-28c on CfT 152/154/157; the tab strip read in Chromium tab_menu_model.cc → menu_manager.cc).
// The popup's Start is unchanged: it records the active tab of the window whose toolbar icon was clicked.

const ENTRY_BUSY = new Set(['starting', 'awaiting_perm', 'recording', 'paused']);
let entryInFlight = false; // one click / key press at a time; a restarted worker only drops this guard

function registerEntryMenu() {
  const contexts = ['page', 'frame', 'selection', 'link', 'editable', 'image', 'video', 'audio'];
  // Chrome 150+: the tab strip's own menu. Older Chrome rejects an unknown context, so add it only when it is known.
  if (chrome.contextMenus.ContextType?.TAB) contexts.push(chrome.contextMenus.ContextType.TAB);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: ENTRY_MENU_ID,
      title: chrome.i18n.getMessage('menuRecordThisTab') || 'Record this tab with IronMemo',
      contexts,
      // Page menus only: browser and extension pages cannot be captured. The tab strip's menu does not apply this
      // filter (Chromium context_menu_matcher.cc), so a browser page's tab still shows the item; a click on it ends
      // in ENTRY.notCapturable, shown in the popup.
      documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
    }, () => { if (chrome.runtime.lastError) console.warn('[sw] context menu', chrome.runtime.lastError.message); });
  });
}

chrome.runtime.onInstalled.addListener(registerEntryMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === ENTRY_MENU_ID) startFromEntry(tab, 'menu');
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === ENTRY_COMMAND) startFromEntry(tab, 'shortcut');
});

/** chrome.action.openPopup: every extension from Chrome 127 (policy-installed extensions only in 118–126). */
async function openPopupSafe(windowId) {
  try {
    await chrome.action.openPopup(windowId != null ? { windowId } : undefined);
    return true;
  } catch (e) {
    console.warn('[sw] openPopup', e);
    return false;
  }
}

async function startFromEntry(tab, via) {
  if (!tab?.id || tab.id === chrome.tabs.TAB_ID_NONE || entryInFlight) return;
  entryInFlight = true;
  try {
    const s = await reconcilePerm(await getState());
    // P300-32: a Start waiting for the microphone answer: bring its page forward (the user is mid-way through Start)
    if (s.status === 'awaiting_perm' && await focusTab(s.perm?.tabId)) return;
    if (ENTRY_BUSY.has(s.status)) {
      // One recording at a time (the offscreen pipeline records one tab): say so in the popup; never stop or switch.
      await setState({ entryNotice: { kind: s.tabId === tab.id ? 'busy-same' : 'busy-other', at: Date.now() } });
      await openPopupSafe(tab.windowId);
      return;
    }
    if (!(await hasRecordingConsent())) {
      // The recording notice comes first: the popup shows it and starts this request after Continue.
      await chrome.storage.session.set({ [PENDING_ENTRY_KEY]: { tabId: tab.id, via, at: Date.now() } });
      if (!(await openPopupSafe(tab.windowId))) {
        await chrome.tabs.create({ url: chrome.runtime.getURL('src/popup/popup.html'), windowId: tab.windowId });
      }
      return;
    }
    await setState({ status: 'starting', error: null }); // from here a second click sees «busy»
  } finally {
    entryInFlight = false;
  }
  try {
    await startCapture({ tabId: tab.id, clickedAt: Date.now(), via });
  } catch {
    await openPopupSafe(tab.windowId); // startCapture stored the error text; the popup shows it
  }
}

// ───────────────────────────────── прерванная запись: обнаружение и проверка ──
//
// Слово «восстановление» здесь не употребляется намеренно: до заполнения таблицы
// ADR-004 (стратегия × авария → секунд потеряно, декодируется ли целиком) обещать
// нечего. Что делается: файлы прерванной сессии ПРОВЕРЯЮТСЯ декодированием и, если
// разрешено, приводятся к законченному виду (EOS для Ogg, ремукс частей MediaRecorder).
// Результат — числа в recovery.json и в ironmemo.recovery.v1, не обещание.

chrome.runtime.onStartup.addListener(checkForOrphanedSession);
chrome.runtime.onInstalled.addListener(checkForOrphanedSession);

async function checkForOrphanedSession() {
  const s = await getState();
  if (s.status === 'recording' || s.status === 'paused' || s.status === 'starting'
      || s.status === 'awaiting_perm') {
    const detectedAt = Date.now();
    await setState({
      status: 'idle',
      orphaned: s.sessionId ? { sessionId: s.sessionId, startedAt: s.startedAt, detectedAt, recovery: null } : null,
      error: null, perm: null,
    });
    if (s.sessionId) {
      await chrome.action.setBadgeText({ text: '?' });
      await chrome.action.setBadgeBackgroundColor({ color: '#f0a238' });
      const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] ?? {};
      if (getByPath(settings, 'recovery.autoRecoverOnStart') ?? true) {
        await recoverSession(s.sessionId, { manual: false });
      }
    }
  }
}

/**
 * Run the check of one session in the offscreen document (recovery-worker.js) and keep
 * a compact summary in storage for the popup. Timed: the I2 matrix reports the wall time.
 */
async function recoverSession(sessionId, { manual = false, opts = {} } = {}) {
  const t0 = Date.now();
  const cur = await getState();
  if (cur.status === 'recording' || cur.status === 'paused' || cur.status === 'starting') {
    return { ok: false, error: 'Идёт запись — проверка прерванной записи отложена.' };
  }
  let summary;
  try {
    // The offscreen document cannot read chrome.storage: resolve the options here.
    const settings = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] ?? {};
    const resolved = {
      remux: getByPath(settings, 'recovery.remuxOnRecover') ?? true,
      validate: getByPath(settings, 'recovery.validateDecodeAfterRemux') ?? true,
      muxerGapFillMs: getByPath(settings, 'storage.muxerGapFillMs') ?? 40,
      ...(opts ?? {}),
    };
    await ensureOffscreen({ purpose: 'recovery' });
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'RECOVER', sessionId, opts: resolved });
    summary = summarizeRecovery(sessionId, r, Date.now() - t0, manual);
  } catch (e) {
    summary = { sessionId, at: Date.now(), ms: Date.now() - t0, ok: false, error: String(e?.message ?? e), manual };
  }
  await chrome.storage.local.set({ [RECOVERY_KEY]: summary });
  const s = await getState();
  if (s.orphaned?.sessionId === sessionId) await setState({ orphaned: { ...s.orphaned, recovery: summary } });
  await closeOffscreenIfIdle();
  return { ok: summary.ok, recovery: summary };
}

function summarizeRecovery(sessionId, r, ms, manual) {
  if (!r?.ok) return { sessionId, at: Date.now(), ms, ok: false, error: r?.error ?? 'нет ответа от offscreen', manual };
  const res = r.result ?? {};
  const roles = {};
  for (const [role, x] of Object.entries(res.perRole ?? {})) {
    roles[role] = {
      action: x.action, secondsOnDisk: round1(x.secondsOnDisk), secondsDecoded: x.secondsDecoded == null ? null : round1(x.secondsDecoded),
      decodesFully: x.decode?.ok ?? null, error: x.error ?? x.decode?.error ?? null, ms: x.ms,
      fillerPackets: x.fillerPackets ?? 0, trimmedPackets: x.trimmedPackets ?? 0, parts: x.parts ?? null, segments: x.segments ?? null,
    };
  }
  return { sessionId, at: Date.now(), ms, ok: !!res.ok, skipped: res.skipped ?? null, engine: res.engine ?? null,
           orphaned: res.orphaned ?? null, roles, journalCheck: res.journalCheck ?? null, error: res.error ?? null,
           workerMs: res.ms ?? null, manual };
}

const round1 = (v) => Math.round(v * 10) / 10;
