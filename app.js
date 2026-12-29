'use strict';

/* ==================================================================
 * 운동 기록 PWA 프로토타입 (바닐라 JS, 빌드 없음)
 *
 *  1. 상수·기본 종목        4. 상태·조회            7. 화면(뷰)
 *  2. 순수 로직(노드 테스트)  5. 운동 진행 로직        8. 이벤트·초기화
 *  3. IndexedDB             6. 타이머·기기 기능
 *
 * [IndexedDB 구조]  DB: planfit-proto-db (v1)
 *  exercises {id, name, part, favorite, custom, increment, createdAt}
 *      increment: 종목별 증량 폭(kg). 0이면 증량 제안 안 함.
 *  routines  {id, name, items:[{exerciseId, targetSets, targetReps}], createdAt, lastUsedAt}
 *      targetReps 0 = 목표 미설정(증량 제안 없음)
 *  sessions  {id, routineId, routineName, startedAt, endedAt,
 *             items:[{exerciseId, name, part, targetSets, targetReps, progression}]}
 *  sets      {id, sessionId, exerciseId, setNo, weight, reps, extra, doneAt}
 *      완료한 세트만 저장. extra = 목표 세트 수를 넘겨 추가한 세트(증량 판정 제외)
 *  meta      {key, value}  key: settings | active(진행 중 운동) | lastBackupAt | seeded
 * ================================================================== */

/* ---------- 1. 상수 ---------- */
const APP_ID = 'planfit-proto';
const APP_VERSION = '0.1.1';
const SCHEMA = 1;
const DB_NAME = 'planfit-proto-db';
const DB_VERSION = 1;
const STORES = ['exercises', 'routines', 'sessions', 'sets', 'meta'];
const PARTS = ['가슴', '등', '하체', '어깨', '팔', '코어'];
const WEIGHT_STEP = 2.5;
const DEFAULT_INCREMENT = 2.5;
// 숫자 필드 상한. UI 입력과 백업 검증이 같은 값을 쓴다.
const MAX_TARGET_SETS = 10;
const MAX_TARGET_REPS = 50;
const MAX_WEIGHT = 999;
const MAX_REPS = 999;
const MAX_INCREMENT = 50;
const DEFAULT_SETTINGS = { restSec: 90, sound: true, vibrate: true, wakeLock: true, notify: true };

// [부위, 이름, 증량 폭]. 맨몸·어시스트 종목은 0(자동 증량 제안 끔).
const DEFAULT_EXERCISES = [
  ['가슴', '바벨 벤치프레스', 2.5], ['가슴', '인클라인 덤벨 프레스', 2.5], ['가슴', '체스트 프레스 머신', 2.5],
  ['가슴', '펙덱 플라이', 2.5], ['가슴', '케이블 크로스오버', 2.5], ['가슴', '어시스트 딥스', 0],
  ['등', '랫풀다운', 2.5], ['등', '시티드 케이블 로우', 2.5], ['등', '바벨 로우', 2.5], ['등', '원암 덤벨 로우', 2.5],
  ['등', '어시스트 풀업', 0], ['등', '케이블 암풀다운', 2.5], ['등', '백 익스텐션', 0],
  ['하체', '바벨 스쿼트', 2.5], ['하체', '레그 프레스', 2.5], ['하체', '레그 익스텐션', 2.5], ['하체', '레그 컬', 2.5],
  ['하체', '루마니안 데드리프트', 2.5], ['하체', '덤벨 런지', 2.5], ['하체', '힙 어브덕션 머신', 2.5], ['하체', '카프 레이즈', 2.5],
  ['어깨', '오버헤드 프레스', 2.5], ['어깨', '덤벨 숄더 프레스', 2.5], ['어깨', '숄더 프레스 머신', 2.5],
  ['어깨', '사이드 레터럴 레이즈', 2.5], ['어깨', '리어 델트 플라이 머신', 2.5], ['어깨', '케이블 페이스 풀', 2.5],
  ['팔', '이지바 컬', 2.5], ['팔', '덤벨 해머 컬', 2.5], ['팔', '케이블 트라이셉스 푸시다운', 2.5],
  ['팔', '라잉 트라이셉스 익스텐션', 2.5], ['팔', '오버헤드 트라이셉스 익스텐션', 2.5],
  ['코어', '어브도미널 크런치 머신', 2.5], ['코어', '행잉 레그 레이즈', 0], ['코어', '크런치', 0], ['코어', '케이블 우드촙', 2.5],
];

function seedExercises() {
  return DEFAULT_EXERCISES.map((d, i) => ({
    id: 'ex-' + String(i + 1).padStart(2, '0'),
    name: d[1], part: d[0], favorite: false, custom: false, increment: d[2], createdAt: 0,
  }));
}

/* ---------- 2. 순수 로직 ---------- */
function round2(n) { return Math.round(n * 100) / 100; }
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtKg(n) { return String(round2(Number(n) || 0)); }

function parseWeight(s) {
  const n = parseFloat(String(s).replace(',', '.'));
  if (!isFinite(n) || n < 0) return null;
  return Math.min(round2(n), 999);
}
function parseReps(s) {
  const n = parseInt(s, 10);
  if (!isFinite(n) || n < 0) return null;
  return Math.min(n, 999);
}

// 타이머는 "종료 시각 - 현재 시각"으로만 계산한다(매초 차감 금지).
function remainingMs(endAt, now) { return Math.max(0, endAt - now); }
function fmtClock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(s / 60) + ':' + pad2(s % 60);
}
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return (h ? h + ':' + pad2(m) : String(m)) + ':' + pad2(s % 60);
}
function fmtDur(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m >= 60 ? Math.floor(m / 60) + '시간 ' + (m % 60) + '분' : m + '분';
}

const WD = ['일', '월', '화', '수', '목', '금', '토'];
function dateKey(ts) { const d = new Date(ts); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function fmtDate(ts) { const d = new Date(ts); return (d.getMonth() + 1) + '월 ' + d.getDate() + '일 (' + WD[d.getDay()] + ')'; }
function fmtDateY(ts) { return new Date(ts).getFullYear() + '년 ' + fmtDate(ts); }
function fmtTime(ts) { const d = new Date(ts); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function fmtDateTime(ts) { return fmtDateY(ts) + ' ' + fmtTime(ts); }

function uid(prefix) {
  const r = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
    : Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  return prefix + '-' + r;
}

/**
 * 점진적 과부하 판정.
 *  item: 지난 세션의 종목 정보 {targetSets, targetReps}
 *  sets: 그 세션에서 "완료한" 세트 [{weight, reps, extra}]
 *  increment: 종목별 증량 폭(kg)
 * 제안 조건: 목표 설정됨 + 증량 폭 > 0 + 본세트(추가 세트 제외)를 목표 세트 수만큼 모두 완료
 *           + 모든 본세트 동일 중량 + 모든 본세트 목표 횟수 이상.
 */
function evaluateProgression(item, sets, increment) {
  const no = reason => ({ suggest: false, reason });
  if (!item || !(item.targetSets > 0) || !(item.targetReps > 0)) return no('no-target');
  if (!(increment > 0)) return no('increment-off');
  const main = (sets || []).filter(s => !s.extra);
  if (main.length < item.targetSets) return no('incomplete');
  const w = main[0].weight;
  if (!(w > 0)) return no('no-weight');
  if (main.some(s => s.weight !== w)) return no('mixed-weight');
  if (main.some(s => !(s.reps >= item.targetReps))) return no('missed-reps');
  return { suggest: true, from: w, to: round2(w + increment) };
}

/** 지난 기록으로 이번 세트 기본값을 만든다. lastSets: 지난 세션의 완료 세트(없으면 []). */
function buildPrefillSets(lastSets, targetSets, targetReps) {
  const main = (lastSets || []).filter(s => !s.extra);
  const src = main.length ? main : (lastSets || []);
  // 목표 세트 수는 1~MAX_TARGET_SETS 정수만 인정한다(손상된 값으로 대량 생성되는 것 방지).
  const ts = Math.min(Math.floor(Number(targetSets)) || 0, MAX_TARGET_SETS);
  const count = ts > 0 ? ts : (src.length || 3);
  const out = [];
  for (let i = 0; i < count; i++) {
    const p = src.length ? src[Math.min(i, src.length - 1)] : null;
    out.push({ weight: p ? p.weight : 0, reps: p ? p.reps : (targetReps > 0 ? targetReps : 10) });
  }
  return out;
}

/** 백업 JSON 구조 검증. 통과해야만 덮어쓰기를 진행한다. */
function validateBackup(obj) {
  const errors = [];
  const err = m => { if (errors.length < 30) errors.push(m); };
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isStr = v => typeof v === 'string' && v.length > 0;
  const isNum = v => typeof v === 'number' && isFinite(v);
  const isInt = (v, lo, hi) => isNum(v) && Math.floor(v) === v && v >= lo && v <= hi;
  const done = () => ({ ok: errors.length === 0, errors });

  if (!isObj(obj)) { err('파일 최상위가 객체가 아닙니다.'); return done(); }
  if (obj.app !== APP_ID) err('이 앱의 백업 파일이 아닙니다 (app 값 불일치).');
  if (obj.schema !== SCHEMA) err('지원하지 않는 백업 형식 버전입니다 (schema: ' + String(obj.schema) + ').');
  const d = obj.data;
  if (!isObj(d)) { err('data 항목이 없습니다.'); return done(); }
  for (const k of ['exercises', 'routines', 'sessions', 'sets']) {
    if (!Array.isArray(d[k])) err('data.' + k + ' 배열이 없습니다.');
  }
  if (errors.length) return done();

  const ids = (arr, name) => {
    const seen = new Set();
    arr.forEach((x, i) => {
      if (!isObj(x)) return err(name + '[' + i + ']: 객체가 아닙니다.');
      if (!isStr(x.id)) return err(name + '[' + i + ']: id가 없습니다.');
      if (seen.has(x.id)) err(name + '[' + i + ']: id가 중복됩니다.');
      seen.add(x.id);
    });
    return seen;
  };
  ids(d.exercises, 'exercises');
  ids(d.routines, 'routines');
  const sessIds = ids(d.sessions, 'sessions');
  const setIds = ids(d.sets, 'sets');

  d.exercises.forEach((e, i) => {
    if (!isObj(e)) return;
    if (!isStr(e.name)) err('exercises[' + i + ']: name이 없습니다.');
    if (!PARTS.includes(e.part)) err('exercises[' + i + ']: part 값이 올바르지 않습니다.');
    if (e.increment != null && !(isNum(e.increment) && e.increment >= 0 && e.increment <= MAX_INCREMENT)) err('exercises[' + i + ']: increment가 올바르지 않습니다.');
  });
  d.routines.forEach((r, i) => {
    if (!isObj(r)) return;
    if (!isStr(r.name)) err('routines[' + i + ']: name이 없습니다.');
    if (!Array.isArray(r.items)) return err('routines[' + i + ']: items 배열이 없습니다.');
    r.items.forEach((it, j) => {
      if (!isObj(it) || !isStr(it.exerciseId)) return err('routines[' + i + '].items[' + j + ']: exerciseId가 없습니다.');
      if (!isInt(it.targetSets, 1, MAX_TARGET_SETS)) err('routines[' + i + '].items[' + j + ']: targetSets가 올바르지 않습니다 (1~' + MAX_TARGET_SETS + ' 정수).');
      if (!isInt(it.targetReps, 0, MAX_TARGET_REPS)) err('routines[' + i + '].items[' + j + ']: targetReps가 올바르지 않습니다 (0~' + MAX_TARGET_REPS + ' 정수).');
    });
  });
  d.sessions.forEach((s, i) => {
    if (!isObj(s)) return;
    if (!isNum(s.startedAt)) err('sessions[' + i + ']: startedAt이 없습니다.');
    if (!isNum(s.endedAt)) err('sessions[' + i + ']: endedAt이 없습니다.');
    if (!Array.isArray(s.items)) return err('sessions[' + i + ']: items 배열이 없습니다.');
    s.items.forEach((it, j) => {
      if (!isObj(it) || !isStr(it.exerciseId)) return err('sessions[' + i + '].items[' + j + ']: exerciseId가 없습니다.');
      if (it.targetSets != null && !isInt(it.targetSets, 0, MAX_TARGET_SETS)) err('sessions[' + i + '].items[' + j + ']: targetSets가 올바르지 않습니다.');
      if (it.targetReps != null && !isInt(it.targetReps, 0, MAX_TARGET_REPS)) err('sessions[' + i + '].items[' + j + ']: targetReps가 올바르지 않습니다.');
    });
  });
  d.sets.forEach((s, i) => {
    if (!isObj(s)) return;
    if (!isStr(s.sessionId) || !sessIds.has(s.sessionId)) err('sets[' + i + ']: 존재하지 않는 sessionId입니다.');
    if (!isStr(s.exerciseId)) err('sets[' + i + ']: exerciseId가 없습니다.');
    if (!(isNum(s.weight) && s.weight >= 0 && s.weight <= MAX_WEIGHT)) err('sets[' + i + ']: weight가 올바르지 않습니다.');
    if (!isInt(s.reps, 0, MAX_REPS)) err('sets[' + i + ']: reps가 올바르지 않습니다.');
    if (!isNum(s.setNo)) err('sets[' + i + ']: setNo가 없습니다.');
  });
  // 진행 중 운동(meta.active): 복원 직후 화면 렌더·운동 종료에 그대로 쓰이므로 중첩 필드까지 모두 확인한다.
  const checkActive = a => {
    const P = 'meta.active';
    if (!isObj(a)) return err(P + ': 객체가 아닙니다.');
    if (!isStr(a.id)) err(P + ': id가 없습니다.');
    else if (sessIds.has(a.id)) err(P + ': id가 기존 세션과 충돌합니다.');
    if (!isNum(a.startedAt)) err(P + ': startedAt이 숫자가 아닙니다.');
    if (a.routineName != null && typeof a.routineName !== 'string') err(P + ': routineName이 올바르지 않습니다.');
    if (a.cur != null && !isObj(a.cur)) err(P + ': cur가 올바르지 않습니다.');
    if (!Array.isArray(a.exercises)) return err(P + ': exercises 배열이 없습니다.');
    const seen = new Set();
    a.exercises.forEach((x, i) => {
      const X = P + '.exercises[' + i + ']';
      if (!isObj(x)) return err(X + ': 객체가 아닙니다.');
      if (!isStr(x.exerciseId)) err(X + ': exerciseId가 없습니다.');
      if (x.targetSets != null && !isInt(x.targetSets, 0, MAX_TARGET_SETS)) err(X + ': targetSets가 올바르지 않습니다.');
      if (x.targetReps != null && !isInt(x.targetReps, 0, MAX_TARGET_REPS)) err(X + ': targetReps가 올바르지 않습니다.');
      if (x.suggestion != null && !(isObj(x.suggestion) && isNum(x.suggestion.from) && isNum(x.suggestion.to))) err(X + ': suggestion이 올바르지 않습니다.');
      if (!Array.isArray(x.sets)) return err(X + ': sets 배열이 없습니다.');
      x.sets.forEach((s, j) => {
        const T = X + '.sets[' + j + ']';
        if (!isObj(s)) return err(T + ': 객체가 아닙니다.');
        if (!isStr(s.id)) err(T + ': id가 없습니다.');
        else {
          if (seen.has(s.id)) err(T + ': id가 중복됩니다.');
          if (setIds.has(s.id)) err(T + ': id가 기존 세트와 충돌합니다.');
          seen.add(s.id);
        }
        if (!(isNum(s.weight) && s.weight >= 0 && s.weight <= MAX_WEIGHT)) err(T + ': weight가 올바르지 않습니다.');
        if (!isInt(s.reps, 0, MAX_REPS)) err(T + ': reps가 올바르지 않습니다.');
        if (s.doneAt != null && !isNum(s.doneAt)) err(T + ': doneAt이 올바르지 않습니다.');
      });
    });
  };
  if (d.meta != null) {
    if (!Array.isArray(d.meta)) err('data.meta가 배열이 아닙니다.');
    else d.meta.forEach((m, i) => {
      if (!isObj(m) || !isStr(m.key)) return err('meta[' + i + ']: key가 없습니다.');
      if (m.key === 'active' && m.value != null) checkActive(m.value);
    });
  }
  const res = done();
  if (res.ok) {
    res.counts = { exercises: d.exercises.length, routines: d.routines.length, sessions: d.sessions.length, sets: d.sets.length };
    const t = Date.parse(obj.exportedAt);
    res.exportedAt = isFinite(t) ? t : null;
  }
  return res;
}

/* 노드에서 순수 로직만 테스트할 수 있게 내보낸다. 브라우저에서는 아래 UI 코드가 실행된다. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    APP_ID, SCHEMA, PARTS, DEFAULT_EXERCISES, seedExercises, round2, fmtKg, parseWeight, parseReps,
    remainingMs, fmtClock, fmtElapsed, fmtDur, dateKey, evaluateProgression, buildPrefillSets, validateBackup,
  };
}

if (typeof document !== 'undefined') (function () {

/* ---------- 3. IndexedDB ---------- */
let db = null;

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('이 브라우저는 IndexedDB를 지원하지 않습니다'));
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { return reject(e); }
    req.onupgradeneeded = () => {
      const d = req.result;
      const mk = (name, opt) => d.objectStoreNames.contains(name) ? null : d.createObjectStore(name, opt);
      mk('exercises', { keyPath: 'id' });
      mk('routines', { keyPath: 'id' });
      const se = mk('sessions', { keyPath: 'id' });
      if (se) se.createIndex('startedAt', 'startedAt');
      const st = mk('sets', { keyPath: 'id' });
      if (st) { st.createIndex('sessionId', 'sessionId'); st.createIndex('exerciseId', 'exerciseId'); }
      mk('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      db = req.result;
      db.onversionchange = () => { db.close(); db = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('DB 열기 실패'));
    req.onblocked = () => reject(new Error('다른 탭이 DB를 사용 중입니다'));
  });
}

