import { Audio, TranslateSession, testKey, DEFAULT_MODEL } from "./live.js";
const $ = (id) => document.getElementById(id);

// ---------- 저장소 ----------
const DEFAULTS = { key: "", gender: "m", scene: "travel", model: DEFAULT_MODEL };
const store = {
  get(k, d) { try { const v = localStorage.getItem("tt_" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem("tt_" + k, JSON.stringify(v)); },
};
const settings = () => ({ ...DEFAULTS, ...store.get("settings", {}) });
const LANG = { ko: { name: "한국어", speech: "ko-KR" }, th: { name: "ภาษาไทย", speech: "th-TH" } };
const other = (d) => (d === "ko" ? "th" : "ko");

// ---------- 화면 전환 ----------
function go(view) {
  if (view !== "talk") stopAll();
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  $("view-" + view).classList.add("active");
  window.scrollTo(0, 0);
  if (view === "settings") renderSettings();
  if (view === "setup") renderSetup();
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-go]");
  if (t) { e.preventDefault(); go(t.dataset.go); }
});

// ---------- 번역 지시문 ----------
const SCENE = {
  travel: "while traveling in Thailand (restaurants, taxis, shopping, hotels, markets)",
  friend: "in a friendly casual conversation",
  business: "in a business or formal setting",
};
function instructions(target) {
  const s = settings();
  if (target === "th") {
    const particle = s.gender === "f" ? "ค่ะ (female speaker)" : "ครับ (male speaker)";
    return `A Korean ${s.gender === "f" ? "woman" : "man"} is speaking to a Thai person ${SCENE[s.scene]}. ` +
      `Translate into natural, spoken Thai that a local would use. Be polite and end sentences with ${particle}. ` +
      `Keep numbers, prices, times, names and place names exact.` + (s.scene === "business" ? " Use formal register." : "");
  }
  return `A Thai person is speaking to a Korean ${SCENE[s.scene]}. Translate into natural, spoken Korean using polite 해요체` +
    (s.scene === "business" ? " (formal 합니다체 is fine)" : "") + `. Keep numbers, prices in baht (바트), times, names and place names exact.`;
}

// ---------- 상태 ----------
const audio = new Audio();
const S = {
  mode: store.get("mode", "ptt"), rec: null, autoOn: false, sessions: null, sig: "",
  cur: { ko: null, th: null }, pendingIn: { ko: "", th: "" }, pendingAt: { ko: 0, th: 0 },
  turns: [], drops: 0, wake: null, lastOut: { ko: 0, th: 0 }, held: { ko: [], th: [] },
};

function setStatus(text, err = false) { const s = $("status"); s.textContent = text; s.classList.toggle("err", err); }

function ensureSessions() {
  const s = settings();
  const sig = [s.key, s.gender, s.scene, s.model].join("|");
  if (S.sessions && S.sig === sig) return S.sessions;
  closeSessions();
  S.sig = sig;
  // 세션 이름 = 말하는 사람의 언어. ko 세션은 태국어로, th 세션은 한국어로 번역
  S.sessions = {};
  for (const d of ["ko", "th"]) {
    const target = other(d);
    S.sessions[d] = new TranslateSession({ key: s.key, model: s.model, target, instructions: instructions(target) }, {
      onInput: (text) => onInput(d, text),
      onOutput: (text) => onOutput(d, text),
      onAudio: (b64, rate) => onAudio(d, b64, rate),
      onTurnDone: () => { S.pendingIn[d] = ""; if (S.cur[d]) S.cur[d].doneAt = Date.now(); },
      onClose: (reason) => onDrop(d, reason),
    });
  }
  return S.sessions;
}
function closeSessions() {
  if (!S.sessions) return;
  for (const d in S.sessions) S.sessions[d].close();
  S.sessions = null;
}

// ---------- 말풍선 ----------
function ensureTurn(d) {
  const now = Date.now();
  let t = S.cur[d];
  const gap = S.mode === "auto" ? 2500 : 8000;
  if (!t || t.closed || now - t.last > gap) {
    t = { d, src: "", dst: "", audio: [], at: now, last: now };
    S.cur[d] = t;
    S.turns.push(t);
    renderTurn(t);
  }
  t.last = now;
  return t;
}
function closeCurrent() { for (const d of ["ko", "th"]) if (S.cur[d]) S.cur[d].closed = true; }

