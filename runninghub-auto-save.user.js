// ==UserScript==
// @name         RunningHub 首条视频成功后取消本页任务
// @namespace    runninghub-auto-cancel
// @version      1.9.7
// @description  确认唯一的新预览后，仅点击本页本轮认领任务的取消键；手动取消后重置
// @match        *://runninghub.cn/workflow/*
// @match        *://*.runninghub.cn/workflow/*
// @match        *://runninghub.ai/workflow/*
// @match        *://*.runninghub.ai/workflow/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window.self) return;

  const VERSION = '1.9.6';
  const HISTORY = 'rhAutoCancelMyTaskIds';
  const DB = 'rhAutoCancelRunCoordination';
  const STORE = 'runTimes';
  const CLAIM_MS = 10_000;
  const SETTLE_MS = 400;
  const MAX_ID_GAP_MS = 1_500;
  const POLL_MS = 200;
  const STABLE_MS = 800;
  const MAX_SAMPLE_GAP_MS = 500;
  const MIN_DELAY_MS = 1_000;
  const FINAL_MS = 5_000;

  const ROW = '.rh-task-item';
  const CANCEL = 'div.rh-cancel-btn';
  const PREVIEW = '.graph-canvas-container .dom-widget .vhs_preview > video';
  const RUN = 'button,a,div,span,[role="button"]';
  const BLOCKED = 'dialog,[role="dialog"],[inert]';
  const DISABLED = ':disabled,[disabled],[aria-disabled="true"]';
  const ACTIVE = /^生成中(?:[（(]?\d{1,3}:\d{2}(?::\d{2})?[）)]?)?$/u;
  const TERMINAL = /^(?:成功|已成功|生成成功|任务成功|已完成|生成完成|已生成|失败|已失败|生成失败|任务失败|已取消|取消成功)$/u;

  const compact = value => String(value ?? '').replace(/\s+/gu, '');
  const log = (...args) => console.log('[自动取消]', ...args);
  const hooks = new Map();
  let round = null;
  let stopped = false;
  let poll = null;

  const panel = document.createElement('div');
  panel.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:2147483646;' +
    'background:#17202a;color:white;padding:12px;border-radius:9px;' +
    'font:14px/1.5 sans-serif;max-width:370px';
  const status = document.createElement('div');
  status.setAttribute('aria-live', 'polite');
  const claimLabel = document.createElement('div');
  const testButton = document.createElement('button');
  testButton.type = 'button';
  testButton.textContent = '测试：查预览和本轮取消键';
  panel.append(status, claimLabel, testButton);
  document.body.append(panel);

  function setStatus(text) {
    status.textContent = `自动取消：${text}`;
  }

  function showClaim(id = null) {
    claimLabel.textContent = `本页本轮认领：${id ?? '无'}`;
    testButton.textContent = '测试：查预览和本轮取消键';
  }

  function readHistory() {
    const ids = JSON.parse(sessionStorage.getItem(HISTORY) ?? '[]');
    if (!Array.isArray(ids) ||
        ids.some(id => typeof id !== 'string' || !/^\d+$/u.test(id))) {
      throw new Error('认领历史格式错误');
    }
    return [...new Set(ids)];
  }

  const dbReady = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { autoIncrement: true });
      store.createIndex('at', 'at');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('协调数据库被阻塞'));
  }).catch(() => null);

  async function dbRequest(mode, makeRequest) {
    const db = await dbReady;
    if (!db) throw new Error('协调数据库不可用');
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = makeRequest(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error ?? new Error('协调事务中止'));
    });
  }

  function visible(el) {
    if (!el?.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const view = el.ownerDocument.defaultView;
    if (!view || view.getComputedStyle(el).visibility !== 'visible') return false;
    for (let p = el; p; p = p.parentElement) {
      const style = view.getComputedStyle(p);
      if (p.hidden || style.display === 'none' || Number(style.opacity) === 0) {
        return false;
      }
    }
    return true;
  }

  function taskIds(text) {
    return new Set([...text.matchAll(/\btaskid\s*[:：]\s*(\d+)/giu)]
      .map(match => match[1]));
  }

  function listTaskIds() {
    const result = new Set();
    for (const row of document.querySelectorAll(ROW)) {
      for (const id of taskIds(row.textContent ?? '')) result.add(id);
    }
    return result;
  }

  function taskStatus(row) {
    let active = false;
    let terminal = false;
    const walker = document.createTreeWalker(
      row, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      if (!text || text.length > 64) continue;
      const value = compact(text);
      const a = ACTIVE.test(value);
      const t = TERMINAL.test(value);
      if (!a && !t) continue;
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (!el || el.closest(ROW) !== row || el.closest(BLOCKED) || !visible(el)) {
        continue;
      }
      active ||= a;
      terminal ||= t;
    }
    return { active, terminal };
  }

  function checkCancel(id, requireActive = true) {
    if (!id) return { button: null, reason: '尚未认领任务' };

    // 先用完整 taskid 找任务卡，不按列表顺序或按钮文字猜归属。
    const rows = [...document.querySelectorAll(ROW)].filter(row =>
      !row.closest(BLOCKED) && visible(row) &&
      taskIds(row.textContent ?? '').has(id)
    );
    if (rows.length !== 1) {
      return { button: null, reason: `匹配到 ${rows.length} 条可见任务` };
    }

    const row = rows[0];
    if (taskIds(row.textContent ?? '').size !== 1) {
      return { button: null, reason: '同一任务卡含多个 taskid' };
    }

    const buttons = [...row.querySelectorAll(CANCEL)].filter(el =>
      el.closest(ROW) === row && compact(el.textContent) === '取消' &&
      !el.closest(BLOCKED) && !el.closest(DISABLED) && visible(el)
    );
    if (buttons.length !== 1) {
      return { button: null, reason: `任务卡内有 ${buttons.length} 个可用取消键` };
    }

    // 自动点击必须确认仍在生成；手动点击只需核实按钮归属。
    if (requireActive) {
      const state = taskStatus(row);
      if (state.terminal || !state.active) {
        return { button: null, reason: '未确认该任务仍在生成中' };
      }
    }
    return { button: buttons[0], reason: '已匹配本轮取消键' };
  }

  // 只解析网页已有的地址，不发请求，不记录完整地址或签名。
  function mediaInfo(value, doc) {
    if (!value?.trim()) return null;
    try {
      const url = new URL(value, doc.baseURI);
      if (url.origin !== doc.location.origin || url.pathname !== '/view') return null;
      const key = url.searchParams.get('objectKey');
      const format = url.searchParams.get('format') ?? '';
      if (!key?.trim() || !/^video\//iu.test(format)) return null;
      return {
        href: url.href,
        identity: JSON.stringify([
          url.origin,
          url.searchParams.get('storageProvider') ?? '',
          url.searchParams.get('bucket') ?? '',
          key
        ])
      };
    } catch {
      return null;
    }
  }

  function snapshot() {
    const docs = new Set();
    const targets = [];
    const frames = new Set(document.querySelectorAll('iframe'));

    for (const frame of frames) {
      const doc = frame.contentDocument;
      if (!doc?.documentElement) continue;
      docs.add(doc);
      if (hooks.get(frame) !== doc) {
        hooks.get(frame)?.removeEventListener('click', onRunClick, true);
        doc.addEventListener('click', onRunClick, true);
        hooks.set(frame, doc);
      }
      for (const video of doc.querySelectorAll(PREVIEW)) {
        targets.push({ video, frame, doc });
      }
    }

    for (const [frame, doc] of hooks) {
      if (!frames.has(frame) || frame.contentDocument !== doc) {
        doc.removeEventListener('click', onRunClick, true);
        hooks.delete(frame);
      }
    }
    return { docs, targets };
  }

  function declaredSources(video) {
    const src = video.getAttribute('src');
    return src === null
      ? [...video.querySelectorAll('source[src]')].map(el => el.getAttribute('src'))
      : [src];
  }

  function remember(r, { video, doc }) {
    for (const value of [video.currentSrc, ...declaredSources(video)]) {
      const info = mediaInfo(value, doc);
      if (info) r.oldKeys.add(info.identity);
    }
  }

  function readyKey({ video, frame, doc }) {
    if (frame.contentDocument !== doc || video.ownerDocument !== doc ||
        video.error || video.seeking || video.readyState < 2 ||
        video.videoWidth <= 0 || video.videoHeight <= 0 ||
        video.closest(BLOCKED) || frame.closest(BLOCKED) ||
        !visible(video) || !visible(frame)) return null;

    const loaded = mediaInfo(video.currentSrc, doc);
    if (!loaded || !declaredSources(video).some(
      value => mediaInfo(value, doc)?.href === loaded.href
    )) return null;
    return loaded.identity;
  }

  function clearTimers(r) {
    if (!r) return;
    for (const timer of r.timers) clearTimeout(timer);
    r.timers.clear();
  }

  function finish(r, message) {
    if (stopped || round !== r || r.done) return;
    r.done = true;
    clearTimers(r);
    setStatus(message);
    log(message);
  }

  function onManualCancel(event) {
    const r = round;
    if (stopped || !event.isTrusted || r?.claimState !== 'claimed' || !r.claim) return;
    const path = event.composedPath();
    if (!path.some(el => el?.nodeType === 1 && el.matches(CANCEL))) return;

    try {
      const { button } = checkCancel(r.claim, false);
      if (!button || !path.includes(button) || round !== r) return;
      r.done = true;
      clearTimers(r);
      round = null;
      showClaim();
      setStatus('已手动点击本轮取消 · 等待下次点击「运行」');
      log('本轮自动取消已重置，不影响网页处理手动点击。');
    } catch {
      finish(r, '无法核对手动点击，本轮不再自动取消');
    }
  }

  function onRunClick(event) {
    if (stopped || !event.isTrusted || !event.composedPath().some(el =>
      el?.nodeType === 1 && el.matches(RUN) &&
      !panel.contains(el) && compact(el.textContent) === '运行'
    )) return;

    const at = Date.now();
    const started = performance.now();
    const previous = round;
    if (previous) {
      previous.done = true;
      clearTimers(previous);
    }

    const r = {
      at,
      ambiguous: Boolean(previous && (!previous.proof || previous.ambiguous)),
      claimEnd: started + CLAIM_MS,
      lastIdScan: started,
      scanGap: false,
      claimState: 'collecting',
      claim: null,
      claimAt: Infinity,
      priorIds: null,
      ids: new Set(),
      oldKeys: new Set(),
      docs: new Set(),
      candidate: null,
      proof: null,
      timers: new Set(),
      randomAt: Infinity,
      finalAt: Infinity,
      triedRandom: false,
      done: false,
      registration: dbRequest('readwrite', store => store.add({ at }))
        .then(() => true, () => false)
    };

    round = r;
    showClaim();
    try {
      readHistory();
      r.priorIds = listTaskIds();
      const initial = snapshot();
      r.docs = initial.docs;
      for (const target of initial.targets) remember(r, target);
      setStatus('等待认领和新预览');
    } catch {
      r.claimState = 'failed';
      finish(r, '运行前基线不可用，本轮不取消');
    }
  }

  async function finalizeClaim(r) {
    r.claimState = 'checking';
    try {
      const registered = await r.registration;
      if (stopped || round !== r) return;
      if (!registered) throw new Error('运行登记失败');

      const count = await dbRequest('readonly', store =>
        store.index('at').count(IDBKeyRange.bound(r.at - CLAIM_MS, r.at + CLAIM_MS))
      );
      if (stopped || round !== r) return;
      if (count !== 1 || r.scanGap || r.ids.size !== 1) {
        throw new Error('运行冲突、扫描中断或新 taskid 不唯一');
      }

      const [id] = r.ids;
      const history = readHistory();
      if (history.includes(id)) throw new Error('taskid 已在本页历史中');
      sessionStorage.setItem(HISTORY, JSON.stringify([...history, id]));
      r.claim = id;
      r.claimAt = performance.now();
      r.claimState = 'claimed';
      showClaim(id);

      if (r.done) return;
      if (r.ambiguous) finish(r, '已认领，但预览归属不明，本轮不取消');
      else if (r.proof) safeScan();
      else setStatus('已认领，等待唯一的新预览');
    } catch {
      if (stopped || round !== r) return;
      r.claimState = 'failed';
      finish(r, '无法唯一认领本轮任务，不取消');
    }
  }

  function watchIds(r) {
    if (r.claimState !== 'collecting') return;
    const now = performance.now();
    if (now < r.claimEnd) {
      if (now - r.lastIdScan > MAX_ID_GAP_MS) r.scanGap = true;
      const ids = listTaskIds();
      if (performance.now() >= r.claimEnd) return;
      r.lastIdScan = now;
      for (const id of ids) {
        if (!r.priorIds.has(id)) r.ids.add(id);
      }
    } else {
      if (r.claimEnd - r.lastIdScan > MAX_ID_GAP_MS) r.scanGap = true;
      if (now >= r.claimEnd + SETTLE_MS) void finalizeClaim(r);
    }
  }

  function samePreview(proof, current) {
    if (current.targets.length !== 1) return false;
    const target = current.targets[0];
    return target.video === proof.video && target.frame === proof.frame &&
      target.doc === proof.doc && readyKey(target) === proof.key;
  }

  function attemptCancel(r) {
    if (stopped || round !== r || r.done || r.ambiguous || !r.proof) return;
    const now = performance.now();
    const final = now >= r.finalAt;
    if (!final && (now < r.randomAt || r.triedRandom)) return;

    if (r.claimState !== 'claimed' || !r.claim || r.claimAt > r.finalAt) {
      if (final) finish(r, '预览确认后的第 5 秒前未完成认领，本轮不取消');
      return;
    }
    if (!final) r.triedRandom = true;

    try {
      const id = r.claim;
      const { button, reason } = checkCancel(id);
      if (!button) {
        if (final) finish(r, `${reason}，本轮不取消`);
        return;
      }
      if (!samePreview(r.proof, snapshot())) {
        finish(r, '点击前预览复核失败，本轮不取消');
        return;
      }
      if (stopped || round !== r || r.done || r.claim !== id || !button.isConnected) {
        return;
      }

      r.done = true;
      clearTimers(r);
      button.click();
      if (round === r && !stopped) {
        setStatus(`已点击本轮 taskid ${id} 的取消键`);
      }
      log('已点击本轮取消键，不自动确认弹窗。');
    } catch {
      if (r.done && round === r && !stopped) setStatus('点击出错，本轮结束');
      else finish(r, '取消前复核出错，本轮不取消');
    }
  }

  function wakeAt(r, at) {
    const timer = setTimeout(() => {
      r.timers.delete(timer);
      if (stopped || round !== r || r.done) return;
      if (performance.now() < at) wakeAt(r, at);
      else safeScan();
    }, Math.max(0, Math.ceil(at - performance.now())));
    r.timers.add(timer);
  }

  function scan() {
    if (stopped) return;
    const r = round;
    if (!r?.priorIds) {
      snapshot();
      return;
    }

    watchIds(r);
    if (r.done) return;
    const current = snapshot();

    if (r.proof) {
      if (!samePreview(r.proof, current)) {
        finish(r, '已确认的预览消失或变化，本轮不取消');
      } else {
        attemptCancel(r);
      }
      return;
    }

    for (const target of current.targets) {
      if (!r.docs.has(target.doc)) remember(r, target);
    }
    r.docs = current.docs;

    if (current.targets.length !== 1) {
      r.candidate = null;
      return;
    }
    const target = current.targets[0];
    const key = readyKey(target);
    if (!key || r.oldKeys.has(key)) {
      r.candidate = null;
      return;
    }

    const now = performance.now();
    const old = r.candidate;
    if (!old || old.video !== target.video || old.frame !== target.frame ||
        old.doc !== target.doc || old.key !== key || now - old.last > MAX_SAMPLE_GAP_MS) {
      r.candidate = { ...target, key, since: now, last: now };
      return;
    }
    old.last = now;
    if (now - old.since < STABLE_MS) return;

    r.proof = { ...target, key };
    if (r.ambiguous) {
      finish(r, '无法确认预览属于本轮，不取消');
      return;
    }

    const delay = MIN_DELAY_MS + Math.random() * (FINAL_MS - MIN_DELAY_MS);
    r.randomAt = now + delay;
    r.finalAt = now + FINAL_MS;
    setStatus(`新预览已稳定确认 · 约 ${(delay / 1000).toFixed(2)} 秒后检查取消键`);
    wakeAt(r, r.randomAt);
    wakeAt(r, r.finalAt);
  }

  function safeScan() {
    try {
      scan();
    } catch {
      const r = round;
      if (r?.claimState === 'collecting') r.scanGap = true;
      if (r?.proof) finish(r, '预览核对出错，本轮不取消');
      else if (r) r.candidate = null;
    }
  }

  function test() {
    if (stopped) return null;
    try {
      const current = snapshot();
      const id = round?.claim ?? null;
      const cancel = checkCancel(id);
      const result = {
        目标视频: current.targets.length,
        有可用画面: current.targets.filter(target => readyKey(target)).length,
        本轮认领: id,
        本轮取消键: cancel.button ? 1 : 0,
        取消键检查: cancel.reason
      };
      testButton.textContent =
        `目标 ${result.目标视频} · 有画面 ${result.有可用画面} · ` +
        `取消键 ${result.本轮取消键}：${cancel.reason}`;
      log('测试结果（未点击）：', result);
      return result;
    } catch {
      testButton.textContent = '测试失败，未点击';
      return null;
    }
  }

  window.addEventListener('click', onManualCancel, true);
  document.addEventListener('click', onRunClick, true);
  testButton.addEventListener('click', test);

  window.__rhAutoCancelTest = test;
  window.__rhAutoCancelStop = () => {
    stopped = true;
    clearTimers(round);
    clearInterval(poll);
    round = null;
    window.removeEventListener('click', onManualCancel, true);
    document.removeEventListener('click', onRunClick, true);
    for (const doc of hooks.values()) doc.removeEventListener('click', onRunClick, true);
    hooks.clear();
    showClaim();
    testButton.disabled = true;
    setStatus('已停止 · 刷新可恢复');
  };

  showClaim();
  setStatus('等待点击「运行」');
  log(`${VERSION} 已启动。历史认领不参与自动点击。`);
  safeScan();
  poll = setInterval(safeScan, POLL_MS);
})();