/** 하나의 트랜잭션 안에서 fn(t)이 요청을 동기적으로 큐잉한다. 완료(commit) 시 resolve. */
function tx(stores, mode, fn) {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('저장소가 열려 있지 않습니다'));
    let t;
    try { t = db.transaction(stores, mode); } catch (e) { return reject(e); }
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error || new Error('저장소 오류'));
    t.onabort = () => reject(t.error || new Error('저장이 중단되었습니다'));
    try { result = fn(t); } catch (e) { try { t.abort(); } catch (_) { /* 이미 종료 */ } reject(e); }
  });
}
function dbGetAll(store) { return tx([store], 'readonly', t => t.objectStore(store).getAll()).then(r => r.result); }
function dbPut(store, value) { return tx([store], 'readwrite', t => { t.objectStore(store).put(value); }); }
function dbDel(store, key) { return tx([store], 'readwrite', t => { t.objectStore(store).delete(key); }); }
function metaPut(key, value) { return dbPut('meta', { key, value }); }

/** 저장 실패를 사용자에게 알리고 true/false로 돌려준다. */
async function safe(promise) {
  try { await promise; return true; } catch (e) { reportSaveError(e); return false; }
}
function reportSaveError(e) {
  console.error('[save]', e);
  const name = e && e.name;
  const why = name === 'QuotaExceededError' ? '기기 저장 공간이 부족합니다.' : ((e && e.message) || String(e));
  showBanner('저장 실패: ' + why + ' 방금 변경이 기기에 저장되지 않았을 수 있습니다. 설정 > 백업에서 JSON 내보내기를 해 두세요.');
}

/* ---------- 4. 상태·조회 ---------- */
const S = {
  exercises: [], routines: [], sessions: [], sets: [],
  settings: Object.assign({}, DEFAULT_SETTINGS),
  active: null,
  lastBackupAt: null,
  storage: { persisted: null, usage: null, quota: null },
  sw: 'unknown',
  ui: { exFilter: '전체', histMode: 'date', picker: null },
};
let route = { name: 'home' };

async function loadAll() {
  const [ex, ro, se, st, meta] = await Promise.all(STORES.map(dbGetAll));
  const m = {};
  meta.forEach(r => { m[r.key] = r.value; });
  S.exercises = ex.map(e => Object.assign({ favorite: false, custom: false, increment: DEFAULT_INCREMENT }, e));
  S.routines = ro.map(r => Object.assign({ items: [] }, r));
  S.sessions = se.map(s => Object.assign({ items: [] }, s));
  S.sets = st;
  S.settings = Object.assign({}, DEFAULT_SETTINGS, m.settings || {});
  S.active = m.active || null;
  S.lastBackupAt = m.lastBackupAt || null;
  // 기본 종목은 최초 1회만 넣는다. 이후 사용자가 지워도 다시 넣지 않는다.
  if (!m.seeded) {
    if (S.exercises.length === 0) {
      const seed = seedExercises();
      await tx(['exercises', 'meta'], 'readwrite', t => {
        const os = t.objectStore('exercises');
        seed.forEach(e => os.put(e));
        t.objectStore('meta').put({ key: 'seeded', value: true });
      });
      S.exercises = seed;
    } else {
      await metaPut('seeded', true);
    }
  }
}

const exById = id => S.exercises.find(e => e.id === id);
const routineById = id => S.routines.find(r => r.id === id);
const sessionById = id => S.sessions.find(s => s.id === id);

function setsOfSession(sessionId) {
  return S.sets.filter(s => s.sessionId === sessionId).sort((a, b) => a.setNo - b.setNo);
}
/** 종목의 세션별 기록(최신순). [{session, sets}] */
function exerciseHistory(exId, limit) {
  const by = new Map();
  for (const s of S.sets) {
    if (s.exerciseId !== exId) continue;
    let arr = by.get(s.sessionId);
    if (!arr) by.set(s.sessionId, arr = []);
    arr.push(s);
  }
  const out = [];
  by.forEach((sets, sid) => {
    const session = sessionById(sid);
    if (session) out.push({ session, sets: sets.sort((a, b) => a.setNo - b.setNo) });
  });
  out.sort((a, b) => b.session.startedAt - a.session.startedAt);
  return limit ? out.slice(0, limit) : out;
}
function lastUsedMap() {
  const at = new Map(S.sessions.map(s => [s.id, s.startedAt]));
  const m = new Map();
  for (const s of S.sets) {
    const t = at.get(s.sessionId) || 0;
    if (t > (m.get(s.exerciseId) || 0)) m.set(s.exerciseId, t);
  }
  return m;
}
function sortExercises(list, last) {
  return list.sort((a, b) =>
    (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) ||
    (last.get(b.id) || 0) - (last.get(a.id) || 0) ||
    a.name.localeCompare(b.name, 'ko'));
}
function setsSummary(sets) {
  if (!sets.length) return '';
  const same = sets.every(s => s.weight === sets[0].weight && s.reps === sets[0].reps);
  if (same) return fmtKg(sets[0].weight) + 'kg × ' + sets[0].reps + '회 × ' + sets.length + '세트';
  return sets.map(s => fmtKg(s.weight) + '×' + s.reps).join(', ');
}

/* ---------- 5. 운동 진행 ---------- */
let activeSaving = null;   // 진행 중인 자동저장 루프(Promise). 없으면 null
let activeDirty = false;
let activeLock = false;    // 운동 종료·백업 복원 트랜잭션 중에는 meta.active 자동저장을 막는다

/** 진행 중 운동 상태를 즉시 IndexedDB(meta.active)에 반영한다. 쓰기는 직렬화된다. 잠금 중에는 아무것도 하지 않는다. */
function saveActive() {
  if (activeLock) return Promise.resolve();
  activeDirty = true;
  if (!activeSaving) {
    const p = activeSaving = runActiveSave().then(() => { if (activeSaving === p) activeSaving = null; });
  }
  return activeSaving;
}
async function runActiveSave() {
  while (activeDirty && !activeLock) {
    activeDirty = false;
    await safe(S.active ? metaPut('active', S.active) : dbDel('meta', 'active'));
  }
}
/** 종료·복원 트랜잭션 전에 호출: 틱 중지 → 자동저장 잠금 → 이미 진행 중인 저장이 끝날 때까지 대기.
 *  이후 visibilitychange·pagehide·타이머 만료가 겹쳐도 meta.active를 다시 쓰지 못한다. */
async function lockActive() {
  stopTick();
  activeLock = true;
  activeDirty = false;
  if (activeSaving) await activeSaving;
}
/** 트랜잭션이 실패했을 때만 호출: 잠금을 풀고 운동을 그대로 이어간다(잠금 중 놓친 변경도 다시 저장). */
function unlockActive() {
  activeLock = false;
  if (S.active) { ensureTick(); saveActive(); }
}

function buildWorkoutExercise(exId, targetSets, targetReps) {
  const e = exById(exId);
  const hist = exerciseHistory(exId, 1)[0];
  const sets = buildPrefillSets(hist ? hist.sets : [], targetSets, targetReps)
    .map(p => ({ id: uid('st'), weight: p.weight, reps: p.reps, done: false, doneAt: null, extra: false }));
  let suggestion = null;
  if (hist && e) {
    const item = (hist.session.items || []).find(it => it.exerciseId === exId);
    const r = evaluateProgression(item, hist.sets, e.increment);
    // sourceSessionId: 어떤 기록에서 나온 제안인지. 적용은 "from → to" 절대값이라 여러 번 눌러도 중복 증량되지 않는다.
    if (r.suggest) suggestion = { from: r.from, to: r.to, sourceSessionId: hist.session.id, status: 'pending' };
  }
  return { exerciseId: exId, name: e ? e.name : '', targetSets: targetSets || 0, targetReps: targetReps || 0, sets, suggestion };
}

async function startWorkout(routine) {
  if (S.active) { toast('진행 중인 운동이 있습니다'); return openWorkout(); }
  const now = Date.now();
  const a = {
    id: uid('se'), routineId: routine ? routine.id : null, routineName: routine ? routine.name : '자유 운동',
    startedAt: now, exercises: [], cur: { ex: 0, set: 0 }, timer: null,
  };
  if (routine) {
    routine.items.forEach(it => { if (exById(it.exerciseId)) a.exercises.push(buildWorkoutExercise(it.exerciseId, it.targetSets, it.targetReps)); });
    routine.lastUsedAt = now;
    safe(dbPut('routines', routine));
  }
  S.active = a;
  unlockAudio();
  await saveActive();
  ensureTick();
  acquireWakeLock();
  openWorkout();
}
function openWorkout() {
  if (route.name === 'workout') return render();
  go({ name: 'workout', d: 1 });
}

function fixCur(a) {
  a.cur = a.cur || { ex: 0, set: 0 };
  a.cur.ex = clamp(a.cur.ex | 0, 0, Math.max(0, a.exercises.length - 1));
  const ex = a.exercises[a.cur.ex];
  a.cur.set = clamp(a.cur.set | 0, 0, Math.max(0, (ex ? ex.sets.length : 1) - 1));
}
/** (ei, si) 다음에 할 미완료 세트: 같은 종목 뒤 → 같은 종목 앞 → 다음 종목 순. */
function findNextUndone(a, ei, si) {
  if (ei == null) { ei = a.cur.ex; si = a.cur.set; }
  const n = a.exercises.length;
  if (!n) return null;
  const cur = a.exercises[ei] ? a.exercises[ei].sets : [];
  for (let j = si + 1; j < cur.length; j++) if (!cur[j].done) return { ex: ei, set: j };
  for (let j = 0; j < Math.min(si, cur.length); j++) if (!cur[j].done) return { ex: ei, set: j };
  for (let k = 1; k < n; k++) {
    const xi = (ei + k) % n;
    const j = a.exercises[xi].sets.findIndex(s => !s.done);
    if (j >= 0) return { ex: xi, set: j };
  }
  return null;
}