function onInput(d, text) {
  if (S.mode === "ptt") {
    const t = ensureTurn(d); t.src += text; updateTurn(t);
  } else {
    // 자동 모드: 두 세션 모두 같은 음성을 듣는다. 번역이 실제로 나온 쪽의 원문만 쓴다.
    if (Date.now() - S.pendingAt[d] > 5000) S.pendingIn[d] = "";
    S.pendingIn[d] += text; S.pendingAt[d] = Date.now();
  }
}
function takePending(d, t) {
  if (S.pendingIn[d]) { t.src += S.pendingIn[d]; S.pendingIn[d] = ""; }
}
function onOutput(d, text) {
  const t = ensureTurn(d); takePending(d, t); t.dst += text; updateTurn(t); saveLog();
  S.lastOut[d] = Date.now();
  // 자동 모드에서 잠시 보류해 둔 음성 재생
  const held = S.held[d].filter((h) => Date.now() - h.at < 2500); S.held[d] = [];
  for (const h of held) playInto(t, h.b64, h.rate);
  if (!S.rec && !S.autoOn) setStatus(S.mode === "auto" ? "자동 통역 멈춤" : "버튼을 누르고 말하세요");
}
function playInto(t, b64, rate) { t.audio.push([b64, rate]); audio.play(b64, rate); updateTurn(t); }
function onAudio(d, b64, rate) {
  // 자동 모드: 두 세션이 모두 듣기 때문에, 번역 자막이 실제로 나온 세션의 음성만 재생 (반대쪽 세션의 잡음 방지)
  if (S.mode === "auto" && Date.now() - S.lastOut[d] > 3000) {
    S.held[d].push({ b64, rate, at: Date.now() });
    if (S.held[d].length > 20) S.held[d].shift();
    return;
  }
  const t = ensureTurn(d); takePending(d, t);
  playInto(t, b64, rate);
}

function renderTurn(t) {
  $("empty")?.classList.add("hidden");
  const el = document.createElement("div");
  el.className = "bubble " + t.d;
  el.innerHTML = `<div class="src"></div><div class="dst"></div>
    <div class="tools"><button class="play" aria-label="다시 듣기">🔊</button><button class="zoom" aria-label="크게 보기">⛶</button></div>`;
  el.querySelector(".play").onclick = () => replay(t);
  el.querySelector(".zoom").onclick = () => openBig(t);
  t.el = el;
  $("log").appendChild(el);
  updateTurn(t);
}
function updateTurn(t) {
  if (!t.el) return;
  t.el.querySelector(".src").textContent = t.src.trim();
  t.el.querySelector(".dst").textContent = t.dst.trim();
  t.el.classList.toggle("live", S.rec === t.d && S.cur[t.d] === t);
  const log = $("log");
  log.scrollTop = log.scrollHeight;
}

function replay(t) {
  audio.stop();
  if (t.audio.length && audio.ctx) { for (const [b64, rate] of t.audio) audio.play(b64, rate); return; }
  // 저장된 기록(음성 없음)은 폰 기본 음성으로 읽기
  speak(t.dst.trim(), LANG[other(t.d)].speech);
}
function speak(text, lang) {
  if (!text || !window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.lang = lang; u.rate = 0.9;
  speechSynthesis.speak(u);
}

// ---------- 크게 보기 ----------
let bigTurn = null;
function openBig(t) {
  bigTurn = t;
  $("big-text").textContent = t.dst.trim() || t.src.trim();
  $("big-sub").textContent = t.src.trim();
  $("big-text").classList.toggle("th", t.d === "ko");
  $("big-inner").classList.remove("flip");
  $("big").classList.remove("hidden");
}
$("big-rotate").onclick = () => $("big-inner").classList.toggle("flip");
$("big-play").onclick = () => bigTurn && replay(bigTurn);
$("big-close").onclick = () => $("big").classList.add("hidden");

// ---------- 기록 ----------
let saveTimer;
function saveLog() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const list = S.turns.filter((t) => t.dst.trim()).slice(-200).map(({ d, src, dst, at }) => ({ d, src: src.trim(), dst: dst.trim(), at }));
    store.set("log", list);
  }, 500);
}
function loadLog() {
  for (const r of store.get("log", [])) { const t = { ...r, audio: [], closed: true, last: 0 }; S.turns.push(t); renderTurn(t); }
}

// ---------- 버튼 모드 ----------
async function prepare() {
  const s = settings();
  if (!s.key) { go("setup"); return false; }
  try { await audio.init(); }
  catch (err) {
    setStatus("🎤 마이크를 쓸 수 없어요. 설정 > Safari > 마이크 허용을 확인해 주세요. (" + (err.message || err) + ")", true);
    return false;
  }
  const ss = ensureSessions();
  for (const d in ss) ss[d].connect().catch((e) => onDrop(d, e.message));
  try { S.wake = S.wake || await navigator.wakeLock?.request("screen"); } catch {}
  return true;
}

async function press(d) {
  if (S.rec === d) return stopRec();
  if (S.rec) stopRec();
  if (!(await prepare())) return;
  audio.stop();
  window.speechSynthesis?.cancel();
  closeCurrent();
  S.rec = d;
  $("btn-" + d).classList.add("rec");
  setStatus(d === "ko" ? "🎤 한국어로 말하세요 · 끝나면 버튼을 한 번 더" : "🎤 พูดภาษาไทยได้เลย · พูดเสร็จแล้วกดอีกครั้ง");
  clearTimeout(S.recTimer);
  S.recTimer = setTimeout(() => S.rec === d && stopRec(), 90000); // 안전장치
}
function stopRec() {
  const d = S.rec; if (!d) return;
  S.rec = null;
  clearTimeout(S.recTimer);
  $("btn-" + d).classList.remove("rec");
  $("btn-" + d).style.setProperty("--lv", 0);
  S.sessions?.[d]?.flush();
  setStatus(d === "ko" ? "번역 중… กำลังแปล" : "กำลังแปล… 번역 중");
  if (S.cur[d]) updateTurn(S.cur[d]);
}
$("btn-ko").onclick = () => press("ko");
$("btn-th").onclick = () => press("th");

audio.onChunk = (pcm) => {
  if (S.mode === "ptt") { if (S.rec) S.sessions?.[S.rec]?.send(pcm); return; }
  if (!S.autoOn || !S.sessions) return;
  if (audio.busy) return; // 번역 음성이 나오는 동안엔 듣지 않음 (스피커 소리 재번역 방지)
  S.sessions.ko.send(pcm); S.sessions.th.send(pcm);
};
audio.onLevel = (peak) => {
  const lv = Math.min(1, peak * 3).toFixed(2);
  if (S.rec) $("btn-" + S.rec).style.setProperty("--lv", lv);
  if (S.autoOn) $("btn-auto").style.setProperty("--lv", audio.busy ? 0 : lv);
};

// ---------- 자동 모드 ----------
async function startAuto() {
  if (!(await prepare())) return;
  S.autoOn = true; S.drops = 0;
  closeCurrent();
  $("btn-auto").classList.add("on"); $("btn-auto").textContent = "■ 자동 통역 멈추기";
  setStatus("🎧 듣는 중 — 두 분 다 그냥 말하세요 · ฟังอยู่ พูดได้เลย");
}
function stopAuto() {
  if (!S.autoOn) return;
  S.autoOn = false;
  S.sessions?.ko.flush(); S.sessions?.th.flush();
  $("btn-auto").classList.remove("on"); $("btn-auto").textContent = "▶ 자동 통역 시작";
  setStatus("자동 통역 멈춤");
}
$("btn-auto").onclick = () => (S.autoOn ? stopAuto() : startAuto());

function setMode(m) {
  stopRec(); stopAuto();
  S.mode = m; store.set("mode", m);
  $("mode-ptt").classList.toggle("on", m === "ptt");
  $("mode-auto").classList.toggle("on", m === "auto");
  document.querySelector(".talk-btns").classList.toggle("auto", m === "auto");
  $("btn-auto").classList.toggle("hidden", m !== "auto");
  setStatus(m === "auto" ? "조용한 곳에서 쓰세요. 시작을 누르면 계속 들어요." : "버튼을 누르고 말하세요");
}
$("mode-ptt").onclick = () => setMode("ptt");
$("mode-auto").onclick = () => setMode("auto");

// ---------- 연결 끊김 ----------
async function onDrop(d, reason) {
  const fatal = /키|모델|한도/.test(reason || "");
  if (fatal) {
    stopRec(); stopAuto();
    setStatus("❌ " + reason, true);
    return;
  }
  // 그 외(시간 만료 등)는 다음에 말할 때 자동으로 다시 연결됨. 자동 모드면 바로 재연결.
  if (S.autoOn && S.sessions?.[d]) {
    if (++S.drops > 4) { stopAuto(); setStatus("❌ 연결이 계속 끊겨요. 인터넷을 확인해 주세요. " + reason, true); return; }
    await new Promise((r) => setTimeout(r, 800));
    S.sessions?.[d]?.connect().then(() => (S.drops = 0)).catch((e) => onDrop(d, e.message));
  }
}

function stopAll() {
  stopRec(); stopAuto();
  audio.stop();
  try { S.wake?.release(); } catch {} S.wake = null;
}
// 앱을 내리면 마이크·연결 정리 (다시 열면 버튼 누를 때 자동 재연결)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stopAll(); closeSessions(); }
});