let lastCompleteAt = 0;
/** 세트 완료: 자동저장 + 휴식 타이머 시작 + 다음 세트 선택을 한 번에. */
function completeSet(ei, si) {
  const a = S.active;
  const set = a && a.exercises[ei] && a.exercises[ei].sets[si];
  if (!set || set.done) return;
  set.done = true;
  set.doneAt = Date.now();
  lastCompleteAt = set.doneAt;
  const next = findNextUndone(a, ei, si);
  if (next) a.cur = next;
  startRest(S.settings.restSec);
  saveActive();
  vibrate(30);
  render();
}
function uncompleteSet(ei, si) {
  const set = S.active.exercises[ei].sets[si];
  set.done = false;
  set.doneAt = null;
  S.active.cur = { ex: ei, set: si };
  saveActive();
  render();
}
/** 무게 변경. 아직 안 한 뒤 세트 중 같은 무게였던 세트는 함께 바꾼다(반복 입력 줄이기). */
function setWeight(ex, idx, v) {
  const set = ex.sets[idx];
  const old = set.weight;
  set.weight = v;
  if (set.done) return;
  for (let j = idx + 1; j < ex.sets.length; j++) {
    if (!ex.sets[j].done && ex.sets[j].weight === old) ex.sets[j].weight = v;
  }
}
function applySuggestion(ex, apply) {
  const sug = ex.suggestion;
  if (!sug) return;
  const w = apply ? sug.to : sug.from;
  ex.sets.forEach(s => {
    if (s.done || s.extra) return;
    s.weight = w;
    if (apply && ex.targetReps > 0) s.reps = ex.targetReps;
  });
  sug.status = apply ? 'applied' : 'kept';
}

/** 운동 종료: 완료한 세트만 세션으로 저장(단일 트랜잭션). 성공 시 세션을 돌려준다. */
let finishing = null;
function finishWorkout() {
  // 연속 호출(중복 터치)은 같은 종료 작업을 공유한다 → 세션이 두 번 저장·중복 반영되지 않는다.
  if (!finishing) finishing = doFinishWorkout().finally(() => { finishing = null; });
  return finishing;
}
async function doFinishWorkout() {
  if (!S.active || activeLock) return null;
  await lockActive();
  const a = S.active;
  if (!a) { unlockActive(); return null; }
  const now = Date.now();
  const items = [], sets = [];
  a.exercises.forEach(ex => {
    const done = ex.sets.filter(s => s.done);
    if (!done.length) return;
    const e = exById(ex.exerciseId);
    items.push({
      exerciseId: ex.exerciseId, name: e ? e.name : ex.name, part: e ? e.part : '',
      targetSets: ex.targetSets || 0, targetReps: ex.targetReps || 0,
      progression: ex.suggestion ? { from: ex.suggestion.from, to: ex.suggestion.to, status: ex.suggestion.status } : null,
    });
    done.forEach((s, i) => sets.push({
      id: s.id, sessionId: a.id, exerciseId: ex.exerciseId, setNo: i + 1,
      weight: s.weight, reps: s.reps, extra: !!s.extra, doneAt: s.doneAt || now,
    }));
  });
  if (!sets.length) { unlockActive(); return null; }
  const session = { id: a.id, routineId: a.routineId, routineName: a.routineName, startedAt: a.startedAt, endedAt: now, items };
  try {
    await tx(['sessions', 'sets', 'meta'], 'readwrite', t => {
      t.objectStore('sessions').put(session);
      const os = t.objectStore('sets');
      sets.forEach(x => os.put(x));
      t.objectStore('meta').delete('active');
    });
  } catch (e) { unlockActive(); reportSaveError(e); return null; }
  // 메모리 반영은 DB의 put과 같은 의미로: 같은 id가 이미 있으면 교체한다(중복 id가 쌓이지 않게).
  const newIds = new Set(sets.map(x => x.id));
  S.sessions = S.sessions.filter(x => x.id !== session.id);
  S.sessions.push(session);
  S.sets = S.sets.filter(x => !newIds.has(x.id));
  S.sets.push(...sets);
  endActive();
  activeLock = false;   // active는 DB·메모리 모두에서 지워졌다. 다음 운동의 자동저장을 위해 해제
  return session;
}
function endActive() {
  S.active = null;
  cancelBeep();
  restFlashUntil = 0;
  stopTick();
  releaseWakeLock();
}

/* ---------- 6. 타이머·기기 기능 ---------- */
let tickHandle = null;
let restFlashUntil = 0;

function ensureTick() { if (!tickHandle && !activeLock) tickHandle = setInterval(tick, 250); }
function stopTick() { if (tickHandle) { clearInterval(tickHandle); tickHandle = null; } }

function startRest(sec) {
  const a = S.active;
  if (!a) return;
  const ms = clamp(Number(sec) || 90, 5, 3600) * 1000;
  a.timer = { endAt: Date.now() + ms, total: ms };
  restFlashUntil = 0;
  beepToken++;          // 새 타이머: 이전 타이머의 보류된 즉시 재생은 무효
  scheduleBeep();
  ensureTick();
}
function adjustRest(deltaSec) {
  const a = S.active;
  if (!a || !a.timer) return;
  const now = Date.now();
  a.timer.endAt += deltaSec * 1000;
  if (a.timer.endAt <= now) return skipRest();
  a.timer.total = Math.max(a.timer.total + deltaSec * 1000, a.timer.endAt - now);
  scheduleBeep();
  saveActive();
  updateLive();
}
function skipRest() {
  const a = S.active;
  if (!a) return;
  a.timer = null;
  cancelBeep();
  saveActive();
  updateWkBar();
}
function tick() {
  const a = S.active;
  if (!a || activeLock) return stopTick();
  const now = Date.now();
  if (a.timer && now >= a.timer.endAt) onRestEnd(now - a.timer.endAt);
  updateLive();
}
function onRestEnd(lateMs) {
  const a = S.active;
  a.timer = null;
  saveActive();
  // 백그라운드에서 늦게 감지한 경우(5초 초과)에는 뒤늦은 소리·진동을 내지 않는다.
  if (lateMs < 5000) { alarmSound(); vibrate([300, 120, 300, 120, 300]); } else cancelBeep();
  notifyRestEnd(false);
  restFlashUntil = Date.now() + 8000;
  setTimeout(() => { if (restFlashUntil && Date.now() >= restFlashUntil) updateWkBar(); }, 8200);
  updateWkBar();
  if (route.name !== 'workout') toast('휴식 끝! 다음 세트를 시작하세요');
}

/* 소리: WebAudio 비프. 가능하면 종료 시각에 맞춰 오디오 타임라인에 미리 예약한다
 * (JS 타이머가 백그라운드에서 지연돼도 소리는 제때 나도록). 예약이 안 됐으면 종료 감지 시 즉시 재생. */
let audioCtx = null;
let scheduled = null; // {at, nodes}
let beepToken = 0;    // 취소·새 타이머 시작마다 증가. 보류 중인 resume().then(play)를 무효화한다
const BEEP_MAX_LATE_MS = 1500;

function getCtx() {
  if (audioCtx) return audioCtx;
  const C = window.AudioContext || window.webkitAudioContext;
  if (!C) return null;
  try {
    audioCtx = new C();
    audioCtx.onstatechange = () => { if (audioCtx.state === 'running' && !scheduled) scheduleBeep(); };
  } catch (e) { audioCtx = null; }
  return audioCtx;
}
function unlockAudio() {
  const c = getCtx();
  if (c && c.state !== 'running') { try { const p = c.resume(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 무시 */ } }
}
function makeBeep(c, at) {
  const nodes = [];
  [[0, 880], [0.28, 880], [0.56, 1175]].forEach(([off, freq]) => {
    const t = at + off;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.6, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(g);
    g.connect(c.destination);
    osc.start(t);
    osc.stop(t + 0.24);
    nodes.push(osc, g);
  });
  return nodes;
}
function clearScheduled() {
  if (!scheduled) return;
  scheduled.nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* 무시 */ } });
  scheduled = null;
}
function cancelBeep() {
  beepToken++;
  clearScheduled();
}
function scheduleBeep() {
  clearScheduled();
  const t = S.active && S.active.timer;
  if (!t || !S.settings.sound) return;
  const c = getCtx();
  if (!c || c.state !== 'running') return;
  const delay = (t.endAt - Date.now()) / 1000;
  if (delay <= 0) return;
  try { const at = c.currentTime + delay; scheduled = { at, nodes: makeBeep(c, at) }; } catch (e) { scheduled = null; }
}
function beepNow() {
  const c = getCtx();
  if (!c) return false;
  const play = () => { try { makeBeep(c, c.currentTime + 0.05); } catch (e) { /* 무시 */ } };
  if (c.state === 'running') { play(); return true; }
  // 오디오가 멈춰 있으면 resume() 뒤에 재생한다. 단, 그사이 취소·새 타이머가 있었거나
  // resume()이 늦게(사용자가 한참 뒤 화면을 터치했을 때) 끝났으면 철 지난 알람이므로 건너뛴다.
  const token = beepToken, askedAt = Date.now();
  try {
    c.resume().then(() => {
      if (token === beepToken && Date.now() - askedAt <= BEEP_MAX_LATE_MS) play();
    }).catch(() => {});
  } catch (e) { /* 무시 */ }
  return true;
}
function alarmSound() {
  if (!S.settings.sound) return cancelBeep();
  const c = audioCtx;
  // 예약한 비프가 이미 제때 재생됐으면 다시 울리지 않는다.
  if (scheduled && c && c.state === 'running' && c.currentTime >= scheduled.at - 0.15) { scheduled = null; return; }
  cancelBeep();
  beepNow();
}
function vibrate(pattern) {
  if (!S.settings.vibrate || !('vibrate' in navigator)) return false;
  try { return navigator.vibrate(pattern); } catch (e) { return false; }
}

/* 알림: 권한이 있을 때만, 화면이 보이지 않을 때 시도한다(force = 테스트용). */
async function notifyRestEnd(force) {
  if (!S.settings.notify && !force) return false;
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  if (!force && document.visibilityState === 'visible') return false;
  const opt = { body: '다음 세트를 시작하세요', tag: 'planfit-rest', renotify: true, icon: './icon-192.png', badge: './icon-192.png', vibrate: [200, 100, 200] };
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && reg.showNotification) await reg.showNotification('휴식 끝', opt);
    else new Notification('휴식 끝', opt);
    return true;
  } catch (e) { return false; }
}
async function closeNotifications() {
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && reg.getNotifications) (await reg.getNotifications({ tag: 'planfit-rest' })).forEach(n => n.close());
  } catch (e) { /* 무시 */ }
}

/* Wake Lock: 운동 중 + 화면이 보일 때만. 탭 복귀 시 재요청. 실패해도 무시. */
let wakeLock = null;
async function acquireWakeLock() {
  if (wakeLock || !S.active || !S.settings.wakeLock) return;
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!S.active || !S.settings.wakeLock) { lock.release().catch(() => {}); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; updateLive(); });
    updateLive();
  } catch (e) { wakeLock = null; }
}
function releaseWakeLock() {
  const l = wakeLock;
  wakeLock = null;
  if (l) { try { l.release().catch(() => {}); } catch (e) { /* 무시 */ } }
}

async function refreshStorageInfo() {
  try {
    if (navigator.storage && navigator.storage.persisted) S.storage.persisted = await navigator.storage.persisted();
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      S.storage.usage = est.usage; S.storage.quota = est.quota;
    }
  } catch (e) { /* 무시 */ }
}
async function requestPersist() {
  try {
    if (!(navigator.storage && navigator.storage.persist)) return false;
    if (await navigator.storage.persisted()) { S.storage.persisted = true; return true; }
    S.storage.persisted = await navigator.storage.persist();
    return S.storage.persisted;
  } catch (e) { return false; }
}

/* ---------- 7. 화면 ---------- */
const $ = sel => document.querySelector(sel);
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const ICONS = {
  home: '<path d="M3.5 11.5 12 4l8.5 7.5"/><path d="M6 10v9.5h12V10"/>',
  dumbbell: '<path d="M7 6.5v11M17 6.5v11M3.5 9.5v5M20.5 9.5v5M7 12h10"/>',
  calendar: '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10.5h16M8.5 3.5v4M15.5 3.5v4"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.8M12 18.2V21M3 12h2.8M18.2 12H21M5.6 5.6l2 2M16.4 16.4l2 2M5.6 18.4l2-2M16.4 7.6l2-2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  star: '<path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.2-4.1 5.8-.8z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  chevL: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  chevR: '<path d="M9.5 5.5 16 12l-6.5 6.5"/>',
  up: '<path d="M6 14.5l6-6 6 6"/>',
  down: '<path d="M6 9.5l6 6 6-6"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  trend: '<path d="M4 16.5l5.5-5.5 3.5 3.5L20 7.5"/><path d="M14.5 7.5H20V13"/>',
};
function icon(name) { return '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">' + ICONS[name] + '</svg>'; }