// ---------- 처음 설정 ----------
const isStandalone = () => window.navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function renderSetup() {
  const showInstall = !isStandalone() && /Mobi|iPhone|Android/.test(navigator.userAgent);
  $("step-install").classList.toggle("hidden", !showInstall);
  $("install-guide").innerHTML = isIOS()
    ? "사파리 아래쪽 <b>공유 버튼(□↑)</b> → <b>“홈 화면에 추가”</b> → 홈 화면의 <b>타이톡</b> 아이콘으로 다시 열기"
    : "브라우저 메뉴(⋮) → <b>“홈 화면에 추가”</b> 또는 <b>“앱 설치”</b> → 홈 화면 아이콘으로 다시 열기";
  const has = !!settings().key;
  $("setup-key").value = settings().key;
  $("setup-done").classList.toggle("hidden", !has);
  setSetupMsg(has ? "이미 키가 저장돼 있어요. 바꾸려면 새 키를 붙여넣으세요." : "", "");
}
function setSetupMsg(text, kind) { const m = $("setup-msg"); m.textContent = text; m.className = "msg " + (kind || ""); }
function extractKey(text) {
  const t = (text || "").trim();
  const m = t.match(/AIza[0-9A-Za-z_\-]{20,}|AQ\.[0-9A-Za-z_\-]{20,}/); // 구글 키 형식 (예전 AIza…, 새 AQ.…)
  return m ? m[0] : t.replace(/\s+/g, "");
}
let checking = false;
async function saveKeyFromSetup(raw) {
  const key = extractKey(raw);
  if (!key) return setSetupMsg("키가 비어 있어요. 먼저 1번에서 키를 복사해 주세요.", "err");
  if (checking) return;
  checking = true;
  $("setup-key").value = key;
  setSetupMsg("키 확인 중…", "");
  try {
    await testKey(key, settings().model);
    store.set("settings", { ...settings(), key });
    setSetupMsg("✅ 키 확인 완료! 저장했어요.", "ok");
    $("setup-done").classList.remove("hidden");
    $("setup-done").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    setSetupMsg("❌ " + err.message + "\n키 전체가 복사됐는지 확인하고 다시 시도해 주세요.", "err");
  } finally { checking = false; }
}
$("btn-paste-key").onclick = async () => {
  try { await saveKeyFromSetup(await navigator.clipboard.readText()); }
  catch { $("setup-key").focus(); setSetupMsg("자동 붙여넣기가 막혀 있어요. 아래 칸을 길게 눌러 ‘붙여넣기’ 해주세요.", "err"); }
};
$("setup-key").addEventListener("input", (e) => { if (extractKey(e.target.value).length >= 30) saveKeyFromSetup(e.target.value); });
$("btn-show-key").onclick = () => {
  const i = $("setup-key"); const show = i.type === "password";
  i.type = show ? "text" : "password"; $("btn-show-key").textContent = show ? "키 숨기기" : "키 보기";
};

// ---------- 설정 ----------
function renderSettings() {
  const s = settings();
  $("set-key").value = s.key; $("set-gender").value = s.gender; $("set-scene").value = s.scene; $("set-model").value = s.model;
  $("settings-msg").textContent = "";
}
function readSettingsForm() {
  return { key: extractKey($("set-key").value), gender: $("set-gender").value, scene: $("set-scene").value,
    model: $("set-model").value.trim() || DEFAULT_MODEL };
}
$("btn-save-settings").onclick = () => { store.set("settings", readSettingsForm()); $("settings-msg").textContent = "✅ 저장했어요."; };
$("btn-test-key").onclick = async () => {
  store.set("settings", readSettingsForm());
  $("settings-msg").textContent = "테스트 중…";
  try {
    const s = settings();
    if (!s.key) throw new Error("API 키를 입력해 주세요.");
    const m = await testKey(s.key, s.model);
    $("settings-msg").textContent = `✅ 키 확인 완료! (${m.displayName || s.model})`;
  } catch (err) { $("settings-msg").textContent = "❌ " + err.message; }
};
$("btn-clear-log").onclick = () => {
  if (!confirm("대화 기록을 모두 지울까요? (API 키·설정은 유지)")) return;
  store.set("log", []); S.turns = []; S.cur = { ko: null, th: null };
  $("log").querySelectorAll(".bubble").forEach((b) => b.remove());
  $("empty").classList.remove("hidden");
  $("settings-msg").textContent = "삭제했어요.";
};
$("btn-share").onclick = async () => {
  const url = location.origin + location.pathname;
  const text = "한국어↔태국어 음성 통역 무료 앱이에요. 링크 열고 ‘홈 화면에 추가’ 한 다음 무료 키만 넣으면 돼요!";
  try {
    if (navigator.share) await navigator.share({ title: "타이톡", text, url });
    else { await navigator.clipboard.writeText(`${text}\n${url}`); alert("링크를 복사했어요."); }
  } catch {}
};

// ---------- PWA ----------
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => reg.update()).catch(() => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded || S.rec || S.autoOn) return;
    reloaded = true; location.reload();
  });
}

// 시작
loadLog();
setMode(S.mode);
go(settings().key ? "talk" : "setup");
window.__tt = { S, audio }; // 테스트용