/* --- 라우팅: history.state에 화면 상태를 담는다(안드로이드 뒤로가기 지원) --- */
const VIEW_NAMES = ['home', 'exercises', 'history', 'settings', 'workout'];
function sanitizeRoute(st) {
  if (!st || VIEW_NAMES.indexOf(st.name) < 0) return { name: 'home' };
  const r = { name: st.name };
  if (st.id) r.id = st.id;
  if (st.exId) r.exId = st.exId;
  if (st.d) r.d = 1;
  return r;
}
function go(r, opts) {
  route = r;
  if (opts && opts.replace) history.replaceState(r, ''); else history.pushState(r, '');
  render();
}
/** 목록 → 상세. 이미 상세를 보고 있으면(펼친 화면에서 항목 바꾸기) 기록을 쌓지 않고 교체. */
function openDetail(r) {
  r.d = 1;
  go(r, { replace: !!route.d && route.name === r.name });
}
function goBack() {
  if (route.d && history.length > 1) history.back();
  else go({ name: route.name === 'workout' ? 'home' : route.name }, { replace: true });
}

/* --- 시트(하단 모달). 열 때 history 항목을 하나 쌓아 뒤로가기로 닫을 수 있게 한다 --- */
let sheet = null;
let pendingPop = null;
function openSheet(html, opts) {
  const root = $('#sheet-root');
  let hasEntry;
  if (sheet) {
    const prev = sheet;
    sheet = null;
    hasEntry = prev.hasEntry;
    if (prev.resolve) prev.resolve(false);
  } else if (pendingPop) {
    hasEntry = false;
  } else {
    history.pushState(Object.assign({}, route, { sheet: 1 }), '');
    hasEntry = true;
  }
  root.innerHTML = '<div class="backdrop" data-act="sheet-close"></div><div class="sheet" role="dialog" aria-modal="true">' + html + '</div>';
  root.hidden = false;
  sheet = { resolve: (opts && opts.resolve) || null, hasEntry };
  const f = root.querySelector('[data-focus]');
  if (f) { try { f.focus(); } catch (e) { /* 무시 */ } }
}
/** 시트를 닫는다. history가 원래 항목으로 돌아온 뒤 resolve되므로, 이후 화면 이동은 await 뒤에 한다. */
function closeSheet(result, fromPop) {
  return new Promise(done => {
    if (!sheet) return done();
    const s = sheet;
    sheet = null;
    const root = $('#sheet-root');
    root.innerHTML = '';
    root.hidden = true;
    S.ui.picker = null;
    const fin = () => { if (s.resolve) s.resolve(!!result); done(); };
    if (fromPop || !s.hasEntry) return fin();
    const p = () => { if (pendingPop === p) pendingPop = null; fin(); };
    pendingPop = p;
    setTimeout(() => { if (pendingPop === p) p(); }, 700);
    history.back();
  });
}
function confirmSheet(o) {
  return new Promise(resolve => {
    openSheet(
      '<h2>' + esc(o.title) + '</h2>' +
      (o.body ? '<p class="sheet-body">' + o.body + '</p>' : '') +
      '<div class="sheet-btns">' +
      '<button class="btn" data-act="sheet-close">' + esc(o.cancel || '취소') + '</button>' +
      '<button class="btn ' + (o.danger ? 'danger-fill' : 'primary') + '" data-act="sheet-ok">' + esc(o.ok || '확인') + '</button>' +
      '</div>', { resolve });
  });
}
function infoSheet(title, bodyHtml) {
  openSheet('<h2>' + esc(title) + '</h2><div class="sheet-body">' + bodyHtml + '</div>' +
    '<div class="sheet-btns"><button class="btn primary" data-act="sheet-close">확인</button></div>');
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function showBanner(msg) {
  $('#banner-text').textContent = msg;
  $('#banner').hidden = false;
}

function render() {
  if (route.name === 'workout' && !S.active) { route = { name: 'home' }; history.replaceState(route, ''); }
  const view = $('#view');
  const keep = {};
  view.querySelectorAll('[data-scroll]').forEach(el => { keep[el.dataset.scroll] = [el.scrollTop, el.scrollLeft]; });
  document.body.classList.toggle('in-workout', route.name === 'workout');
  view.innerHTML = VIEWS[route.name]();
  view.querySelectorAll('[data-scroll]').forEach(el => {
    const k = keep[el.dataset.scroll];
    if (k) { el.scrollTop = k[0]; el.scrollLeft = k[1]; }
  });
  document.querySelectorAll('#tabs button').forEach(b => {
    const on = b.dataset.tab === route.name;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (route.name === 'workout') {
    ensureVisible($('.wk-nav'), $('.wk-chip.sel'));
    ensureVisible($('.wk-panel'), $('.set.sel'));
  }
  updateLive();
}
/** 스크롤 컨테이너 안에서 el이 보이도록 최소한만 스크롤(조상 요소는 건드리지 않음). */
function ensureVisible(box, el) {
  if (!box || !el) return;
  const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
  if (r.top < b.top) box.scrollTop -= b.top - r.top + 8;
  else if (r.bottom > b.bottom) box.scrollTop += Math.min(r.bottom - b.bottom + 8, r.top - b.top);
  if (r.left < b.left) box.scrollLeft -= b.left - r.left + 8;
  else if (r.right > b.right) box.scrollLeft += r.right - b.right + 8;
}
function setText(el, t) { if (el.textContent !== t) el.textContent = t; }
/** 매 틱마다 바뀌는 숫자(경과 시간·남은 휴식)만 갱신한다. 전체 다시 그리기 없음. */
function updateLive() {
  const a = S.active;
  if (!a) return;
  const now = Date.now();
  const rem = a.timer ? remainingMs(a.timer.endAt, now) : 0;
  document.querySelectorAll('[data-live]').forEach(el => {
    switch (el.dataset.live) {
      case 'elapsed': setText(el, fmtElapsed(now - a.startedAt)); break;
      case 'rest': setText(el, fmtClock(rem)); break;
      case 'rest-inline': setText(el, a.timer ? ' · 휴식 ' + fmtClock(rem) : ''); break;
      case 'rest-fill': el.style.transform = 'scaleX(' + (a.timer ? clamp(rem / a.timer.total, 0, 1) : 0) + ')'; break;
      case 'wake': setText(el, wakeLock ? ' · 화면 켜짐 유지' : ''); break;
    }
  });
}
/** 타이머 시작·종료 때 휴식 영역만 바꾼다. 완료 버튼은 그대로 두어 누르는 중인 터치가 끊기지 않게 한다. */
function updateWkBar() {
  const rest = $('#wk-rest');
  if (rest && S.active) rest.innerHTML = restHtml();
  updateLive();
}

function emptyHtml(title, sub) {
  return '<div class="empty"><b>' + esc(title) + '</b>' + (sub ? '<span>' + esc(sub) + '</span>' : '') + '</div>';
}
function backBtn() { return '<button class="icon-btn back" data-act="back" aria-label="뒤로">' + icon('chevL') + '</button>'; }

function setChips(sets) {
  return '<div class="chips-set">' + sets.map(s =>
    '<span class="chip-set' + (s.extra ? ' extra' : '') + '"><b>' + fmtKg(s.weight) + '</b><small>kg</small> × <b>' + s.reps + '</b></span>').join('') + '</div>';
}
function exerciseRecordsHtml(exId, limit) {
  const hist = exerciseHistory(exId, limit);
  if (!hist.length) return emptyHtml('아직 기록이 없습니다', '운동을 마치면 여기에 쌓입니다');
  return hist.map(h =>
    '<div class="rec"><div class="rec-date">' + fmtDateY(h.session.startedAt) + ' · ' + esc(h.session.routineName || '') + '</div>' + setChips(h.sets) + '</div>').join('');
}
function sessionCardHtml(s, selected) {
  const sets = setsOfSession(s.id);
  const lines = (s.items || []).map(it => {
    const mine = sets.filter(x => x.exerciseId === it.exerciseId);
    return '<li><span>' + esc(it.name) + '</span><span class="muted">' + esc(setsSummary(mine)) + '</span></li>';
  }).join('');
  return '<button class="card sess' + (selected ? ' sel' : '') + '" data-act="sess-open" data-id="' + esc(s.id) + '">' +
    '<div class="sess-top"><b>' + esc(s.routineName || '운동') + '</b><span class="muted">' + fmtTime(s.startedAt) + ' · ' + fmtDur(s.endedAt - s.startedAt) + ' · ' + sets.length + '세트</span></div>' +
    '<ul>' + lines + '</ul></button>';
}

/* --- 홈 --- */
function heroHtml(routines) {
  const a = S.active;
  if (a) {
    let total = 0, done = 0;
    a.exercises.forEach(x => { total += x.sets.length; done += x.sets.filter(s => s.done).length; });
    return '<button class="hero active" data-act="resume"><span class="hero-k">진행 중인 운동</span><span class="hero-t">운동 이어하기</span>' +
      '<span class="hero-s">' + esc(a.routineName) + ' · ' + done + '/' + total + '세트 · <span data-live="elapsed"></span><span data-live="rest-inline"></span></span></button>';
  }
  const usable = routines.filter(r => r.items.some(it => exById(it.exerciseId)));
  const recent = usable.find(r => r.lastUsedAt);
  const cand = recent || usable[0];
  if (cand) {
    return '<button class="hero" data-act="start-routine" data-id="' + esc(cand.id) + '"><span class="hero-k">' + (recent ? '최근 루틴' : '루틴') + '</span>' +
      '<span class="hero-t">' + esc(cand.name) + ' 시작</span>' +
      '<span class="hero-s">' + cand.items.length + '종목' + (recent ? ' · 지난 운동 ' + fmtDate(recent.lastUsedAt) : '') + '</span></button>';
  }
  return '<div class="hero plain"><span class="hero-k">시작하기</span><span class="hero-t">첫 루틴을 만들어 보세요</span>' +
    '<span class="hero-s">루틴에 종목과 목표(세트·횟수)를 넣으면 여기서 바로 시작할 수 있습니다.</span></div>';
}
function routineDetailHtml(r) {
  const items = r.items.map((it, i) => {
    const e = exById(it.exerciseId);
    return '<div class="ri">' +
      '<div class="ri-head"><div class="ri-name"><div class="row-title">' + esc(e ? e.name : '(삭제된 종목)') + '</div><div class="row-sub">' + esc(e ? e.part : '운동 시작 시 건너뜁니다') + '</div></div>' +
      '<div class="ri-tools">' +
      '<button class="icon-btn" data-act="ri-move" data-i="' + i + '" data-d="-1" aria-label="위로"' + (i === 0 ? ' disabled' : '') + '>' + icon('up') + '</button>' +
      '<button class="icon-btn" data-act="ri-move" data-i="' + i + '" data-d="1" aria-label="아래로"' + (i === r.items.length - 1 ? ' disabled' : '') + '>' + icon('down') + '</button>' +
      '<button class="icon-btn" data-act="ri-del" data-i="' + i + '" aria-label="루틴에서 빼기">' + icon('x') + '</button></div></div>' +
      '<div class="ri-targets">' +
      '<div class="mini-step"><span class="lbl">목표 세트</span><button data-act="ri-step" data-i="' + i + '" data-f="targetSets" data-d="-1" aria-label="세트 줄이기">−</button><b>' + it.targetSets + '</b><button data-act="ri-step" data-i="' + i + '" data-f="targetSets" data-d="1" aria-label="세트 늘리기">+</button></div>' +
      '<div class="mini-step"><span class="lbl">목표 횟수</span><button data-act="ri-step" data-i="' + i + '" data-f="targetReps" data-d="-1" aria-label="횟수 줄이기">−</button><b>' + (it.targetReps || '–') + '</b><button data-act="ri-step" data-i="' + i + '" data-f="targetReps" data-d="1" aria-label="횟수 늘리기">+</button></div>' +
      '</div>' + (it.targetReps ? '' : '<p class="hint">목표 횟수 미설정 — 이 종목은 증량 제안을 하지 않습니다.</p>') + '</div>';
  }).join('');
  return '<header class="sub-top">' + backBtn() +
    '<input class="title-input" data-in="routine-name" value="' + esc(r.name) + '" maxlength="30" aria-label="루틴 이름" autocomplete="off"></header>' +
    (items || emptyHtml('종목이 없습니다', '아래 버튼으로 종목을 추가하세요')) +
    '<button class="btn block" data-act="routine-add-ex">' + icon('plus') + '종목 추가</button>' +
    '<button class="btn primary big block" data-act="start-routine" data-id="' + esc(r.id) + '"' + (r.items.length ? '' : ' disabled') + '>' + icon('play') + '이 루틴으로 운동 시작</button>' +
    '<button class="btn danger block" data-act="routine-del">루틴 삭제</button>';
}
function homeSideHtml() {
  const recent = S.sessions.slice().sort((a, b) => b.startedAt - a.startedAt).slice(0, 4);
  const weekAgo = Date.now() - 7 * 86400000;
  const week = S.sessions.filter(s => s.startedAt >= weekAgo).length;
  return '<header class="top"><h1>최근 운동</h1><span class="muted">최근 7일 ' + week + '회</span></header>' +
    (recent.length ? recent.map(s => '<h3 class="day">' + fmtDate(s.startedAt) + '</h3>' + sessionCardHtml(s, false)).join('')
      : emptyHtml('아직 운동 기록이 없습니다', '왼쪽에서 루틴을 골라 시작하세요'));
}
function backupNudgeHtml() {
  if (S.sessions.length < 3) return '';
  const days = S.lastBackupAt ? Math.floor((Date.now() - S.lastBackupAt) / 86400000) : null;
  if (days != null && days < 14) return '';
  return '<button class="nudge" data-act="tab" data-tab="settings">' + (days == null ? '아직 백업한 적이 없습니다.' : '마지막 백업 ' + days + '일 전.') + ' 설정에서 JSON 내보내기 ›</button>';
}

/* --- 종목 --- */
function exerciseRowHtml(e, last, selected) {
  const at = last.get(e.id);
  return '<div class="row' + (selected ? ' sel' : '') + '">' +
    '<button class="row-main" data-act="ex-open" data-id="' + esc(e.id) + '"><span class="row-title">' + esc(e.name) + '</span>' +
    '<span class="row-sub">' + esc(e.part) + (at ? ' · 최근 ' + fmtDate(at) : '') + (e.custom ? ' · 직접 추가' : '') + '</span></button>' +
    '<button class="icon-btn star' + (e.favorite ? ' on' : '') + '" data-act="ex-fav" data-id="' + esc(e.id) + '" aria-pressed="' + !!e.favorite + '" aria-label="즐겨찾기">' + icon('star') + '</button></div>';
}
function exerciseDetailHtml(e) {
  const hist = exerciseHistory(e.id);
  let best = 0;
  hist.forEach(h => h.sets.forEach(s => { if (s.weight > best) best = s.weight; }));
  return '<header class="sub-top">' + backBtn() + '<h1>' + esc(e.name) + '</h1>' +
    '<button class="icon-btn star' + (e.favorite ? ' on' : '') + '" data-act="ex-fav" data-id="' + esc(e.id) + '" aria-pressed="' + !!e.favorite + '" aria-label="즐겨찾기">' + icon('star') + '</button></header>' +
    '<div class="stats"><div><small>부위</small><b>' + esc(e.part) + '</b></div>' +
    '<div><small>증량 폭</small><b>' + (e.increment > 0 ? '+' + fmtKg(e.increment) + 'kg' : '제안 끔') + '</b></div>' +
    '<div><small>최고 무게</small><b>' + (best ? fmtKg(best) + 'kg' : '–') + '</b></div>' +
    '<div><small>기록</small><b>' + hist.length + '회</b></div></div>' +
    '<div class="row-btns"><button class="btn" data-act="ex-edit" data-id="' + esc(e.id) + '">수정</button>' +
    (e.custom ? '<button class="btn danger" data-act="ex-del" data-id="' + esc(e.id) + '">삭제</button>' : '') + '</div>' +
    '<h2>최근 기록</h2>' + exerciseRecordsHtml(e.id, 12);
}
function exerciseFormHtml(e) {
  const part = e ? e.part : (PARTS.indexOf(S.ui.exFilter) >= 0 ? S.ui.exFilter : PARTS[0]);
  return '<h2>' + (e ? '종목 수정' : '종목 추가') + '</h2>' +
    '<label class="fld"><span>이름</span><input id="f-ex-name" maxlength="40" autocomplete="off" data-focus value="' + esc(e ? e.name : '') + '"></label>' +
    '<label class="fld"><span>부위</span><select id="f-ex-part">' + PARTS.map(p => '<option' + (p === part ? ' selected' : '') + '>' + p + '</option>').join('') + '</select></label>' +
    '<label class="fld"><span>증량 폭 (kg)</span><input id="f-ex-inc" inputmode="decimal" autocomplete="off" value="' + fmtKg(e ? e.increment : DEFAULT_INCREMENT) + '"></label>' +
    '<p class="hint">목표를 모두 채우면 다음 운동에서 이만큼 올리자고 제안합니다. 0이면 제안하지 않습니다(맨몸·어시스트 종목). 덤벨은 한 손 무게로 기록하세요.</p>' +
    '<p class="form-err" id="f-err" hidden></p>' +
    '<div class="sheet-btns"><button class="btn" data-act="sheet-close">취소</button>' +
    '<button class="btn primary" data-act="ex-save" data-id="' + esc(e ? e.id : '') + '" data-enter>저장</button></div>';
}

/* --- 종목 선택 시트 --- */
function pickerTaken() {
  const p = S.ui.picker;
  if (p.mode === 'workout') return new Set(S.active ? S.active.exercises.map(x => x.exerciseId) : []);
  const r = routineById(p.routineId);
  return new Set(r ? r.items.map(it => it.exerciseId) : []);
}
function pickerListHtml() {
  const p = S.ui.picker;
  const q = p.q.trim().toLowerCase();
  const last = lastUsedMap();
  const taken = pickerTaken();
  const list = sortExercises(S.exercises.filter(e =>
    (p.part === '전체' || (p.part === '즐겨찾기' ? e.favorite : e.part === p.part)) && (!q || e.name.toLowerCase().indexOf(q) >= 0)), last);
  if (!list.length) return emptyHtml('해당하는 종목이 없습니다', '종목 탭에서 직접 추가할 수 있습니다');
  return list.map(e => {
    const t = taken.has(e.id);
    return '<button class="row-main pick' + (t ? ' taken' : '') + '" data-act="picker-pick" data-id="' + esc(e.id) + '"' + (t ? ' disabled' : '') + '>' +
      '<span class="row-title">' + (e.favorite ? '★ ' : '') + esc(e.name) + '</span><span class="row-sub">' + esc(e.part) + (t ? ' · 추가됨' : '') + '</span></button>';
  }).join('');
}
function pickerChipsHtml() {
  const p = S.ui.picker;
  return ['전체', '즐겨찾기'].concat(PARTS).map(f =>
    '<button class="chip' + (p.part === f ? ' on' : '') + '" data-act="picker-part" data-f="' + f + '">' + f + '</button>').join('');
}
function openPicker(mode, routineId) {
  S.ui.picker = null;
  const p = { mode, routineId: routineId || null, q: '', part: '전체' };
  openSheet('<div class="sheet-head"><h2>종목 선택</h2><button class="btn sm primary" data-act="sheet-close">완료</button></div>' +
    '<input class="search" data-in="picker-q" placeholder="종목 이름 검색" autocomplete="off" aria-label="종목 검색">' +
    '<div class="chips" id="picker-chips"></div><div class="picker-list" id="picker-list"></div>');
  S.ui.picker = p;
  refreshPicker();
}
function refreshPicker() {
  if (!S.ui.picker) return;
  const c = $('#picker-chips'), l = $('#picker-list');
  if (c) c.innerHTML = pickerChipsHtml();
  if (l) l.innerHTML = pickerListHtml();
}

/* --- 운동 --- */
function mainLabel(a) {
  if (!a.exercises.length) return '종목 추가';
  const ex = a.exercises[a.cur.ex];
  const set = ex && ex.sets[a.cur.set];
  if (set && !set.done) return (a.cur.set + 1) + '세트 완료';
  return findNextUndone(a) ? '다음 세트로 이동' : '운동 종료';
}
function restHtml() {
  const a = S.active;
  if (!a) return '';
  if (a.timer) {
    return '<div class="rest"><div class="rest-track"><div class="rest-fill" data-live="rest-fill"></div></div><div class="rest-row">' +
      '<button class="btn sm" data-act="rest-adj" data-d="-15" aria-label="휴식 15초 줄이기">−15초</button>' +
      '<div class="rest-time" role="timer"><small>휴식</small><b data-live="rest"></b></div>' +
      '<button class="btn sm" data-act="rest-adj" data-d="15" aria-label="휴식 15초 늘리기">+15초</button>' +
      '<button class="btn sm" data-act="rest-skip">건너뛰기</button></div></div>';
  }
  if (Date.now() < restFlashUntil) return '<div class="rest done"><b>휴식 끝!</b> 다음 세트를 시작하세요</div>';
  return '';
}
function wkBarHtml() {
  const a = S.active;
  if (!a) return '';
  return '<div id="wk-rest">' + restHtml() + '</div>' +
    '<button class="btn primary big block" id="wk-main" data-act="wk-main">' + esc(mainLabel(a)) + '</button>';
}
function suggestionHtml(sug) {
  const from = fmtKg(sug.from) + 'kg', to = fmtKg(sug.to) + 'kg';
  if (sug.status === 'applied') {
    return '<div class="sug applied">' + icon('trend') + '<div class="sug-t"><b>추천 ' + to + ' 적용됨</b><span>지난 ' + from + ' → ' + to + '</span></div>' +
      '<div class="sug-b"><button class="btn sm" data-act="sug-keep">' + from + '으로 되돌리기</button></div></div>';
  }
  if (sug.status === 'kept') {
    return '<div class="sug kept">' + icon('trend') + '<div class="sug-t"><b>지난 ' + from + ' 유지</b><span>추천 ' + to + '</span></div>' +
      '<div class="sug-b"><button class="btn sm" data-act="sug-apply">추천 적용</button></div></div>';
  }
  return '<div class="sug">' + icon('trend') + '<div class="sug-t"><b>지난 ' + from + ' → 추천 ' + to + '</b><span>지난번 목표를 모두 달성했습니다</span></div>' +
    '<div class="sug-b"><button class="btn sm primary" data-act="sug-apply">적용</button><button class="btn sm" data-act="sug-keep">유지</button></div></div>';
}
function editorHtml(s) {
  return '<div class="editor">' +
    '<div class="ed-row"><span class="ed-label">무게<small>kg</small></span>' +
    '<button class="step" data-act="wk-step" data-f="w" data-d="-1" aria-label="무게 2.5kg 줄이기">−2.5</button>' +
    '<input class="num" data-in="wk-w" data-sel inputmode="decimal" autocomplete="off" aria-label="무게(kg)" value="' + fmtKg(s.weight) + '">' +
    '<button class="step" data-act="wk-step" data-f="w" data-d="1" aria-label="무게 2.5kg 늘리기">+2.5</button></div>' +
    '<div class="ed-row"><span class="ed-label">횟수<small>회</small></span>' +
    '<button class="step" data-act="wk-step" data-f="r" data-d="-1" aria-label="횟수 1회 줄이기">−1</button>' +
    '<input class="num" data-in="wk-r" data-sel inputmode="numeric" autocomplete="off" aria-label="횟수" value="' + s.reps + '">' +
    '<button class="step" data-act="wk-step" data-f="r" data-d="1" aria-label="횟수 1회 늘리기">+1</button></div>' +
    '<button class="btn sm ghost" data-act="wk-del-set">이 세트 삭제</button></div>';
}
function panelHtml(a, ex) {
  const e = exById(ex.exerciseId);
  const target = ex.targetSets ? '목표 ' + ex.targetSets + '세트' + (ex.targetReps ? ' × ' + ex.targetReps + '회' : '') : '목표 없음';
  const hist = exerciseHistory(ex.exerciseId, 1)[0];
  const rows = ex.sets.map((s, i) => {
    const sel = i === a.cur.set;
    return '<div class="set' + (sel ? ' sel' : '') + (s.done ? ' done' : '') + '"><div class="set-line">' +
      '<button class="set-row" data-act="wk-select" data-i="' + i + '"' + (sel ? ' aria-current="true"' : '') + '>' +
      '<span class="set-no">' + (i + 1) + '</span><span class="set-val"><b data-w="' + i + '">' + fmtKg(s.weight) + '</b><small>kg</small><i>×</i><b data-r="' + i + '">' + s.reps + '</b><small>회</small></span>' +
      (s.extra ? '<span class="tag">추가</span>' : '') + '</button>' +
      '<button class="set-chk" data-act="wk-toggle" data-i="' + i + '" aria-pressed="' + !!s.done + '" aria-label="' + (i + 1) + '세트 ' + (s.done ? '완료 취소' : '완료') + '">' + icon('check') + '</button>' +
      '</div>' + (sel ? editorHtml(s) : '') + '</div>';
  }).join('');
  return '<div class="wk-head"><h2>' + esc(e ? e.name : ex.name) + '</h2><p class="muted">' + esc(e ? e.part + ' · ' : '') + target + '</p></div>' +
    (ex.suggestion ? suggestionHtml(ex.suggestion) : '') +
    '<p class="last">' + (hist ? '지난 기록 ' + fmtDate(hist.session.startedAt) + ' · ' + esc(setsSummary(hist.sets)) : '지난 기록 없음 — 무게와 횟수를 입력하세요') + '</p>' +
    '<div class="sets">' + (rows || emptyHtml('세트가 없습니다', '세트 추가를 눌러 주세요')) + '</div>' +
    '<div class="row-btns"><button class="btn" data-act="wk-add-set">' + icon('plus') + '세트 추가</button>' +
    '<button class="btn ghost" data-act="wk-remove-ex">이 종목 빼기</button></div>';
}
/** 입력 중에는 DOM을 다시 만들지 않고 요약 숫자만 고친다(포커스·터치 유지). */
function patchSetRows() {
  const a = S.active;
  const ex = a && a.exercises[a.cur.ex];
  if (!ex) return;
  ex.sets.forEach((s, i) => {
    const w = $('.wk-panel [data-w="' + i + '"]'), r = $('.wk-panel [data-r="' + i + '"]');
    if (w) setText(w, fmtKg(s.weight));
    if (r) setText(r, String(s.reps));
  });
}

/* --- 설정 --- */
function toggleRow(key, label, sub) {
  const on = !!S.settings[key];
  return '<div class="opt"><div class="opt-t"><b>' + label + '</b>' + (sub ? '<span>' + sub + '</span>' : '') + '</div>' +
    '<button class="toggle' + (on ? ' on' : '') + '" role="switch" aria-checked="' + on + '" aria-label="' + label + '" data-act="toggle-setting" data-k="' + key + '"><span></span></button></div>';
}
function fmtBytes(n) {
  if (n == null) return '알 수 없음';
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + 'KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + 'MB';
  return (n / 1073741824).toFixed(1) + 'GB';
}
function notifState() {
  if (!('Notification' in window)) return '이 브라우저는 알림 미지원';
  return { granted: '알림 권한 허용됨', denied: '알림 권한 차단됨 (크롬 사이트 설정에서 변경)', default: '알림 권한 미요청' }[Notification.permission] || '';
}

const VIEWS = {
  home() {
    const routines = S.routines.slice().sort((x, y) => (y.lastUsedAt || y.createdAt || 0) - (x.lastUsedAt || x.createdAt || 0));
    const sel = route.id ? routineById(route.id) : null;
    const rows = routines.map(r => {
      const names = r.items.map(it => { const e = exById(it.exerciseId); return e ? e.name : null; }).filter(Boolean);
      return '<div class="row' + (sel && sel.id === r.id ? ' sel' : '') + '">' +
        '<button class="row-main" data-act="routine-open" data-id="' + esc(r.id) + '"><span class="row-title">' + esc(r.name) + '</span>' +
        '<span class="row-sub">' + (names.length ? names.length + '종목 · ' + esc(names.slice(0, 3).join(', ')) + (names.length > 3 ? ' 외' : '') : '종목 없음 — 눌러서 추가') + '</span></button>' +
        '<button class="icon-btn go" data-act="start-routine" data-id="' + esc(r.id) + '" aria-label="' + esc(r.name) + ' 시작"' + (names.length ? '' : ' disabled') + '>' + icon('play') + '</button></div>';
    }).join('');
    return '<div class="split' + (sel ? ' has-detail' : '') + '">' +
      '<section class="master" data-scroll="home-m">' +
      '<header class="top"><h1>오늘의 운동</h1><span class="muted">' + fmtDate(Date.now()) + '</span></header>' +
      heroHtml(routines) + backupNudgeHtml() +
      (S.active ? '' : '<button class="btn block" data-act="start-empty">루틴 없이 자유 운동 시작</button>') +
      '<div class="sec-head"><h2>루틴</h2><button class="btn sm" data-act="routine-new">' + icon('plus') + '루틴 만들기</button></div>' +
      (rows || emptyHtml('루틴이 없습니다', '자주 하는 운동 묶음을 루틴으로 만들어 두세요')) +
      '</section>' +
      '<section class="detail" data-scroll="home-d-' + esc(sel ? sel.id : '') + '">' + (sel ? routineDetailHtml(sel) : homeSideHtml()) + '</section></div>';
  },

  exercises() {
    const f = S.ui.exFilter;
    const last = lastUsedMap();
    const sel = route.id ? exById(route.id) : null;
    const chips = ['전체', '즐겨찾기'].concat(PARTS).map(p =>
      '<button class="chip' + (f === p ? ' on' : '') + '" data-act="ex-filter" data-f="' + p + '" aria-pressed="' + (f === p) + '">' + p + '</button>').join('');
    let body = '';
    const row = e => exerciseRowHtml(e, last, sel && sel.id === e.id);
    if (f === '전체') {
      body = PARTS.map(p => {
        const list = sortExercises(S.exercises.filter(e => e.part === p), last);
        return list.length ? '<h3 class="grp">' + p + ' <small>' + list.length + '</small></h3>' + list.map(row).join('') : '';
      }).join('');
    } else {
      const list = sortExercises(S.exercises.filter(e => f === '즐겨찾기' ? e.favorite : e.part === f), last);
      body = list.map(row).join('');
    }
    if (!body) body = f === '즐겨찾기' ? emptyHtml('즐겨찾기한 종목이 없습니다', '종목 옆 별을 눌러 추가하세요') : emptyHtml('종목이 없습니다', '종목 추가로 직접 만들어 보세요');
    return '<div class="split' + (sel ? ' has-detail' : '') + '">' +
      '<section class="master" data-scroll="ex-m">' +
      '<header class="top"><h1>종목</h1><button class="btn sm" data-act="ex-new">' + icon('plus') + '종목 추가</button></header>' +
      '<div class="chips">' + chips + '</div>' + body + '</section>' +
      '<section class="detail" data-scroll="ex-d-' + esc(sel ? sel.id : '') + '">' +
      (sel ? exerciseDetailHtml(sel) : emptyHtml('종목을 선택하세요', '최근 기록과 증량 폭을 볼 수 있습니다')) + '</section></div>';
  },

  history() {
    const mode = S.ui.histMode;
    const selSession = route.id ? sessionById(route.id) : null;
    const selEx = route.exId ? exById(route.exId) : null;
    let body = '';
    if (mode === 'date') {
      const list = S.sessions.slice().sort((a, b) => b.startedAt - a.startedAt);
      let day = '';
      list.forEach(s => {
        const k = dateKey(s.startedAt);
        if (k !== day) { day = k; body += '<h3 class="day">' + fmtDateY(s.startedAt) + '</h3>'; }
        body += sessionCardHtml(s, selSession && selSession.id === s.id);
      });
      if (!body) body = emptyHtml('아직 운동 기록이 없습니다', '운동을 마치면 날짜별로 쌓입니다');
    } else {
      const last = lastUsedMap();
      const list = S.exercises.filter(e => last.has(e.id)).sort((a, b) => last.get(b.id) - last.get(a.id));
      body = list.map(e => {
        const h = exerciseHistory(e.id, 1)[0];
        return '<div class="row' + (selEx && selEx.id === e.id ? ' sel' : '') + '"><button class="row-main" data-act="hist-ex" data-id="' + esc(e.id) + '">' +
          '<span class="row-title">' + esc(e.name) + '</span><span class="row-sub">' + fmtDate(h.session.startedAt) + ' · ' + esc(setsSummary(h.sets)) + '</span></button>' +
          '<span class="row-chev">' + icon('chevR') + '</span></div>';
      }).join('') || emptyHtml('아직 기록된 종목이 없습니다');
    }
    let detail;
    if (selSession) {
      const s = selSession;
      const sets = setsOfSession(s.id);
      let vol = 0;
      sets.forEach(x => { vol += x.weight * x.reps; });
      detail = '<header class="sub-top">' + backBtn() + '<h1>' + fmtDate(s.startedAt) + '</h1></header>' +
        '<p class="muted">' + esc(s.routineName || '운동') + ' · ' + fmtTime(s.startedAt) + ' ~ ' + fmtTime(s.endedAt) + '</p>' +
        '<div class="stats"><div><small>시간</small><b>' + fmtDur(s.endedAt - s.startedAt) + '</b></div><div><small>세트</small><b>' + sets.length + '</b></div>' +
        '<div><small>볼륨</small><b>' + Math.round(vol).toLocaleString('ko-KR') + 'kg</b></div></div>' +
        (s.items || []).map(it => {
          const mine = sets.filter(x => x.exerciseId === it.exerciseId);
          const pr = it.progression;
          return '<div class="rec"><div class="rec-date"><b>' + esc(it.name) + '</b>' +
            (it.targetSets ? ' · 목표 ' + it.targetSets + '세트' + (it.targetReps ? ' × ' + it.targetReps + '회' : '') : '') +
            (pr && pr.status === 'applied' ? ' · 증량 적용 ' + fmtKg(pr.from) + '→' + fmtKg(pr.to) + 'kg' : '') + '</div>' + setChips(mine) + '</div>';
        }).join('') +
        '<button class="btn danger block" data-act="sess-del" data-id="' + esc(s.id) + '">이 기록 삭제</button>';
    } else if (selEx) {
      detail = '<header class="sub-top">' + backBtn() + '<h1>' + esc(selEx.name) + '</h1></header>' +
        '<p class="muted">' + esc(selEx.part) + ' · 최근 기록</p>' + exerciseRecordsHtml(selEx.id, 20);
    } else {
      detail = emptyHtml('기록을 선택하세요', '세트별 상세를 볼 수 있습니다');
    }
    return '<div class="split' + (selSession || selEx ? ' has-detail' : '') + '">' +
      '<section class="master" data-scroll="hist-m-' + mode + '">' +
      '<header class="top"><h1>히스토리</h1><span class="muted">총 ' + S.sessions.length + '회</span></header>' +
      '<div class="seg" role="tablist"><button role="tab" aria-selected="' + (mode === 'date') + '" class="' + (mode === 'date' ? 'on' : '') + '" data-act="hist-mode" data-m="date">날짜별</button>' +
      '<button role="tab" aria-selected="' + (mode === 'ex') + '" class="' + (mode === 'ex' ? 'on' : '') + '" data-act="hist-mode" data-m="ex">종목별</button></div>' +
      body + '</section>' +
      '<section class="detail" data-scroll="hist-d-' + esc(route.id || route.exId || '') + '">' + detail + '</section></div>';
  },

  settings() {
    const st = S.settings;
    const sup = (ok, label) => '<li class="' + (ok ? 'ok' : 'no') + '">' + label + ' <b>' + (ok ? '지원' : '미지원') + '</b></li>';
    const persisted = S.storage.persisted;
    const swText = { ready: '오프라인 실행 준비됨', unsupported: '사용 불가 (HTTPS 또는 localhost에서만 동작)', failed: '등록 실패', unknown: '확인 중' }[S.sw];
    return '<div class="page" data-scroll="settings"><header class="top"><h1>설정</h1></header><div class="cards">' +

      '<section class="card"><h2>휴식 타이머</h2>' +
      '<div class="opt"><div class="opt-t"><b>기본 휴식 시간</b><span>세트를 완료하면 자동으로 시작됩니다</span></div>' +
      '<div class="stepper"><button data-act="rest-default" data-d="-15" aria-label="15초 줄이기">−15</button>' +
      '<input data-in="rest-sec" data-sel inputmode="numeric" autocomplete="off" aria-label="기본 휴식 시간(초)" value="' + st.restSec + '"><i>초</i>' +
      '<button data-act="rest-default" data-d="15" aria-label="15초 늘리기">+15</button></div></div>' +
      toggleRow('sound', '종료 소리', '비프음. 미디어 음량을 따릅니다') +
      toggleRow('vibrate', '진동', 'vibrate' in navigator ? '휴식 종료·세트 완료 시' : '이 기기/브라우저는 미지원') +
      toggleRow('wakeLock', '운동 중 화면 켜짐 유지', 'wakeLock' in navigator ? '운동 화면이 보이는 동안 화면이 꺼지지 않게 합니다' : '이 브라우저는 미지원 (HTTPS 필요)') +
      toggleRow('notify', '휴식 종료 알림', notifState()) +
      '<button class="btn block" data-act="alarm-test">소리 · 진동 · 알림 테스트</button></section>' +

      '<section class="card"><h2>백업</h2>' +
      '<p class="kv"><span>마지막 백업</span><b>' + (S.lastBackupAt ? fmtDateTime(S.lastBackupAt) : '없음') + '</b></p>' +
      '<div class="row-btns"><button class="btn primary" data-act="export">JSON 내보내기</button><button class="btn" data-act="import">JSON 가져오기</button></div>' +
      '<p class="warn"><b>주의</b> 기록은 이 기기의 크롬 저장소에만 있습니다. 크롬에서 ‘인터넷 사용 기록 삭제 › 쿠키 및 사이트 데이터’를 지우거나 사이트 저장용량을 삭제하면 <b>모든 운동 기록이 영구히 사라집니다.</b> 주기적으로 JSON 내보내기를 해서 파일을 따로 보관하세요.</p>' +
      '<p class="hint">가져오기는 파일 검증을 통과한 뒤 확인을 거쳐 현재 데이터를 전부 덮어씁니다.</p></section>' +

      '<section class="card"><h2>저장소</h2>' +
      '<p class="kv"><span>기록</span><b>세션 ' + S.sessions.length + ' · 세트 ' + S.sets.length + '</b></p>' +
      '<p class="kv"><span>종목 · 루틴</span><b>' + S.exercises.length + ' · ' + S.routines.length + '</b></p>' +
      '<p class="kv"><span>사용량</span><b>' + fmtBytes(S.storage.usage) + '</b></p>' +
      '<p class="kv"><span>영구 저장</span><b>' + (persisted == null ? '확인 불가' : persisted ? '허용됨' : '미허용') + '</b></p>' +
      (persisted === false ? '<button class="btn block" data-act="persist-request">영구 저장 요청</button><p class="hint">미허용 상태에서는 기기 용량이 부족할 때 브라우저가 데이터를 지울 수 있습니다. 홈 화면에 설치하면 허용될 가능성이 높습니다.</p>' : '') +
      '</section>' +

      '<section class="card"><h2>앱 정보</h2>' +
      '<p class="kv"><span>버전</span><b>' + APP_VERSION + ' (프로토타입)</b></p>' +
      '<p class="kv"><span>오프라인</span><b>' + swText + '</b></p>' +
      '<ul class="support">' + sup('wakeLock' in navigator, '화면 켜짐 유지') + sup('vibrate' in navigator, '진동') +
      sup('Notification' in window, '알림') + sup(!!(window.AudioContext || window.webkitAudioContext), '소리') + sup(!!db, '기기 저장(IndexedDB)') + '</ul></section>' +
      '</div></div>';
  },

  workout() {
    const a = S.active;
    fixCur(a);
    const ex = a.exercises[a.cur.ex];
    const nav = a.exercises.map((x, i) => {
      const e = exById(x.exerciseId);
      const d = x.sets.filter(s => s.done).length;
      const all = x.sets.length > 0 && d === x.sets.length;
      return '<button class="wk-chip' + (i === a.cur.ex ? ' sel' : '') + (all ? ' done' : '') + '" data-act="wk-ex" data-i="' + i + '"' + (i === a.cur.ex ? ' aria-current="true"' : '') + '>' +
        '<span class="nm">' + esc(e ? e.name : x.name) + '</span><span class="cnt">' + (all ? icon('check') : d + '/' + x.sets.length) + '</span></button>';
    }).join('') + '<button class="wk-chip add" data-act="wk-add-ex">' + icon('plus') + '<span class="nm">종목 추가</span></button>';
    return '<div class="wk"><header class="wk-top">' +
      '<button class="icon-btn" data-act="back" aria-label="홈으로">' + icon('chevL') + '</button>' +
      '<div class="wk-title"><b>' + esc(a.routineName) + '</b><span class="muted"><span data-live="elapsed"></span><span data-live="wake"></span></span></div>' +
      '<button class="btn sm danger" data-act="wk-finish">종료</button></header>' +
      '<div class="wk-body"><nav class="wk-nav" data-scroll="wk-nav" aria-label="종목">' + nav + '</nav>' +
      '<section class="wk-panel" data-scroll="wk-panel-' + a.cur.ex + '">' +
      (ex ? panelHtml(a, ex) : emptyHtml('종목을 추가하세요', '아래 버튼이나 ‘종목 추가’를 눌러 시작합니다')) + '</section></div>' +
      '<footer class="wk-bar" id="wk-bar">' + wkBarHtml() + '</footer></div>';
  },
};

/* ---------- 8. 이벤트 ---------- */
const curEx = () => S.active && S.active.exercises[S.active.cur.ex];
async function saveRoutine(r) { await safe(dbPut('routines', r)); }
async function saveSettings() { await safe(metaPut('settings', S.settings)); }

const ACT = {
  tab(el) {
    const tab = el.dataset.tab;
    if (tab === 'settings') refreshStorageInfo().then(() => { if (route.name === 'settings') render(); });
    go({ name: tab }, { replace: true });
  },
  back() { goBack(); },
  'banner-close'() { $('#banner').hidden = true; },
  'sheet-close'() { return closeSheet(false); },
  'sheet-ok'() { return closeSheet(true); },

  /* 홈·루틴 */
  resume() { unlockAudio(); acquireWakeLock(); openWorkout(); },
  'start-empty'() { return startWorkout(null); },
  'start-routine'(el) {
    const r = routineById(el.dataset.id);
    if (r) return startWorkout(r);
  },
  'routine-new'() {
    openSheet('<h2>루틴 만들기</h2><label class="fld"><span>루틴 이름</span><input id="f-ro-name" maxlength="30" autocomplete="off" data-focus placeholder="예: 상체 A"></label>' +
      '<p class="form-err" id="f-err" hidden></p>' +
      '<div class="sheet-btns"><button class="btn" data-act="sheet-close">취소</button><button class="btn primary" data-act="routine-create" data-enter>만들기</button></div>');
  },
  async 'routine-create'() {
    const name = $('#f-ro-name').value.trim();
    if (!name) return formError('루틴 이름을 입력하세요.');
    const r = { id: uid('ro'), name, items: [], createdAt: Date.now(), lastUsedAt: null };
    S.routines.push(r);
    saveRoutine(r);
    await closeSheet(true);
    openDetail({ name: 'home', id: r.id });
  },
  'routine-open'(el) { openDetail({ name: 'home', id: el.dataset.id }); },
  async 'routine-del'() {
    const r = routineById(route.id);
    if (!r) return;
    if (!(await confirmSheet({ title: '루틴 삭제', body: '‘' + esc(r.name) + '’ 루틴을 삭제할까요? 지난 운동 기록은 그대로 남습니다.', ok: '삭제', danger: true }))) return;
    S.routines = S.routines.filter(x => x.id !== r.id);
    await safe(dbDel('routines', r.id));
    go({ name: 'home' }, { replace: true });
    toast('루틴을 삭제했습니다');
  },
  'routine-add-ex'() { if (routineById(route.id)) openPicker('routine', route.id); },
  'ri-step'(el) {
    const r = routineById(route.id);
    const it = r && r.items[+el.dataset.i];
    if (!it) return;
    const f = el.dataset.f, d = +el.dataset.d;
    if (f === 'targetSets') it.targetSets = clamp((Math.round(Number(it.targetSets)) || 0) + d, 1, MAX_TARGET_SETS);
    else it.targetReps = clamp((Math.round(Number(it.targetReps)) || 0) + d, 0, MAX_TARGET_REPS);
    saveRoutine(r);
    render();
  },
  'ri-move'(el) {
    const r = routineById(route.id);
    const i = +el.dataset.i, j = i + +el.dataset.d;
    if (!r || j < 0 || j >= r.items.length) return;
    const t = r.items[i]; r.items[i] = r.items[j]; r.items[j] = t;
    saveRoutine(r);
    render();
  },
  'ri-del'(el) {
    const r = routineById(route.id);
    if (!r) return;
    r.items.splice(+el.dataset.i, 1);
    saveRoutine(r);
    render();
  },

  /* 종목 선택 시트 */
  'picker-part'(el) { if (S.ui.picker) { S.ui.picker.part = el.dataset.f; refreshPicker(); } },
  async 'picker-pick'(el) {
    const p = S.ui.picker;
    const id = el.dataset.id;
    if (!p || !exById(id) || pickerTaken().has(id)) return;
    if (p.mode === 'routine') {
      const r = routineById(p.routineId);
      if (!r) return;
      r.items.push({ exerciseId: id, targetSets: 3, targetReps: 10 });
      saveRoutine(r);
      refreshPicker();   // 여러 개를 이어서 담을 수 있게 시트는 열어 둔다
      render();
      return;
    }
    const a = S.active;
    if (!a) return;
    a.exercises.push(buildWorkoutExercise(id, 0, 0));
    a.cur = { ex: a.exercises.length - 1, set: 0 };
    saveActive();
    await closeSheet(true);
    render();
  },

  /* 종목 */
  'ex-filter'(el) { S.ui.exFilter = el.dataset.f; render(); },
  'ex-open'(el) { openDetail({ name: 'exercises', id: el.dataset.id }); },
  'ex-fav'(el) {
    const e = exById(el.dataset.id);
    if (!e) return;
    e.favorite = !e.favorite;
    safe(dbPut('exercises', e));
    render();
  },
  'ex-new'() { openSheet(exerciseFormHtml(null)); },
  'ex-edit'(el) { const e = exById(el.dataset.id); if (e) openSheet(exerciseFormHtml(e)); },
  async 'ex-save'(el) {
    const name = $('#f-ex-name').value.trim();
    const part = $('#f-ex-part').value;
    const inc = parseWeight($('#f-ex-inc').value);
    const editing = el.dataset.id ? exById(el.dataset.id) : null;
    if (!name) return formError('종목 이름을 입력하세요.');
    if (PARTS.indexOf(part) < 0) return formError('부위를 선택하세요.');
    if (inc == null || inc > 50) return formError('증량 폭은 0~50 사이 숫자로 입력하세요.');
    if (S.exercises.some(x => x !== editing && x.name.toLowerCase() === name.toLowerCase())) return formError('같은 이름의 종목이 이미 있습니다.');
    let e = editing;
    if (e) { e.name = name; e.part = part; e.increment = inc; }
    else {
      e = { id: uid('ex'), name, part, favorite: false, custom: true, increment: inc, createdAt: Date.now() };
      S.exercises.push(e);
    }
    safe(dbPut('exercises', e));
    await closeSheet(true);
    if (editing) render(); else openDetail({ name: 'exercises', id: e.id });
    toast(editing ? '종목을 수정했습니다' : '종목을 추가했습니다');
  },
  async 'ex-del'(el) {
    const e = exById(el.dataset.id);
    if (!e || !e.custom) return;
    if (S.active && S.active.exercises.some(x => x.exerciseId === e.id)) return toast('진행 중인 운동에 포함된 종목은 삭제할 수 없습니다');
    if (!(await confirmSheet({ title: '종목 삭제', body: '‘' + esc(e.name) + '’ 종목을 삭제할까요? 루틴에서도 빠집니다. 지난 운동 기록은 히스토리에 남습니다.', ok: '삭제', danger: true }))) return;
    const touched = S.routines.filter(r => r.items.some(it => it.exerciseId === e.id));
    touched.forEach(r => { r.items = r.items.filter(it => it.exerciseId !== e.id); });
    S.exercises = S.exercises.filter(x => x.id !== e.id);
    await safe(tx(['exercises', 'routines'], 'readwrite', t => {
      t.objectStore('exercises').delete(e.id);
      touched.forEach(r => t.objectStore('routines').put(r));
    }));
    go({ name: 'exercises' }, { replace: true });
    toast('종목을 삭제했습니다');
  },

  /* 운동 */
  'wk-ex'(el) {
    const a = S.active, i = +el.dataset.i;
    if (!a || !a.exercises[i]) return;
    const j = a.exercises[i].sets.findIndex(s => !s.done);
    a.cur = { ex: i, set: j >= 0 ? j : 0 };
    saveActive();
    render();
  },
  'wk-select'(el) {
    const a = S.active;
    if (!a) return;
    a.cur.set = +el.dataset.i;
    saveActive();
    render();
  },
  'wk-toggle'(el) {
    const a = S.active, i = +el.dataset.i;
    const set = a && curEx() && curEx().sets[i];
    if (!set) return;
    unlockAudio();
    if (set.done) uncompleteSet(a.cur.ex, i); else completeSet(a.cur.ex, i);
  },
  'wk-main'() {
    const a = S.active;
    if (!a) return;
    unlockAudio();
    if (Date.now() - lastCompleteAt < 450) return;   // 연속 터치로 두 세트가 한꺼번에 완료되는 것 방지
    if (!a.exercises.length) return ACT['wk-add-ex']();
    const ex = curEx();
    const set = ex && ex.sets[a.cur.set];
    if (set && !set.done) return completeSet(a.cur.ex, a.cur.set);
    const next = findNextUndone(a);
    if (next) { a.cur = next; saveActive(); render(); return; }
    return ACT['wk-finish']();
  },
  'wk-step'(el) {
    const a = S.active, ex = curEx();
    const set = ex && ex.sets[a.cur.set];
    if (!set) return;
    const d = +el.dataset.d;
    if (el.dataset.f === 'w') setWeight(ex, a.cur.set, clamp(round2(set.weight + d * WEIGHT_STEP), 0, 999));
    else set.reps = clamp(set.reps + d, 0, 999);
    saveActive();
    render();
  },
  'wk-add-set'() {
    const a = S.active, ex = curEx();
    if (!ex) return;
    const lastSet = ex.sets[ex.sets.length - 1];
    const mainCount = ex.sets.filter(s => !s.extra).length;
    ex.sets.push({
      id: uid('st'), weight: lastSet ? lastSet.weight : 0, reps: lastSet ? lastSet.reps : (ex.targetReps || 10),
      done: false, doneAt: null, extra: ex.targetSets > 0 && mainCount >= ex.targetSets,
    });
    a.cur.set = ex.sets.length - 1;
    saveActive();
    render();
  },
  async 'wk-del-set'() {
    const a = S.active, ex = curEx();
    const i = a ? a.cur.set : -1;
    const set = ex && ex.sets[i];
    if (!set) return;
    if (set.done && !(await confirmSheet({ title: '세트 삭제', body: '완료한 ' + (i + 1) + '세트(' + fmtKg(set.weight) + 'kg × ' + set.reps + '회)를 삭제할까요?', ok: '삭제', danger: true }))) return;
    const k = ex.sets.indexOf(set);
    if (k < 0) return;
    ex.sets.splice(k, 1);
    fixCur(a);
    saveActive();
    render();
  },
  'wk-add-ex'() { if (S.active) openPicker('workout'); },
  async 'wk-remove-ex'() {
    const a = S.active, ex = curEx();
    if (!ex) return;
    const done = ex.sets.filter(s => s.done).length;
    const e = exById(ex.exerciseId);
    if (!(await confirmSheet({
      title: '종목 빼기',
      body: '‘' + esc(e ? e.name : ex.name) + '’을(를) 이번 운동에서 뺄까요?' + (done ? ' 완료한 ' + done + '세트 기록도 함께 사라집니다.' : ''),
      ok: '빼기', danger: done > 0,
    }))) return;
    const k = a.exercises.indexOf(ex);
    if (k < 0) return;
    a.exercises.splice(k, 1);
    fixCur(a);
    saveActive();
    render();
  },
  'sug-apply'() { const ex = curEx(); if (ex) { applySuggestion(ex, true); saveActive(); render(); } },
  'sug-keep'() { const ex = curEx(); if (ex) { applySuggestion(ex, false); saveActive(); render(); } },
  'rest-adj'(el) { adjustRest(+el.dataset.d); },
  'rest-skip'() { skipRest(); },
  'wk-finish'() {
    const a = S.active;
    if (!a) return;
    let done = 0, undone = 0, exDone = 0;
    a.exercises.forEach(x => {
      const d = x.sets.filter(s => s.done).length;
      done += d; undone += x.sets.length - d;
      if (d) exDone++;
    });
    if (!done) {
      openSheet('<h2>운동 종료</h2><p class="sheet-body">완료한 세트가 없어 저장할 기록이 없습니다.</p>' +
        '<div class="sheet-col"><button class="btn primary" data-act="sheet-close">계속 운동하기</button>' +
        '<button class="btn danger" data-act="wk-discard">운동 취소</button></div>');
      return;
    }
    openSheet('<h2>운동 종료</h2><p class="sheet-body">완료한 <b>' + done + '세트</b>(' + exDone + '종목)를 저장합니다.' +
      (undone ? '<br>미완료 <b>' + undone + '세트</b>는 저장되지 않습니다.' : '') + '</p>' +
      '<div class="sheet-col"><button class="btn primary big" data-act="wk-finish-save">저장하고 종료</button>' +
      '<button class="btn" data-act="sheet-close">계속 운동하기</button>' +
      '<button class="btn danger" data-act="wk-discard">저장하지 않고 버리기</button></div>');
  },
  async 'wk-finish-save'() {
    await closeSheet(true);
    const session = await finishWorkout();
    if (!session) { if (S.active) toast('저장하지 못했습니다. 운동은 그대로 유지됩니다'); return; }
    route = { name: 'history', id: session.id, d: 1 };
    S.ui.histMode = 'date';
    history.replaceState(route, '');
    render();
    toast('운동 기록을 저장했습니다');
  },
  async 'wk-discard'() {
    if (!(await confirmSheet({ title: '운동 버리기', body: '이번 운동의 모든 입력을 저장하지 않고 버립니다. 되돌릴 수 없습니다.', ok: '버리기', cancel: '돌아가기', danger: true }))) return;
    endActive();
    await saveActive();
    go({ name: 'home' }, { replace: true });
    toast('운동을 취소했습니다');
  },

  /* 히스토리 */
  'hist-mode'(el) {
    S.ui.histMode = el.dataset.m;
    if (route.id || route.exId) go({ name: 'history', d: route.d }, { replace: true }); else render();
  },
  'sess-open'(el) {
    if (route.name !== 'history') return go({ name: 'history', id: el.dataset.id, d: 1 });
    openDetail({ name: 'history', id: el.dataset.id });
  },
  'hist-ex'(el) { openDetail({ name: 'history', exId: el.dataset.id }); },
  async 'sess-del'(el) {
    const s = sessionById(el.dataset.id);
    if (!s) return;
    if (!(await confirmSheet({ title: '기록 삭제', body: fmtDateY(s.startedAt) + ' ‘' + esc(s.routineName || '운동') + '’ 기록을 삭제할까요? 되돌릴 수 없습니다.', ok: '삭제', danger: true }))) return;
    const setIds = S.sets.filter(x => x.sessionId === s.id).map(x => x.id);
    const ok = await safe(tx(['sessions', 'sets'], 'readwrite', t => {
      t.objectStore('sessions').delete(s.id);
      setIds.forEach(id => t.objectStore('sets').delete(id));
    }));
    if (!ok) return;
    S.sessions = S.sessions.filter(x => x.id !== s.id);
    S.sets = S.sets.filter(x => x.sessionId !== s.id);
    go({ name: 'history' }, { replace: true });
    toast('기록을 삭제했습니다');
  },

  /* 설정 */
  'rest-default'(el) {
    S.settings.restSec = clamp(S.settings.restSec + +el.dataset.d, 10, 600);
    saveSettings();
    render();
  },
  async 'toggle-setting'(el) {
    const k = el.dataset.k;
    S.settings[k] = !S.settings[k];
    if (k === 'notify' && S.settings.notify && 'Notification' in window && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) { /* 무시 */ }
    }
    if (k === 'wakeLock') { if (S.settings.wakeLock) acquireWakeLock(); else releaseWakeLock(); }
    if (k === 'sound') { if (S.settings.sound) { unlockAudio(); scheduleBeep(); } else cancelBeep(); }
    saveSettings();
    render();
  },
  async 'alarm-test'() {
    unlockAudio();
    const out = [];
    out.push('소리: ' + (!S.settings.sound ? '꺼짐' : beepNow() ? '재생 시도' : '미지원'));
    out.push('진동: ' + (!S.settings.vibrate ? '꺼짐' : !('vibrate' in navigator) ? '미지원' : vibrate([300, 120, 300]) ? '시도' : '거부됨'));
    if ('Notification' in window && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) { /* 무시 */ }
    }
    out.push('알림: ' + ((await notifyRestEnd(true)) ? '표시 시도' : notifState()));
    toast(out.join(' · '));
    if (route.name === 'settings') render();
  },
  async 'persist-request'() {
    const ok = await requestPersist();
    toast(ok ? '영구 저장이 허용되었습니다' : '브라우저가 영구 저장을 허용하지 않았습니다');
    render();
  },
  async export() {
    const now = Date.now();
    const d = new Date(now);
    const meta = [{ key: 'settings', value: S.settings }];
    if (S.active) meta.push({ key: 'active', value: S.active });
    const payload = {
      app: APP_ID, schema: SCHEMA, appVersion: APP_VERSION, exportedAt: d.toISOString(),
      data: { exercises: S.exercises, routines: S.routines, sessions: S.sessions, sets: S.sets, meta },
    };
    let url;
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'planfit-backup-' + dateKey(now).replace(/-/g, '') + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      return showBanner('내보내기 실패: ' + ((e && e.message) || e));
    }
    setTimeout(() => URL.revokeObjectURL(url), 15000);   // 바로 해제하면 다운로드가 끊길 수 있다
    S.lastBackupAt = now;
    await safe(metaPut('lastBackupAt', now));
    render();
    toast('백업 파일을 내보냈습니다. 다운로드 폴더를 확인하세요');
  },
  import() {
    const f = $('#import-file');
    f.value = '';
    f.click();
  },
};

function formError(msg) {
  const el = $('#f-err');
  if (el) { el.textContent = msg; el.hidden = false; }
}

async function importBackupFile(file) {
  let text, obj;
  try { text = await file.text(); } catch (e) { return infoSheet('가져오기 실패', '파일을 읽지 못했습니다.'); }
  try { obj = JSON.parse(text); } catch (e) { return infoSheet('가져오기 실패', 'JSON 형식이 아닙니다. 기존 데이터는 그대로입니다.'); }
  const v = validateBackup(obj);
  if (!v.ok) {
    return infoSheet('가져오기 실패', '백업 파일 검증을 통과하지 못했습니다. 기존 데이터는 그대로입니다.<ul class="errs">' +
      v.errors.slice(0, 6).map(m => '<li>' + esc(m) + '</li>').join('') + (v.errors.length > 6 ? '<li>… 외 ' + (v.errors.length - 6) + '건</li>' : '') + '</ul>');
  }
  const c = v.counts;
  const ok = await confirmSheet({
    title: '백업 가져오기',
    body: '현재 기기의 <b>모든 데이터를 지우고</b> 이 파일로 덮어씁니다.' + (S.active ? ' <b>진행 중인 운동도 사라집니다.</b>' : '') +
      '<br><br>파일: ' + (v.exportedAt ? fmtDateTime(v.exportedAt) + ' 백업' : '백업 일시 없음') +
      '<br>종목 ' + c.exercises + ' · 루틴 ' + c.routines + ' · 세션 ' + c.sessions + ' · 세트 ' + c.sets +
      '<br><br>현재: 세션 ' + S.sessions.length + ' · 세트 ' + S.sets.length,
    ok: '덮어쓰기', danger: true,
  });
  if (!ok) return;
  if (activeLock) return toast('저장 중입니다. 잠시 후 다시 시도하세요');
  const d = obj.data;
  const metaIn = {};
  (d.meta || []).forEach(m => { metaIn[m.key] = m.value; });
  const settings = Object.assign({}, DEFAULT_SETTINGS, (metaIn.settings && typeof metaIn.settings === 'object') ? metaIn.settings : {});
  settings.restSec = clamp(parseInt(settings.restSec, 10) || DEFAULT_SETTINGS.restSec, 10, 600);
  const act = metaIn.active;
  const activeOk = act && typeof act === 'object' && typeof act.id === 'string' && Array.isArray(act.exercises) &&
    act.exercises.every(x => x && typeof x.exerciseId === 'string' && Array.isArray(x.sets));
  // 덮어쓰는 동안 이전 운동의 자동저장이 끼어들어 복원된 active를 덮어쓰지 못하게 잠근다.
  await lockActive();
  try {
    // 단일 readwrite 트랜잭션: 중간에 실패하면 전부 롤백되어 기존 데이터가 남는다.
    await tx(STORES, 'readwrite', t => {
      STORES.forEach(s => t.objectStore(s).clear());
      ['exercises', 'routines', 'sessions', 'sets'].forEach(s => { const os = t.objectStore(s); d[s].forEach(x => os.put(x)); });
      const ms = t.objectStore('meta');
      ms.put({ key: 'settings', value: settings });
      ms.put({ key: 'seeded', value: true });
      if (v.exportedAt) ms.put({ key: 'lastBackupAt', value: v.exportedAt });
      if (activeOk) { act.timer = null; ms.put({ key: 'active', value: act }); }
    });
  } catch (e) {
    unlockActive();
    reportSaveError(e);
    return infoSheet('가져오기 실패', '덮어쓰는 중 오류가 나서 취소했습니다. 기존 데이터는 그대로입니다.');
  }
  endActive();
  try { await loadAll(); } catch (e) { reportSaveError(e); }
  activeLock = false;   // 이제 S.active는 복원된 운동(또는 없음)이다
  if (S.active) { ensureTick(); acquireWakeLock(); }
  go({ name: 'settings' }, { replace: true });
  toast('백업을 가져왔습니다');
}

const IN = {
  'routine-name'(el, commit) {
    if (!commit) return;
    const r = routineById(route.id);
    if (!r) return;
    const name = el.value.trim();
    if (!name) { el.value = r.name; return; }
    r.name = name;
    el.value = name;
    saveRoutine(r);
    // 목록의 이름만 고친다(전체 다시 그리면 다른 버튼 터치가 끊긴다)
    const t = $('.master .row.sel .row-title');
    if (t) t.textContent = name;
  },
  'wk-w'(el, commit) {
    const a = S.active, ex = curEx();
    const set = ex && ex.sets[a.cur.set];
    if (!set) return;
    const v = parseWeight(el.value);
    if (v != null) { setWeight(ex, a.cur.set, v); saveActive(); patchSetRows(); }
    if (commit) el.value = fmtKg(set.weight);
  },
  'wk-r'(el, commit) {
    const a = S.active, ex = curEx();
    const set = ex && ex.sets[a.cur.set];
    if (!set) return;
    const v = parseReps(el.value);
    if (v != null) { set.reps = v; saveActive(); patchSetRows(); }
    if (commit) el.value = String(set.reps);
  },
  'picker-q'(el) { if (S.ui.picker) { S.ui.picker.q = el.value; const l = $('#picker-list'); if (l) l.innerHTML = pickerListHtml(); } },
  'rest-sec'(el, commit) {
    if (!commit) return;
    const v = parseInt(el.value, 10);
    if (isFinite(v)) { S.settings.restSec = clamp(v, 10, 600); saveSettings(); }
    el.value = String(S.settings.restSec);
  },
  'import-file'(el, commit) {
    if (!commit) return;
    const file = el.files && el.files[0];
    if (file) importBackupFile(file).catch(reportError);
  },
};

function reportError(e) {
  console.error(e);
  showBanner('오류가 발생했습니다: ' + ((e && e.message) || e));
}

function bindEvents() {
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = ACT[el.dataset.act];
    if (!fn) return;
    try { Promise.resolve(fn(el, e)).catch(reportError); } catch (err) { reportError(err); }
  });
  const onIn = commit => e => {
    const el = e.target.closest && e.target.closest('[data-in]');
    if (!el || !IN[el.dataset.in]) return;
    try { IN[el.dataset.in](el, commit); } catch (err) { reportError(err); }
  };
  document.addEventListener('input', onIn(false));
  document.addEventListener('change', onIn(true));
  document.addEventListener('focusin', e => {
    if (e.target.matches && e.target.matches('input[data-sel]')) { try { e.target.select(); } catch (err) { /* 무시 */ } }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target.matches || !e.target.matches('input')) return;
    const primary = sheet && $('#sheet-root [data-enter]');
    if (primary) { e.preventDefault(); primary.click(); } else e.target.blur();
  });
  // 사용자 조작 때 오디오 잠금 해제(자동재생 정책). 터치는 손을 뗄 때(pointerup/click) 조작으로 인정된다.
  ['pointerup', 'click', 'keydown'].forEach(type => document.addEventListener(type, unlockAudio, { passive: true }));

  window.addEventListener('popstate', e => {
    if (pendingPop) { pendingPop(); return; }
    if (sheet) {
      const had = sheet.hasEntry;
      closeSheet(false, true);
      if (had) return;
    }
    route = sanitizeRoute(e.state);
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      acquireWakeLock();          // 화면이 꺼졌다 켜지면 Wake Lock이 풀리므로 다시 요청
      closeNotifications();
      if (S.active) { tick(); scheduleBeep(); }   // 종료 시각 기준으로 남은 시간 보정
    } else if (S.active) {
      saveActive();
    }
  });
  window.addEventListener('pagehide', () => { if (S.active) saveActive(); });
  window.addEventListener('error', e => { if (e && e.message) showBanner('오류가 발생했습니다: ' + e.message); });
  window.addEventListener('unhandledrejection', e => { reportError(e.reason); });
}

async function registerSW() {
  if (!('serviceWorker' in navigator)) { S.sw = 'unsupported'; return; }
  try {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    S.sw = 'ready';
  } catch (e) {
    console.warn('[sw]', e);
    S.sw = 'failed';
  }
  if (route.name === 'settings') render();
}

async function init() {
  bindEvents();
  try {
    await openDb();
    await loadAll();
  } catch (e) {
    console.error(e);
    if (!S.exercises.length) S.exercises = seedExercises();
    showBanner('기기 저장소(IndexedDB)를 열 수 없습니다. 이 상태에서는 기록이 저장되지 않습니다. 시크릿 모드가 아닌 일반 크롬 창에서 다시 열어 주세요. (' + ((e && e.message) || e) + ')');
  }
  route = sanitizeRoute(history.state);
  history.replaceState(route, '');
  const a = S.active;
  if (a) {
    // 새로고침·종료 후 복원: 타이머는 저장된 종료 시각으로 이어간다.
    if (a.timer && a.timer.endAt <= Date.now()) { a.timer = null; saveActive(); }
    ensureTick();
    acquireWakeLock();
  }
  render();
  registerSW();
  requestPersist().then(refreshStorageInfo).then(() => { if (route.name === 'settings') render(); });
}

window.__planfit = { S, ACT, IN, route: () => route };   // 디버깅·테스트용(콘솔에서 상태 확인)
init().catch(reportError);

})();
